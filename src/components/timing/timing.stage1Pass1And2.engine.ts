import type React from 'react';
import { Track, SubtitleLine } from '../../types';
import { ipcSafe } from '../../lib/ipcSafe';
import { getSharedAudioContext } from '../../lib/qa/sharedAudioContext';
import { normalizeSpeechText } from '../../lib/qa/whisperTextChecker';
import { TimingSettings } from '../TimingSettingsModal';
import { isPhraseTimingNotRequired } from './timingAudioUtils';
import { TIMING_RULES, getMaxSafeShiftSec, computeTargetClipStartSec, evaluatePreSubPhysicsClipMatch, evaluateCrossRoleClipMatch } from './timing.rules';
import {
  AudioClip,
  MissingSubtitleMarker,
  TimingIssue,
} from './timing.types';
import {
  calculateTextSimilarity,
  formatSeconds,
  getPlayableAudioUrl,
  isFixTrack,
} from './timing.utils';
import {
  detectClipSpeechBounds,
  detectSpeechIntervals,
  findOriginalVocalsAnchorForSub,
  getAudioBufferRoomNoiseDb,
  measureClipActiveSpeechStats,
  trySplitPreSubPhysicsClip,
} from './timing.dsp';
import {
  applyAdaptiveInternalPauseRuleOnTrack,
  applyPhysicsSmartSyncOnMap,
  rescueCrossRoleMissingSubtitles,
} from './timing.edgeRules.service';
import { ensureOriginalVocalsBuffer } from './timing.waveform';
import { applyGlobalOffsetToClips, detectGlobalTrackOffset } from './timing.globalOffset';
import { isSubtitleCoveredInTrackGroup } from './timing.splitTrackPool';
import { analyzeAndHealClipEdgeCutoffs, collectEdgeCutoffIssues } from './timing.edgeCutoff';

export interface Stage1Pass1And2Params {
  tracks: Track[];
  audioClips: Record<string, AudioClip[]>;
  trackSubLinesMap: Record<string, SubtitleLine[]>;
  isSilenceRemoved: boolean;
  timingSettings: TimingSettings;
  vocalsPath?: string | null;
  audioBuffersRef: React.MutableRefObject<Record<string, AudioBuffer>>;
  setIsSilenceRemoved: React.Dispatch<React.SetStateAction<boolean>>;
  updateProcess: (title: string, detail: string, progress: number, stepCurrent?: number, stepTotal?: number) => void;
  addLog: (msg: string, level?: 'info' | 'success' | 'warn' | 'error') => void;
}

export interface Stage1Pass1And2Result {
  updatedClips: Record<string, AudioClip[]>;
  newIssues: TimingIssue[];
  newMissingMarkers: MissingSubtitleMarker[];
  totalPhysicsDetected: number;
  totalMultiSubClips: number;
  crossDubberCoveredCount: number;
}

export async function runStage1Pass1And2Engine({
  tracks,
  audioClips,
  trackSubLinesMap,
  isSilenceRemoved,
  timingSettings,
  vocalsPath,
  audioBuffersRef,
  setIsSilenceRemoved,
  updateProcess,
  addLog,
}: Stage1Pass1And2Params): Promise<Stage1Pass1And2Result> {
  let currentClips = { ...audioClips };
  const vocalsBuf = await ensureOriginalVocalsBuffer(vocalsPath, audioBuffersRef);
  const vocalsNoiseDb = vocalsBuf ? getAudioBufferRoomNoiseDb(vocalsBuf) : undefined;
  if (vocalsBuf) {
    addLog('🎤 Эталон оригинала (original_vocals.wav) загружен — автотайминг ориентируется на реальную атаку речи сейю!', 'info');
  }

  const hasUncutTracks = tracks.some(t => {
    const c = currentClips[t.id];
    return !c || c.length <= 1;
  });

  if (!isSilenceRemoved || hasUncutTracks) {
    updateProcess('1. Анализ проблем (Whisper)', 'Удаление тишины и нарезка речевых интервалов...', 15, 1, 4);
    for (const track of tracks) {
      let audioBuf = audioBuffersRef.current[track.id];
      if (!audioBuf && track.filePath) {
        try {
          const pUrl = await getPlayableAudioUrl(track.filePath);
          if (pUrl) {
            const resp = await fetch(pUrl);
            const arrayBuf = await resp.arrayBuffer();
            const sharedAudioCtx = getSharedAudioContext();
            if (sharedAudioCtx) {
              audioBuf = await sharedAudioCtx.decodeAudioData(arrayBuf);
              audioBuffersRef.current[track.id] = audioBuf;
            }
          }
        } catch (e) {}
      }
      if (audioBuf) {
        const trSubs = trackSubLinesMap[track.id] || [];
        const intervals = detectSpeechIntervals(audioBuf, {
          minSilenceDurationSec: timingSettings.minSilenceDurationSec,
          leadInPaddingSec: timingSettings.leadInPaddingSec,
          leadOutPaddingSec: timingSettings.leadOutPaddingSec,
          minSpeechDurationSec: timingSettings.minSpeechDurationSec,
          mergeCloseGapsSec: timingSettings.mergeCloseGapsSec,
          subLines: trSubs,
          vocalsBuffer: vocalsBuf ?? undefined,
          vocalsNoiseDbHint: vocalsNoiseDb
        });
        currentClips[track.id] = intervals.map((iv, idx) => {
          const sub = trSubs[idx];
          const bounds = detectClipSpeechBounds(audioBuf, iv.startSec, iv.endSec);
          return {
            id: `clip_${track.id}_${idx}`,
            trackId: track.id,
            dubberName: track.participant || track.dubberName || 'Даббер',
            characterName: track.character || track.characterName || 'Персонаж',
            clipStartSec: iv.startSec,
            durationSec: iv.durationSec,
            sourceStartSec: iv.startSec,
            sourceEndSec: iv.endSec,
            rawSourceStartSec: iv.startSec,
            rawSourceEndSec: iv.endSec,
            speechOnsetOffsetSec: bounds.onsetOffsetSec,
            speechOffsetSec: bounds.offsetSec,
            text: sub?.text || `Фраза ${idx + 1}`,
            volumePercent: 100,
            isFix: isFixTrack(track),
            hasCollision: false,
            offsetSec: 0
          };
        });
      }
    }
    setIsSilenceRemoved(true);
  }

  // Global Track Offset Alignment: if a dubber recorded against a different video cut,
  // detect the constant track-wide offset (±60s) and shift the entire track before matching.
  for (const track of tracks) {
    if (isFixTrack(track)) continue;
    const tClips = currentClips[track.id] || [];
    if (tClips.length < TIMING_RULES.GLOBAL_OFFSET_MIN_MATCHED_PHRASES) continue;
    if (tClips.some(c => typeof c.globalTrackOffsetSec === 'number' && Math.abs(c.globalTrackOffsetSec) >= 0.1)) continue;
    const trSubs = trackSubLinesMap[track.id] || [];
    if (trSubs.length < TIMING_RULES.GLOBAL_OFFSET_MIN_MATCHED_PHRASES) continue;

    const offsetRes = detectGlobalTrackOffset({
      audioBuffer: audioBuffersRef.current[track.id],
      vocalsBuffer: vocalsBuf ?? undefined,
      phraseStartsSec: tClips.map(c => c.clipStartSec + (c.offsetSec || 0)),
      subLines: trSubs,
    });

    if (offsetRes.shouldApply) {
      currentClips[track.id] = applyGlobalOffsetToClips(tClips, offsetRes.offsetSec);
      const sign = offsetRes.offsetSec >= 0 ? '+' : '';
      addLog(
        `🧭 [Общий сдвиг дорожки] «${track.participant || track.dubberName}»: ${sign}${offsetRes.offsetSec.toFixed(2)}с (${offsetRes.reason}) — вся дорожка сдвинута до точной подгонки.`,
        'info'
      );
    }
  }

  const updatedClips: Record<string, AudioClip[]> = {};
  const newIssues: TimingIssue[] = [];
  const newMissingMarkers: MissingSubtitleMarker[] = [];
  let totalPhysicsDetected = 0;
  let totalMultiSubClips = 0;

  // Pass 1: Identify distant orphan clips (> 3.5s away from any subtitle) and run Whisper for them
  const orphanClipsByTrack: Record<string, AudioClip[]> = {};
  for (const track of tracks) {
    const clips = currentClips[track.id] || [];
    const trSubs = trackSubLinesMap[track.id] || [];
    const orphans: AudioClip[] = [];

    clips.forEach(clip => {
      const cStart = clip.clipStartSec + (clip.offsetSec || 0);
      const hasNearbySub = trSubs.some(s => Math.abs(cStart - s.startSec) <= 3.5 || (cStart >= s.startSec - 1.5 && cStart <= s.endSec + 1.5));
      if (!hasNearbySub && !clip.recognizedText && !clip.isPhysics) {
        orphans.push(clip);
      }
    });
    if (orphans.length > 0) {
      orphanClipsByTrack[track.id] = orphans;
    }
  }

  // Run Whisper for distant orphan clips if any exist
  const orphanTranscriptionMap: Record<string, string> = {};
  const orphanTrackIds = Object.keys(orphanClipsByTrack);
  for (let oIdx = 0; oIdx < orphanTrackIds.length; oIdx++) {
    const trId = orphanTrackIds[oIdx];
    const track = tracks.find(t => t.id === trId);
    const orphans = orphanClipsByTrack[trId];
    if (!track || !orphans || orphans.length === 0) continue;

    const wPct = Math.round(25 + ((oIdx + 1) / Math.max(1, orphanTrackIds.length)) * 35);
    updateProcess(
      '1. Анализ проблем (Whisper)',
      `Whisper распознавание фраз вне сабов: «${track.participant || track.dubberName}» (${orphans.length} фраз)...`,
      wPct,
      2,
      4
    );
    addLog(`🎙 Whisper: анализ ${orphans.length} звуков вне тайминга сабов для «${track.participant || track.dubberName}»...`, 'info');

    const whisperPayload = orphans.map(c => ({
      id: c.id,
      startSec: c.sourceStartSec,
      endSec: c.sourceEndSec,
      hint: c.text
    }));

    try {
      const resp: any = await ipcSafe.invoke('timing-whisper-transcribe-clips', {
        audioFilePath: track.filePath,
        clips: whisperPayload,
        model: 'tiny',
        language: 'ru'
      });
      if (resp && Array.isArray(resp.results)) {
        resp.results.forEach((r: any) => {
          if (r.id && r.text) {
            orphanTranscriptionMap[r.id] = r.text.trim();
          }
        });
      }
    } catch (wErr: any) {
      console.warn('[Whisper AutoTiming Orphans] IPC error:', wErr);
    }
  }

  updateProcess('1. Анализ проблем (Whisper)', 'Привязка фраз к субтитрам, защита физики и адаптированных реплик...', 68, 3, 4);
  await new Promise(r => setTimeout(r, 0));

  // Pass 2: Subtitle-Anchored Monotonic Matching with:
  // 1) Multi-subtitle single audio clip support (1 clip -> K consecutive subtitles)
  // 2) Split-phrase continuation protection (K clips -> 1 subtitle when a phrase has an internal pause, so the 2nd part is NEVER pulled to a skipped next subtitle)
  // 3) Cross-dubber voicing check (if a subtitle is skipped by this dubber but voiced by another dubber, it is NOT missing)
  // 4) "Физика" (sighs, gasps, grunts, laughs outside subtitles) detection & protection
  let crossDubberCoveredCount = 0;

  for (const track of tracks) {
    const dubberName = track.participant || track.dubberName || 'Даббер';
    const characterName = track.character || track.characterName || 'Персонаж';
    const trackBuf = audioBuffersRef.current[track.id];
    const rawSortedClips = [...(currentClips[track.id] || [])].sort(
      (a, b) => (a.clipStartSec + (a.offsetSec || 0)) - (b.clipStartSec + (b.offsetSec || 0))
    );
    const trSubs = [...(trackSubLinesMap[track.id] || [])].sort((a, b) => a.startSec - b.startSec);

    // Pre-Pass 2.0: Split already-cut [pre-sub physics + dialogue] clips if a quiet valley exists before the subtitle boundary
    const clips: AudioClip[] = [];
    for (let rawIdx = 0; rawIdx < rawSortedClips.length; rawIdx++) {
      let clip = rawSortedClips[rawIdx];
      if (orphanTranscriptionMap[clip.id]) {
        clip = { ...clip, recognizedText: orphanTranscriptionMap[clip.id] };
      }

      const cStart = clip.clipStartSec + (clip.offsetSec || 0);
      const cEnd = cStart + clip.durationSec;
      const srcBuf = audioBuffersRef.current[clip.sourceAudioTrackId || track.id] || trackBuf;

      let didPreSplit = false;
      if (
        !isFixTrack(track) &&
        !clip.isFix &&
        !clip.isSplitContinuation &&
        !clip.overlapResolvedLock &&
        !clip.physicsSynced &&
        !clip.internalPauseEdit &&
        srcBuf &&
        trSubs.length > 0
      ) {
        const overlappingFirstSub = trSubs.find(
          s => s.startSec <= cEnd - 0.25 && s.endSec >= cStart + 0.20 && (s.startSec - cStart) >= 0.40
        );
        if (overlappingFirstSub) {
          const anchor = findOriginalVocalsAnchorForSub(vocalsBuf ?? undefined, overlappingFirstSub.startSec, overlappingFirstSub.endSec, vocalsNoiseDb);
          const timelineShift = cStart - clip.sourceStartSec;
          const splitRes = trySplitPreSubPhysicsClip({
            audioBuffer: srcBuf,
            sourceStartSec: clip.sourceStartSec,
            sourceEndSec: clip.sourceEndSec,
            subStartSec: overlappingFirstSub.startSec - timelineShift,
            subEndSec: overlappingFirstSub.endSec - timelineShift,
            anchorStartSec: anchor.anchorStartSec - timelineShift,
            hasRefVocal: anchor.hasRefVocal,
            minSpeechDurationSec: timingSettings.minSpeechDurationSec,
          });
          if (splitRes) {
            const leftDur = Number((splitRes.leftEndSec - clip.sourceStartSec).toFixed(2));
            const rightDur = Number((clip.sourceEndSec - splitRes.rightStartSec).toFixed(2));
            const rightClipStart = Number((cStart + (splitRes.rightStartSec - clip.sourceStartSec)).toFixed(2));
            const leftBounds = detectClipSpeechBounds(srcBuf, clip.sourceStartSec, splitRes.leftEndSec);
            const rightBounds = detectClipSpeechBounds(srcBuf, splitRes.rightStartSec, clip.sourceEndSec);

            clips.push({
              ...clip,
              id: `${clip.id}_prephys`,
              durationSec: leftDur,
              sourceEndSec: splitRes.leftEndSec,
              rawSourceEndSec: splitRes.leftEndSec,
              speechOnsetOffsetSec: leftBounds.onsetOffsetSec,
              speechOffsetSec: leftBounds.offsetSec,
              isPhysics: true,
              text: `⚡ Физика (${characterName})`,
              matchedSubId: undefined,
              coveredSubIds: undefined,
              offsetSec: 0,
              clipStartSec: Number(cStart.toFixed(2)),
            });
            clips.push({
              ...clip,
              id: `${clip.id}_phrase`,
              clipStartSec: rightClipStart,
              durationSec: rightDur,
              sourceStartSec: splitRes.rightStartSec,
              rawSourceStartSec: splitRes.rightStartSec,
              speechOnsetOffsetSec: rightBounds.onsetOffsetSec,
              speechOffsetSec: rightBounds.offsetSec,
              isPhysics: false,
              text: overlappingFirstSub.text || clip.text,
              offsetSec: 0,
            });
            didPreSplit = true;
            addLog(
              `✂️ [Разделение предударной физики] «${characterName}» [${formatSeconds(cStart)}]: отделена физика до ${formatSeconds(rightClipStart)} от реплики «${overlappingFirstSub.text.slice(0, 28)}».`,
              'info'
            );
          }
        }
      }

      if (!didPreSplit) {
        clips.push(clip);
      }
    }

    const assignedSubIndices = new Set<number>();
    const clipMatchedSubIdx = new Array<number>(clips.length).fill(-1);
    const clipIsSplitContinuation = new Array<boolean>(clips.length).fill(false);
    const clipCoveredSubIndices: number[][] = Array.from({ length: clips.length }, () => []);
    const clipMatchedByWhisper = new Array<boolean>(clips.length).fill(false);
    const clipWhisperScore = new Array<number>(clips.length).fill(0);

    const isWithinTrackCorridor = (cIdx: number, targetStartSec: number): boolean => {
      const clip = clips[cIdx];
      const prevEnd = cIdx > 0
        ? (clips[cIdx - 1].clipStartSec + (clips[cIdx - 1].offsetSec || 0) + clips[cIdx - 1].durationSec + 0.03)
        : 0;
      const nextStart = cIdx + 1 < clips.length
        ? (clips[cIdx + 1].clipStartSec + (clips[cIdx + 1].offsetSec || 0) - 0.03)
        : Infinity;
      return targetStartSec >= prevEnd - 0.25 && (targetStartSec + Math.min(clip.durationSec, 1.2)) <= nextStart + 0.25;
    };

    const isMonotonicCompatible = (cIdx: number, sIdx: number): boolean => {
      for (let i = 0; i < cIdx; i++) {
        if (clipMatchedSubIdx[i] !== -1 && clipMatchedSubIdx[i] >= sIdx) return false;
      }
      for (let i = cIdx + 1; i < clips.length; i++) {
        if (clipMatchedSubIdx[i] !== -1 && clipMatchedSubIdx[i] <= sIdx) return false;
      }
      return true;
    };

    // Helper: expand a matched clip across consecutive subtitles if the dubber voiced 2-3 consecutive subtitles in one continuous breath
    const expandMultiSubCoverage = (cIdx: number, primarySIdx: number) => {
      const clip = clips[cIdx];
      const cStart = clip.clipStartSec + (clip.offsetSec || 0);
      const primarySub = trSubs[primarySIdx];
      const effectiveEnd = Math.max(cStart + clip.durationSec, primarySub.startSec + clip.durationSec);
      const nextClipStart = cIdx + 1 < clips.length
        ? (clips[cIdx + 1].clipStartSec + (clips[cIdx + 1].offsetSec || 0))
        : Infinity;

      if (!clipCoveredSubIndices[cIdx].includes(primarySIdx)) {
        clipCoveredSubIndices[cIdx].push(primarySIdx);
      }

      let curSIdx = primarySIdx;
      while (curSIdx + 1 < trSubs.length) {
        const nxtSIdx = curSIdx + 1;
        if (assignedSubIndices.has(nxtSIdx)) break;
        const prevSub = trSubs[curSIdx];
        const nxtSub = trSubs[nxtSIdx];
        const interSubGap = nxtSub.startSec - prevSub.endSec;
        if (interSubGap > 1.35) break;

        if (Math.abs(nextClipStart - nxtSub.startSec) <= 0.85) break;

        const nxtSubDur = Math.max(0.25, nxtSub.endSec - nxtSub.startSec);
        const overlapIntoNextSub = effectiveEnd - nxtSub.startSec;
        if (overlapIntoNextSub >= Math.min(0.45, nxtSubDur * 0.40)) {
          assignedSubIndices.add(nxtSIdx);
          clipCoveredSubIndices[cIdx].push(nxtSIdx);
          totalMultiSubClips++;
          curSIdx = nxtSIdx;
        } else {
          break;
        }
      }
    };

    // Sub-Pass 2A: Lock primary dialogue clips within a tight physiological window [-0.70s, +1.35s] of subtitle start
    const candidatePairs: Array<{ cIdx: number; sIdx: number; score: number }> = [];
    for (let cIdx = 0; cIdx < clips.length; cIdx++) {
      const clip = clips[cIdx];
      if (clip.isPhysics) continue;
      const cStart = clip.clipStartSec + (clip.offsetSec || 0);
      const speechStats = measureClipActiveSpeechStats(
        audioBuffersRef.current[clip.sourceAudioTrackId || track.id] || trackBuf,
        clip.sourceStartSec,
        clip.sourceEndSec
      );
      for (let sIdx = 0; sIdx < trSubs.length; sIdx++) {
        const sub = trSubs[sIdx];
        const signedDiff = cStart - sub.startSec;
        const absDiff = Math.abs(signedDiff);

        // Prevent a clip that sits inside the previous subtitle from being matched as an early start of `sub`,
        // or a clip sitting near `sub[sIdx + 1]` from being yanked back to an unvoiced earlier `sub[sIdx]`
        if (sIdx > 0) {
          const prevSub = trSubs[sIdx - 1];
          if (cStart >= prevSub.startSec - 0.15 && cStart <= prevSub.endSec + 0.25 && sub.startSec - cStart > 0.55) {
            continue;
          }
        }
        if (sIdx + 1 < trSubs.length && cStart >= trSubs[sIdx + 1].startSec - 0.15 && Math.abs(cStart - trSubs[sIdx + 1].startSec) < absDiff) {
          continue;
        }

        if (signedDiff >= -0.70 && signedDiff <= 1.35 && cStart <= sub.endSec + 0.25 && isWithinTrackCorridor(cIdx, sub.startSec)) {
          const subDur = Math.max(0.25, sub.endSec - sub.startSec);
          const durRatio = Math.min(clip.durationSec, subDur) / Math.max(clip.durationSec, subDur);
          const shortBreathPenalty = (clip.durationSec < 0.24 && speechStats.activeWindows < 8 && subDur > 0.9) ? 1.4 : 0;
          const score = absDiff - durRatio * 0.35 + shortBreathPenalty;
          candidatePairs.push({ cIdx, sIdx, score });
        }
      }
    }
    candidatePairs.sort((a, b) => a.score - b.score);
    for (const pair of candidatePairs) {
      if (clipMatchedSubIdx[pair.cIdx] !== -1 || assignedSubIndices.has(pair.sIdx)) continue;
      if (!isMonotonicCompatible(pair.cIdx, pair.sIdx)) continue;
      clipMatchedSubIdx[pair.cIdx] = pair.sIdx;
      assignedSubIndices.add(pair.sIdx);
      expandMultiSubCoverage(pair.cIdx, pair.sIdx);
    }

    // Sub-Pass 2A.2: Absorb Split-Phrase Continuation Clips (2nd/3rd part of a phrase divided by an internal pause)
    for (let cIdx = 0; cIdx < clips.length; cIdx++) {
      const sIdx = clipMatchedSubIdx[cIdx];
      if (sIdx === -1 || clipIsSplitContinuation[cIdx]) continue;
      const covered = clipCoveredSubIndices[cIdx];
      const lastCoveredSIdx = covered.length > 0 ? covered[covered.length - 1] : sIdx;
      const sub = trSubs[lastCoveredSIdx];
      const nextSub = lastCoveredSIdx + 1 < trSubs.length ? trSubs[lastCoveredSIdx + 1] : null;

      let scanIdx = cIdx + 1;
      while (scanIdx < clips.length && clipMatchedSubIdx[scanIdx] === -1) {
        const prevPart = clips[scanIdx - 1];
        const prevPartEnd = prevPart.clipStartSec + (prevPart.offsetSec || 0) + prevPart.durationSec;
        const partClip = clips[scanIdx];
        if (partClip.isPhysics) break;
        const partStart = partClip.clipStartSec + (partClip.offsetSec || 0);
        const partEnd = partStart + partClip.durationSec;
        const pauseGap = partStart - prevPartEnd;

        const fitsInsideCurrentSub =
          pauseGap >= -0.05 &&
          pauseGap <= 1.25 &&
          (partStart <= sub.endSec + 0.35 || partEnd <= sub.endSec + 0.65);

        const clearlyBeforeNextSub = !nextSub || (
          nextSub.startSec - partStart >= 0.55 &&
          (partStart <= sub.endSec + 0.25 || Math.abs(partStart - sub.endSec) < Math.abs(partStart - nextSub.startSec))
        );

        if (fitsInsideCurrentSub && clearlyBeforeNextSub) {
          clipMatchedSubIdx[scanIdx] = lastCoveredSIdx;
          clipIsSplitContinuation[scanIdx] = true;
          clipCoveredSubIndices[scanIdx] = [lastCoveredSIdx];
          scanIdx++;
        } else {
          break;
        }
      }
    }

    // Sub-Pass 2B: Subtitle-Anchored Corridor Matching for remaining unassigned subtitles
    for (let sIdx = 0; sIdx < trSubs.length; sIdx++) {
      if (assignedSubIndices.has(sIdx)) continue;
      const sub = trSubs[sIdx];
      const prevSub = sIdx > 0 ? trSubs[sIdx - 1] : null;

      let bestCIdx = -1;
      let bestCandidateScore = -Infinity;

      for (let cIdx = 0; cIdx < clips.length; cIdx++) {
        if (clipMatchedSubIdx[cIdx] !== -1 || clipIsSplitContinuation[cIdx]) continue;
        const clip = clips[cIdx];
        if (clip.isPhysics) continue;
        if (!isMonotonicCompatible(cIdx, sIdx)) continue;

        const cStart = clip.clipStartSec + (clip.offsetSec || 0);
        const signedDiff = cStart - sub.startSec;
        const timeDist = Math.abs(signedDiff);

        // Never pull a clip that starts > 0.75s before `sub.startSec`, starts after `sub.endSec + 0.20s`, or sits inside `prevSub`
        if (signedDiff < -0.75 || signedDiff > 1.35 || cStart > sub.endSec + 0.20 || !isWithinTrackCorridor(cIdx, sub.startSec)) continue;
        if (prevSub && cStart <= prevSub.endSec + 0.25 && sub.startSec - cStart > 0.55) continue;

        const subDur = Math.max(0.25, sub.endSec - sub.startSec);
        const durFit = Math.min(clip.durationSec, subDur) / Math.max(clip.durationSec, subDur);
        const speechStats = measureClipActiveSpeechStats(
          audioBuffersRef.current[clip.sourceAudioTrackId || track.id] || trackBuf,
          clip.sourceStartSec,
          clip.sourceEndSec
        );

        const recWords = normalizeSpeechText(clip.recognizedText || '');
        const hasAnyWhisperWords = recWords.length >= 2;
        const textSim = clip.recognizedText ? calculateTextSimilarity(clip.recognizedText, sub.text) : 0;

        const candidateScore =
          (2.5 - timeDist) * 2.0 +
          durFit * 2.5 +
          Math.min(2.0, speechStats.activeSpeechSec) +
          (hasAnyWhisperWords ? 2.0 : 0) +
          textSim * 3.0;

        if (candidateScore > bestCandidateScore) {
          bestCandidateScore = candidateScore;
          bestCIdx = cIdx;
        }
      }

      if (bestCIdx !== -1) {
        clipMatchedSubIdx[bestCIdx] = sIdx;
        assignedSubIndices.add(sIdx);
        if (clips[bestCIdx].recognizedText) {
          const sim = calculateTextSimilarity(clips[bestCIdx].recognizedText!, sub.text);
          clipMatchedByWhisper[bestCIdx] = Math.abs((clips[bestCIdx].clipStartSec + (clips[bestCIdx].offsetSec || 0)) - sub.startSec) > 1.2;
          clipWhisperScore[bestCIdx] = Math.max(60, Math.round(sim * 100));
        }
        expandMultiSubCoverage(bestCIdx, sIdx);
      }
    }

    // Sub-Pass 2B.2: Overlap-aware rescue for unsplit [pre-sub physics + dialogue] clips starting > 0.75s before sub.startSec
    // (including reclaiming clips falsely tagged `isPhysics && !physicsSynced` in an earlier pass)
    for (let sIdx = 0; sIdx < trSubs.length; sIdx++) {
      if (assignedSubIndices.has(sIdx)) continue;
      const sub = trSubs[sIdx];
      const prevSub = sIdx > 0 ? trSubs[sIdx - 1] : null;

      let bestCIdx = -1;
      let bestOverlap = 0;

      for (let cIdx = 0; cIdx < clips.length; cIdx++) {
        if (clipMatchedSubIdx[cIdx] !== -1 || clipIsSplitContinuation[cIdx]) continue;
        const clip = clips[cIdx];
        if (clip.physicsSynced) continue;
        if (!isMonotonicCompatible(cIdx, sIdx)) continue;

        const cStart = clip.clipStartSec + (clip.offsetSec || 0);
        const timelineShift = cStart - clip.sourceStartSec;
        const srcBuf = audioBuffersRef.current[clip.sourceAudioTrackId || track.id] || trackBuf;
        const srcWinStart = Math.max(clip.sourceStartSec, (sub.startSec - 0.20) - timelineShift);
        const srcWinEnd = Math.min(clip.sourceEndSec, (sub.endSec + 0.20) - timelineShift);
        const subAudioStats = srcBuf && srcWinEnd > srcWinStart + 0.08
          ? measureClipActiveSpeechStats(srcBuf, srcWinStart, srcWinEnd)
          : null;
        const hasDialogueSpeechInsideSub = subAudioStats ? subAudioStats.activeWindows >= 3 : true;

        const preMatch = evaluatePreSubPhysicsClipMatch({
          clipStartSec: cStart,
          clipDurationSec: clip.durationSec,
          subStartSec: sub.startSec,
          subEndSec: sub.endSec,
          prevSubEndSec: prevSub?.endSec,
          hasDialogueSpeechInsideSub,
        });

        if (preMatch.matches && preMatch.overlapWithSubSec > bestOverlap) {
          bestOverlap = preMatch.overlapWithSubSec;
          bestCIdx = cIdx;
        }
      }

      if (bestCIdx !== -1) {
        clipMatchedSubIdx[bestCIdx] = sIdx;
        assignedSubIndices.add(sIdx);
        expandMultiSubCoverage(bestCIdx, sIdx);
      }
    }

    const mappedClips: AudioClip[] = [];

    for (let cIdx = 0; cIdx < clips.length; cIdx++) {
      const clip = { ...clips[cIdx] };
      if (clip.speechOnsetOffsetSec === undefined || clip.speechOffsetSec === undefined) {
        const srcBuf = audioBuffersRef.current[clip.sourceAudioTrackId || track.id] || trackBuf;
        const bounds = detectClipSpeechBounds(srcBuf, clip.sourceStartSec, clip.sourceEndSec);
        clip.speechOnsetOffsetSec = bounds.onsetOffsetSec;
        clip.speechOffsetSec = bounds.offsetSec;
      }
      const onsetOffset = clip.speechOnsetOffsetSec || 0;
      const cStart = clip.clipStartSec + (clip.offsetSec || 0);
      const origStart = clip.rawSourceStartSec ?? clip.sourceStartSec ?? cStart;
      const bestSubIdx = clipMatchedSubIdx[cIdx];
      const bestSub = bestSubIdx !== -1 ? trSubs[bestSubIdx] : null;
      const isContinuation = clipIsSplitContinuation[cIdx];
      const matchedByWhisper = clipMatchedByWhisper[cIdx];

      const prevClipEnd = cIdx > 0
        ? (mappedClips[cIdx - 1].clipStartSec + (mappedClips[cIdx - 1].offsetSec || 0) + mappedClips[cIdx - 1].durationSec + TIMING_RULES.MIN_SAME_TRACK_GAP_SEC)
        : 0;
      const nextClipStart = cIdx + 1 < clips.length
        ? (clips[cIdx + 1].clipStartSec + (clips[cIdx + 1].offsetSec || 0) - TIMING_RULES.MIN_SAME_TRACK_GAP_SEC)
        : Infinity;

      if (bestSub && bestSubIdx !== -1) {
        if (isContinuation) {
          // 2nd/3rd part of a split phrase: lock in place on its recorded timestamp!
          clip.isPhysics = false;
          clip.isSplitContinuation = true;
          clip.text = `${bestSub.text} (ч. 2)`;
          clip.matchedSubId = String(bestSub.id ?? bestSubIdx);
          clip.coveredSubIds = [String(bestSub.id ?? bestSubIdx)];
          clip.targetSubStartSec = Number(cStart.toFixed(3));
          clip.targetSubEndSec = bestSub.endSec;
          clip.timeDiffSec = 0;
          clip.timingIssue = null;
          clip.timingIssueText = undefined;
        } else {
          const coveredIdxs = clipCoveredSubIndices[cIdx].length > 0 ? clipCoveredSubIndices[cIdx] : [bestSubIdx];
          const coveredSubs = coveredIdxs.map(idx => trSubs[idx]).filter(Boolean);
          const firstSub = coveredSubs[0] || bestSub;
          const lastSub = coveredSubs[coveredSubs.length - 1] || bestSub;

          const firstAnchor = findOriginalVocalsAnchorForSub(vocalsBuf ?? undefined, firstSub.startSec, firstSub.endSec, vocalsNoiseDb);
          const lastAnchor = lastSub === firstSub
            ? firstAnchor
            : findOriginalVocalsAnchorForSub(vocalsBuf ?? undefined, lastSub.startSec, lastSub.endSec, vocalsNoiseDb);

          // Target start places pre-roll/breath LEFT of original speech attack with anti-rush protection
          const desiredClipStart = computeTargetClipStartSec({
            anchorStartSec: firstAnchor.anchorStartSec,
            anchorEndSec: lastAnchor.anchorEndSec,
            speechOnsetOffsetSec: onsetOffset,
            hasRefVocal: firstAnchor.hasRefVocal,
          });
          const maxAutoShift = getMaxSafeShiftSec(Boolean(firstAnchor.hasRefVocal || matchedByWhisper));
          let surgicalTarget = Math.max(origStart - maxAutoShift, Math.min(origStart + maxAutoShift, desiredClipStart));
          surgicalTarget = Math.max(prevClipEnd, Math.min(surgicalTarget, Math.max(prevClipEnd, nextClipStart - clip.durationSec)));
          surgicalTarget = Number(Math.max(0, surgicalTarget).toFixed(3));

          // Deviation measured at actual vocal attack point vs original vocal/subtitle anchor
          const effectivePreRoll = Math.min(TIMING_RULES.MAX_ONSET_PREROLL_SEC, Math.max(0, onsetOffset));
          const actualVocalStart = cStart + effectivePreRoll;
          const rawTimeDiff = actualVocalStart - firstAnchor.anchorStartSec;
          const absRawDiff = Math.abs(rawTimeDiff);
          const effectiveShift = Math.abs(surgicalTarget - cStart);

          clip.isPhysics = false;
          clip.isSplitContinuation = false;
          clip.refVocalStartSec = firstAnchor.refVocalStartSec;
          clip.refVocalEndSec = lastAnchor.refVocalEndSec;
          clip.hasRefVocalAnchor = firstAnchor.hasRefVocal;
          clip.text = coveredSubs.length > 1
            ? coveredSubs.map(s => s.text).join(' / ')
            : firstSub.text;
          clip.matchedSubId = String(firstSub.id ?? bestSubIdx);
          clip.coveredSubIds = coveredSubs.map((s, idx) => String(s.id ?? coveredIdxs[idx]));
          clip.targetSubStartSec = surgicalTarget;
          clip.targetSubEndSec = lastAnchor.anchorEndSec;
          clip.timeDiffSec = Number(rawTimeDiff.toFixed(2));
          if (matchedByWhisper) {
            clip.whisperMatchedScore = clipWhisperScore[cIdx];
          }

          // Strict Rule: phrase is exempt ONLY if vocal attack is within anti-rush window AND vocal end overhang <= min(25%, 0.35s)
          const timingExempt = isPhraseTimingNotRequired(
            cStart,
            clip.durationSec,
            firstAnchor.anchorStartSec,
            lastAnchor.anchorEndSec,
            onsetOffset,
            clip.speechOffsetSec,
            firstAnchor.hasRefVocal
          );
          const preSubPhysicsCheck = evaluatePreSubPhysicsClipMatch({
            clipStartSec: cStart,
            clipDurationSec: clip.durationSec,
            subStartSec: firstSub.startSec,
            subEndSec: lastSub.endSec,
            anchorStartSec: firstAnchor.anchorStartSec,
            anchorEndSec: lastAnchor.anchorEndSec,
            prevSubEndSec: bestSubIdx > 0 ? trSubs[bestSubIdx - 1]?.endSec : undefined,
          });

          if (timingExempt.notRequired || (preSubPhysicsCheck.matches && preSubPhysicsCheck.shouldKeepInPlace)) {
            clip.timingNotRequired = true;
            clip.timingNotRequiredReason = preSubPhysicsCheck.matches && preSubPhysicsCheck.shouldKeepInPlace
              ? 'Предударная физика перед фразой: реплика уже звучит в окне субтитра'
              : timingExempt.reason;
            clip.timingIssue = null;
            clip.timingIssueText = undefined;
            clip.targetSubStartSec = cStart;
          } else if (matchedByWhisper && effectiveShift >= 0.25) {
            clip.timingNotRequired = false;
            clip.timingIssue = 'orphan';
            clip.timingIssueText = `Подтяжка к оригиналу: «${(clip.recognizedText || clip.text).slice(0, 20)}» ➔ [${formatSeconds(surgicalTarget)}]`;

            newIssues.push({
              id: `issue_orphan_matched_${clip.id}`,
              type: 'orphan',
              trackId: track.id,
              dubberName,
              characterName,
              clipId: clip.id,
              timeSec: cStart,
              durationSec: clip.durationSec,
              subText: clip.text,
              subStartSec: surgicalTarget,
              subEndSec: lastAnchor.anchorEndSec,
              whisperText: clip.recognizedText,
              whisperMatchScore: clipWhisperScore[cIdx],
              description: `Привязка реплики «${(clip.recognizedText || clip.text).slice(0, 35)}» ➔ [${formatSeconds(surgicalTarget)}]`
            });
          } else if ((absRawDiff > TIMING_RULES.TARGET_ATTACK_ACCURACY_SEC || !timingExempt.notRequired) && effectiveShift >= TIMING_RULES.MIN_EFFECTIVE_SHIFT_SEC) {
            const anchorTag = firstAnchor.hasRefVocal ? 'вокалу оригинала' : 'субтитру';
            clip.timingNotRequired = false;
            clip.timingIssue = 'desync';
            clip.timingIssueText = rawTimeDiff > 0
              ? `Атака голоса опаздывает на +${absRawDiff.toFixed(2)}с по ${anchorTag} (сдвиг до ${formatSeconds(surgicalTarget)})`
              : `Атака голоса спешит на -${absRawDiff.toFixed(2)}с по ${anchorTag} (сдвиг до ${formatSeconds(surgicalTarget)})`;

            newIssues.push({
              id: `issue_desync_${clip.id}`,
              type: 'desync',
              trackId: track.id,
              dubberName,
              characterName,
              clipId: clip.id,
              timeSec: cStart,
              durationSec: clip.durationSec,
              subText: clip.text,
              subStartSec: surgicalTarget,
              subEndSec: lastAnchor.anchorEndSec,
              timeDiffSec: Number(rawTimeDiff.toFixed(2)),
              description: rawTimeDiff > 0
                ? `Фраза #${cIdx + 1} опаздывает на +${absRawDiff.toFixed(2)}с (${anchorTag}): «${clip.text.slice(0, 35)}»`
                : `Фраза #${cIdx + 1} спешит на -${absRawDiff.toFixed(2)}с (${anchorTag}): «${clip.text.slice(0, 35)}»`
            });
          } else {
            clip.timingNotRequired = false;
            clip.timingIssue = null;
            clip.timingIssueText = undefined;
          }
        }
      } else {
        // Sub-Pass 2C: Unmatched clip where there is NO unvoiced subtitle in the corridor -> Protected "Физика" (sigh, gasp, grunt, laugh)
        clip.isPhysics = true;
        clip.timingIssue = null;
        clip.timingIssueText = undefined;
        clip.targetSubStartSec = undefined;
        clip.matchedSubId = undefined;
        clip.coveredSubIds = undefined;
        if (!clip.text || clip.text.startsWith('Фраза ')) {
          clip.text = `⚡ Физика (${characterName})`;
        }
        totalPhysicsDetected++;
      }

      mappedClips.push(clip);
    }

    // Rule 2B: Adaptive internal pause split (>180ms in vocals) or compression (>300ms -> 120ms when vocals continuous)
    const { clips: adaptedClips } = applyAdaptiveInternalPauseRuleOnTrack({
      track,
      clips: mappedClips,
      trSubs,
      audioBuffer: trackBuf,
      vocalsBuffer: vocalsBuf ?? undefined,
      vocalsNoiseDbHint: vocalsNoiseDb,
      addLog
    });
    updatedClips[track.id] = adaptedClips;
  }

  // Rule 4: Cross-role rescue FIRST for unvoiced subtitles matching another track's orphan/physics clip
  const { rescuedSubKeys } = rescueCrossRoleMissingSubtitles({
    tracks,
    clipsMap: updatedClips,
    trackSubLinesMap,
    vocalsBuffer: vocalsBuf ?? undefined,
    vocalsNoiseDbHint: vocalsNoiseDb,
    audioBuffersMap: audioBuffersRef.current,
    applyShift: false,
    addLog
  });

  // Rule 1: Smart "Физика" Sync against remaining unoccupied original_vocals.wav bursts (±1.0s)
  applyPhysicsSmartSyncOnMap({
    tracks,
    clipsMap: updatedClips,
    trackSubLinesMap,
    vocalsBuffer: vocalsBuf ?? undefined,
    vocalsNoiseDbHint: vocalsNoiseDb,
    applyShift: false,
    addLog
  });

  // Pass 2D: Final Missing Subtitle check across all tracks (taking Rule 4 & cross-dubber coverage into account)
  for (const track of tracks) {
    const dubberName = track.participant || track.dubberName || 'Даббер';
    const characterName = track.character || track.characterName || 'Персонаж';
    const trSubs = [...(trackSubLinesMap[track.id] || [])].sort((a, b) => a.startSec - b.startSec);

    for (let sIdx = 0; sIdx < trSubs.length; sIdx++) {
      const sub = trSubs[sIdx];
      const subIdStr = String(sub.id ?? sIdx);
      if (rescuedSubKeys.has(`${track.id}_${subIdStr}`)) continue;

      const subDur = Math.max(0.25, sub.endSec - sub.startSec);
      const groupCoverage = isSubtitleCoveredInTrackGroup({
        trackId: track.id,
        subIdStr,
        sub,
        tracks,
        clipsMap: updatedClips,
        rescuedSubKeys,
        toleranceSec: 0.25,
      });
      if (groupCoverage.covered) continue;

      const voicedByOtherDubber = tracks.some(otherTr => {
        if (otherTr.id === track.id || isFixTrack(otherTr)) return false;
        const otherList = updatedClips[otherTr.id] || [];
        return otherList.some(oc => {
          if (oc.matchedSubId === subIdStr && oc.crossRoleTargetTrackId === track.id) return true;
          if (oc.durationSec >= 90) return false;
          const oStart = oc.clipStartSec + (oc.offsetSec || 0);
          if (!oc.isPhysics) {
            const oEnd = oStart + oc.durationSec;
            const ov = Math.min(oEnd, sub.endSec + 0.25) - Math.max(oStart, sub.startSec - 0.25);
            return ov >= Math.min(0.28, subDur * 0.35);
          }
          if (oc.matchedSubId) return false;
          const crossCheck = evaluateCrossRoleClipMatch({
            clipStartSec: oStart,
            clipDurationSec: oc.durationSec,
            speechOnsetOffsetSec: oc.speechOnsetOffsetSec || 0,
            speechOffsetSec: oc.speechOffsetSec,
            subStartSec: sub.startSec,
            subEndSec: sub.endSec,
          });
          return crossCheck.matches && crossCheck.isDirectOverlap;
        });
      });

      if (voicedByOtherDubber) {
        crossDubberCoveredCount++;
      } else {
        newIssues.push({
          id: `issue_missing_${track.id}_${sub.id || sIdx}`,
          type: 'missing',
          trackId: track.id,
          dubberName,
          characterName,
          timeSec: sub.startSec,
          durationSec: sub.endSec - sub.startSec,
          subText: sub.text,
          subStartSec: sub.startSec,
          subEndSec: sub.endSec,
          description: `Пропущена реплика «${characterName}»: «${sub.text.slice(0, 40)}» [${formatSeconds(sub.startSec)}]`
        });

        newMissingMarkers.push({
          id: `missing_${track.id}_${sub.id ?? sIdx}`,
          subId: subIdStr,
          trackId: track.id,
          dubberName,
          characterName,
          startSec: sub.startSec,
          endSec: sub.endSec,
          text: sub.text
        });
      }
    }
  }

  // Edge Cutoff Detection & Safe Auto-Extension (for clipped ends and fix splices)
  let totalAutoExtended = 0;
  let totalRemainingCutoffs = 0;
  for (const track of tracks) {
    const healed = analyzeAndHealClipEdgeCutoffs({
      clips: updatedClips[track.id] || [],
      audioBuffers: audioBuffersRef.current,
      defaultTrackId: track.id,
    });
    updatedClips[track.id] = healed.clips;
    totalAutoExtended += healed.autoExtendedCount;
    totalRemainingCutoffs += healed.remainingCutoffCount;
  }
  const cutoffIssues = collectEdgeCutoffIssues(updatedClips);
  if (cutoffIssues.length > 0) {
    newIssues.push(...cutoffIssues);
  }
  if (totalAutoExtended > 0 || totalRemainingCutoffs > 0) {
    addLog(
      `🎚 [Проверка краёв громкости] Автодотянуто клипов: ${totalAutoExtended}, невылеченных обрывов подсвечено: ${totalRemainingCutoffs}.`,
      totalRemainingCutoffs > 0 ? 'warn' : 'info'
    );
  }

  return {
    updatedClips,
    newIssues,
    newMissingMarkers,
    totalPhysicsDetected,
    totalMultiSubClips,
    crossDubberCoveredCount,
  };
}
