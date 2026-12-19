import { TIMING_RULES } from './timing.rules';
import { AudioClip, TimingIssue } from './timing.types';
import { formatSeconds } from './timing.utils';
import { getAudioBufferRoomNoiseDb } from './timing.dsp';

export interface EdgeCutoffHealResult {
  clips: AudioClip[];
  autoExtendedCount: number;
  remainingCutoffCount: number;
}

const MIN_DB = -96;

function ampToDb(amp: number): number {
  if (amp <= 1e-5) return MIN_DB;
  return 20 * Math.log10(amp);
}

/**
 * Измеряет RMS громкость отрезка [startSec, endSec] аудиобуфера в dBFS.
 */
export function measureEdgeWindowRmsDb(
  audioBuffer: AudioBuffer | undefined,
  startSec: number,
  endSec: number
): number {
  if (!audioBuffer || typeof audioBuffer.getChannelData !== 'function') return MIN_DB;
  const sr = audioBuffer.sampleRate;
  const numChannels = Math.max(1, audioBuffer.numberOfChannels || 1);
  const ch0 = audioBuffer.getChannelData(0);
  if (!ch0 || ch0.length === 0 || sr <= 0) return MIN_DB;

  const s = Math.max(0, Math.floor(Math.max(0, startSec) * sr));
  const e = Math.min(ch0.length, Math.ceil(Math.min(audioBuffer.duration, endSec) * sr));
  if (e <= s) return MIN_DB;

  let sumSq = 0;
  let count = 0;
  for (let i = s; i < e; i++) {
    let val = 0;
    for (let c = 0; c < numChannels; c++) {
      val += audioBuffer.getChannelData(c)[i];
    }
    val /= numChannels;
    sumSq += val * val;
    count++;
  }
  return count > 0 ? ampToDb(Math.sqrt(sumSq / count)) : MIN_DB;
}

function measureClipPeakRmsDb(audioBuffer: AudioBuffer, startSec: number, endSec: number): number {
  const sr = audioBuffer.sampleRate;
  const ch0 = audioBuffer.getChannelData(0);
  const winSamples = Math.max(64, Math.floor(sr * 0.02));
  const s = Math.max(0, Math.floor(startSec * sr));
  const e = Math.min(ch0.length, Math.ceil(endSec * sr));
  let peakRms = 0;
  for (let base = s; base + winSamples <= e; base += winSamples) {
    let sumSq = 0;
    for (let i = 0; i < winSamples; i++) {
      const v = ch0[base + i];
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / winSamples);
    if (rms > peakRms) peakRms = rms;
  }
  return ampToDb(peakRms);
}

/**
 * Детектор и безопасная автодотяжка резких обрывов громкости на краях клипов и стыках фиксов.
 * - Расширяет край до шумовой полки (макс. ±350 мс) с уважением к соседям на той же дорожке.
 * - Если край всё ещё обрывается громко (например, упёрся в соседний клип или границу файла),
 *   добавляет `edgeCutoffWarning`, чтобы подсветить проблему на таймлайне и в панели диагностики.
 */
export function analyzeAndHealClipEdgeCutoffs(params: {
  clips: AudioClip[];
  audioBuffers: Record<string, AudioBuffer | undefined>;
  defaultTrackId: string;
  trackNoiseDbHint?: number;
}): EdgeCutoffHealResult {
  const { clips, audioBuffers, defaultTrackId, trackNoiseDbHint } = params;
  if (clips.length === 0) {
    return { clips, autoExtendedCount: 0, remainingCutoffCount: 0 };
  }

  const winSec = TIMING_RULES.EDGE_CUTOFF_WINDOW_SEC;
  const maxExtendSec = TIMING_RULES.EDGE_CUTOFF_MAX_EXTEND_SEC;
  const stepSec = 0.01;
  const minGap = TIMING_RULES.MIN_SAME_TRACK_GAP_SEC;

  const sorted = [...clips]
    .map(c => ({ ...c }))
    .sort((a, b) => (a.clipStartSec + (a.offsetSec || 0)) - (b.clipStartSec + (b.offsetSec || 0)));

  let autoExtendedCount = 0;
  let remainingCutoffCount = 0;

  for (let idx = 0; idx < sorted.length; idx++) {
    const clip = sorted[idx];
    // Skip unsliced whole-track placeholders
    if (clip.durationSec >= 90) {
      delete clip.edgeCutoffWarning;
      continue;
    }

    const buf = audioBuffers[clip.sourceAudioTrackId || defaultTrackId];
    if (!buf || typeof buf.getChannelData !== 'function') {
      delete clip.edgeCutoffWarning;
      continue;
    }

    const noiseDb = trackNoiseDbHint ?? getAudioBufferRoomNoiseDb(buf);
    const clipPeakDb = measureClipPeakRmsDb(buf, clip.sourceStartSec, clip.sourceEndSec);
    if (clipPeakDb <= noiseDb + 10) {
      delete clip.edgeCutoffWarning;
      continue;
    }

    const cutoffThresholdDb = Math.max(
      noiseDb + TIMING_RULES.EDGE_CUTOFF_NOISE_MARGIN_DB,
      clipPeakDb - TIMING_RULES.EDGE_CUTOFF_PEAK_DIFF_DB
    );
    const safeTailDb = noiseDb + TIMING_RULES.EDGE_CUTOFF_SAFE_TAIL_MARGIN_DB;

    const curStart = clip.clipStartSec + (clip.offsetSec || 0);
    const curEnd = curStart + clip.durationSec;
    const prevEndLimit = idx > 0
      ? sorted[idx - 1].clipStartSec + (sorted[idx - 1].offsetSec || 0) + sorted[idx - 1].durationSec + minGap
      : 0;
    const nextStartLimit = idx + 1 < sorted.length
      ? sorted[idx + 1].clipStartSec + (sorted[idx + 1].offsetSec || 0) - minGap
      : Infinity;

    let newSrcStart = clip.sourceStartSec;
    let newSrcEnd = clip.sourceEndSec;
    let newClipStart = curStart;
    let leftExtSec = 0;
    let rightExtSec = 0;
    let clampedByNeighbor = false;

    // 1. Check LEFT edge
    const initLeftDb = measureEdgeWindowRmsDb(buf, newSrcStart, newSrcStart + winSec);
    const outsideLeftDb = measureEdgeWindowRmsDb(buf, Math.max(0, newSrcStart - winSec), newSrcStart);
    const isLeftCutoff = initLeftDb > cutoffThresholdDb && (newSrcStart <= 0.005 || outsideLeftDb > safeTailDb);

    if (isLeftCutoff) {
      const availTimeline = Math.max(0, curStart - prevEndLimit);
      const availFile = Math.max(0, newSrcStart);
      const maxLeft = Math.min(maxExtendSec, availFile, availTimeline);
      if (availTimeline < maxExtendSec && availFile > availTimeline) {
        clampedByNeighbor = true;
      }

      let probe = newSrcStart;
      let extended = 0;
      while (extended + stepSec <= maxLeft + 1e-6) {
        const nextProbe = Math.max(0, probe - stepSec);
        const probeDb = measureEdgeWindowRmsDb(buf, nextProbe, nextProbe + winSec);
        probe = nextProbe;
        extended += stepSec;
        if (probeDb <= safeTailDb) break;
      }

      if (extended > 0.001) {
        newSrcStart = Number(Math.max(0, newSrcStart - extended).toFixed(3));
        newClipStart = Number(Math.max(0, curStart - extended).toFixed(3));
        leftExtSec = extended;
      }
    }

    // 2. Check RIGHT edge
    const initRightDb = measureEdgeWindowRmsDb(buf, newSrcEnd - winSec, newSrcEnd);
    const outsideRightDb = measureEdgeWindowRmsDb(buf, newSrcEnd, Math.min(buf.duration, newSrcEnd + winSec));
    const isRightCutoff =
      initRightDb > cutoffThresholdDb && (newSrcEnd >= buf.duration - 0.005 || outsideRightDb > safeTailDb);

    if (isRightCutoff) {
      const availTimeline = Number.isFinite(nextStartLimit) ? Math.max(0, nextStartLimit - curEnd) : maxExtendSec;
      const availFile = Math.max(0, buf.duration - newSrcEnd);
      const maxRight = Math.min(maxExtendSec, availFile, availTimeline);
      if (availTimeline < maxExtendSec && availFile > availTimeline) {
        clampedByNeighbor = true;
      }

      let probe = newSrcEnd;
      let extended = 0;
      while (extended + stepSec <= maxRight + 1e-6) {
        const nextProbe = Math.min(buf.duration, probe + stepSec);
        const probeDb = measureEdgeWindowRmsDb(buf, Math.max(0, nextProbe - winSec), nextProbe);
        probe = nextProbe;
        extended += stepSec;
        if (probeDb <= safeTailDb) break;
      }

      if (extended > 0.001) {
        newSrcEnd = Number(Math.min(buf.duration, newSrcEnd + extended).toFixed(3));
        rightExtSec = extended;
      }
    }

    if (leftExtSec > 0 || rightExtSec > 0) {
      const rate = clip.playbackRate && clip.playbackRate > 1.005 ? clip.playbackRate : 1.0;
      const newUnscaledDur = Number(Math.max(0.05, newSrcEnd - newSrcStart).toFixed(3));
      clip.sourceStartSec = newSrcStart;
      clip.sourceEndSec = newSrcEnd;
      clip.clipStartSec = newClipStart;
      clip.offsetSec = 0;
      clip.unscaledDurationSec = newUnscaledDur;
      clip.durationSec = Number((newUnscaledDur / rate).toFixed(3));
      clip.edgeAutoExtended = {
        leftMs: Math.round(leftExtSec * 1000),
        rightMs: Math.round(rightExtSec * 1000),
        antiClickFadeMs: TIMING_RULES.EDGE_CUTOFF_FADE_MS,
      };
      autoExtendedCount++;
    }

    // 3. Re-measure healed edges — flag any remaining sharp cutoff
    const finalLeftDb = measureEdgeWindowRmsDb(buf, clip.sourceStartSec, clip.sourceStartSec + winSec);
    const finalRightDb = measureEdgeWindowRmsDb(buf, clip.sourceEndSec - winSec, clip.sourceEndSec);
    const stillLeftBad = isLeftCutoff && finalLeftDb > cutoffThresholdDb;
    const stillRightBad = isRightCutoff && finalRightDb > cutoffThresholdDb;

    if (stillLeftBad || stillRightBad) {
      const side: 'left' | 'right' | 'both' =
        stillLeftBad && stillRightBad ? 'both' : stillLeftBad ? 'left' : 'right';
      const detailParts: string[] = [];
      if (stillLeftBad) detailParts.push(`левый край ${Math.round(finalLeftDb)} дБ`);
      if (stillRightBad) detailParts.push(`правый край ${Math.round(finalRightDb)} дБ`);

      clip.edgeCutoffWarning = {
        side,
        leftEdgeDb: stillLeftBad ? Math.round(finalLeftDb) : undefined,
        rightEdgeDb: stillRightBad ? Math.round(finalRightDb) : undefined,
        clampedByNeighbor,
        reason: clampedByNeighbor
          ? `Резкий обрыв (${detailParts.join(', ')}) — автодотяжка ограничена соседней репликой`
          : `Резкий обрыв (${detailParts.join(', ')}) — сигнал не затухает в пределах ±${Math.round(maxExtendSec * 1000)} мс`,
      };
      remainingCutoffCount++;
    } else {
      delete clip.edgeCutoffWarning;
    }
  }

  return {
    clips: sorted,
    autoExtendedCount,
    remainingCutoffCount,
  };
}

/**
 * Преобразует оставшиеся предупреждения об обрыве громкости в записи панели проблем тайминга.
 */
export function collectEdgeCutoffIssues(clipsMap: Record<string, AudioClip[]>): TimingIssue[] {
  const issues: TimingIssue[] = [];
  for (const [trackId, list] of Object.entries(clipsMap || {})) {
    for (const clip of list || []) {
      const warn = clip.edgeCutoffWarning;
      if (!warn) continue;
      const startSec = Number((clip.clipStartSec + (clip.offsetSec || 0)).toFixed(3));
      const issueTime = warn.side === 'right' ? Number((startSec + clip.durationSec).toFixed(3)) : startSec;
      issues.push({
        id: `issue_cutoff_${clip.id}`,
        type: 'cutoff',
        severity: 'warning',
        trackId,
        dubberName: clip.dubberName,
        characterName: clip.characterName,
        clipId: clip.id,
        timeSec: issueTime,
        durationSec: clip.durationSec,
        subText: clip.text,
        description: `${warn.reason} [${formatSeconds(issueTime)}]`,
      });
    }
  }
  return issues;
}
