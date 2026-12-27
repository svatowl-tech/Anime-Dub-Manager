import { describe, it, expect, vi } from 'vitest';
import { evaluateCrossRoleClipMatch } from '../shared/timingRules';
import { rescueCrossRoleMissingSubtitles } from '../src/components/timing/timing.edgeRules.service';
import { bindTrackClipsToSubtitlesMonotonicallyService } from '../src/components/timing/timing.waveform';
import { runStage1Pass1And2Engine } from '../src/components/timing/timing.stage1Pass1And2.engine';
import { scanSubtitlesForMissingAndTiming } from '../src/lib/qa/detector/missingLinesMatcher';
import type { DecodedTrackContext } from '../src/lib/qa/detector/missingLinesTypes';
import type { AudioClip, Episode, SubtitleLine, Track } from '../src/components/timing/timing.types';

function makeSpeechBuffer(durationSec: number, segments: Array<{ startSec: number; endSec: number; amp: number }>, sampleRate = 8000): AudioBuffer {
  const length = Math.ceil(durationSec * sampleRate);
  const data = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    let activeAmp = 0;
    for (const seg of segments) {
      if (t >= seg.startSec && t <= seg.endSec) {
        // Syllable-like amplitude modulation (varying dynamics so QA recognizes real speech vs stationary noise)
        const mod = 0.25 + 0.75 * Math.abs(Math.sin(2 * Math.PI * 3.5 * (t - seg.startSec)));
        activeAmp = seg.amp * mod;
        break;
      }
    }
    data[i] = activeAmp > 0 ? Math.sin(2 * Math.PI * 220 * t) * activeAmp : 0;
  }
  return {
    sampleRate,
    numberOfChannels: 1,
    length: data.length,
    duration: data.length / sampleRate,
    getChannelData: () => data,
  } as unknown as AudioBuffer;
}

function makeSub(id: number, startSec: number, endSec: number, text: string, actor: string): SubtitleLine {
  return {
    id,
    start: String(startSec),
    end: String(endSec),
    startSec,
    endSec,
    style: 'Default',
    name: actor,
    text,
    rawLineIndex: id,
  };
}

function makeTrack(id: string, participant: string, character: string): Track {
  return {
    id,
    participant,
    character,
    files: [],
    status: 'uploaded',
  } as unknown as Track;
}

describe('Cross-Role Misassigned Subtitle Rescue & False-Missing Prevention', () => {
  it('evaluateCrossRoleClipMatch accepts direct-overlap clips even with >40% duration variance and rejects micro-breaths', () => {
    // Subtitle is 1.20s [10.00..11.20], Actor B voiced it crisply at [9.95..11.95] (2.00s, +67% longer than sub)
    const directLong = evaluateCrossRoleClipMatch({
      clipStartSec: 9.95,
      clipDurationSec: 2.00,
      subStartSec: 10.00,
      subEndSec: 11.20,
    });
    expect(directLong.matches).toBe(true);
    expect(directLong.isDirectOverlap).toBe(true);

    // Pre-sub physics + phrase merged clip [8.70..11.80] covering misassigned sub [10.00..11.50]
    const mergedPreSub = evaluateCrossRoleClipMatch({
      clipStartSec: 8.70,
      clipDurationSec: 3.10,
      subStartSec: 10.00,
      subEndSec: 11.50,
    });
    expect(mergedPreSub.matches).toBe(true);
    expect(mergedPreSub.isDirectOverlap).toBe(true);
    expect(mergedPreSub.shouldKeepInPlace).toBe(true);

    // Tiny breath/click [10.10..10.25] (0.15s) must NOT clear a genuine missing line
    const tinyBreath = evaluateCrossRoleClipMatch({
      clipStartSec: 10.10,
      clipDurationSec: 0.15,
      subStartSec: 10.00,
      subEndSec: 11.50,
    });
    expect(tinyBreath.matches).toBe(false);

    // Unrelated far-away clip [14.00..15.20] must NOT rescue [10.00..11.50]
    const farClip = evaluateCrossRoleClipMatch({
      clipStartSec: 14.00,
      clipDurationSec: 1.20,
      subStartSec: 10.00,
      subEndSec: 11.50,
    });
    expect(farClip.matches).toBe(false);
  });

  it('rescueCrossRoleMissingSubtitles rescues Actor B misclassified physics clip even with >40% diff and prior physicsSynced, while protecting own simultaneous lines', () => {
    const trackA = makeTrack('trA', 'Даббер А', 'Герой А');
    const trackB = makeTrack('trB', 'Даббер Б', 'Герой Б');

    const subWronglyAssignedToA = makeSub(1, 10.00, 11.20, 'Случайно назначенная не тому дабберу реплика', 'Герой А');
    const subGenuineMissedOnA = makeSub(2, 20.00, 21.50, 'Реально пропущенная А при параллельной реплике Б', 'Герой А');
    const subOwnOnB = makeSub(3, 20.05, 21.55, 'Собственная параллельная реплика Б', 'Герой Б');

    const bRescuedCand: AudioClip = {
      id: 'b_clip_1',
      trackId: 'trB',
      dubberName: 'Даббер Б',
      characterName: 'Герой Б',
      text: '⚡ Физика (Герой Б)',
      sourceStartSec: 9.95,
      sourceEndSec: 11.95,
      clipStartSec: 9.95,
      durationSec: 2.00,
      offsetSec: 0,
      volumePercent: 100,
      isPhysics: true,
      physicsSynced: true,
    };

    const bOwnClip: AudioClip = {
      id: 'b_clip_2',
      trackId: 'trB',
      dubberName: 'Даббер Б',
      characterName: 'Герой Б',
      text: subOwnOnB.text,
      sourceStartSec: 20.05,
      sourceEndSec: 21.55,
      clipStartSec: 20.05,
      durationSec: 1.50,
      offsetSec: 0,
      volumePercent: 100,
      isPhysics: false,
      matchedSubId: '3',
      coveredSubIds: ['3'],
    };

    const clipsMap: Record<string, AudioClip[]> = {
      trA: [],
      trB: [bRescuedCand, bOwnClip],
    };

    const trackSubLinesMap: Record<string, SubtitleLine[]> = {
      trA: [subWronglyAssignedToA, subGenuineMissedOnA],
      trB: [subOwnOnB],
    };

    const res = rescueCrossRoleMissingSubtitles({
      tracks: [trackA, trackB],
      clipsMap,
      trackSubLinesMap,
      applyShift: false,
    });

    expect(res.rescuedSubKeys.has('trA_1')).toBe(true);
    expect(res.rescuedSubKeys.has('trA_2')).toBe(false);
    expect(bRescuedCand.isPhysics).toBe(false);
    expect(bRescuedCand.crossRoleMatched).toBe(true);
    expect(bRescuedCand.crossRoleTargetTrackId).toBe('trA');
    expect(bRescuedCand.matchedSubId).toBe('1');
    expect(bOwnClip.matchedSubId).toBe('3');
    expect(bOwnClip.crossRoleMatched).toBeFalsy();

    // Monotonic re-binding should reset stale crossRole flag so subsequent rescue can re-claim cleanly
    const reboundB = bindTrackClipsToSubtitlesMonotonicallyService(trackB, clipsMap.trB, [subOwnOnB], {});
    expect(reboundB[0].isPhysics).toBe(true);
    expect(reboundB[0].crossRoleMatched).toBe(false);
    clipsMap.trB = reboundB;
    const res2 = rescueCrossRoleMissingSubtitles({
      tracks: [trackA, trackB],
      clipsMap,
      trackSubLinesMap,
      applyShift: false,
    });
    expect(res2.rescuedSubKeys.has('trA_1')).toBe(true);
    expect(reboundB[0].isPhysics).toBe(false);
    expect(reboundB[0].crossRoleMatched).toBe(true);
  });

  it('runStage1Pass1And2Engine emits zero missing issues when misassigned subtitle is voiced by another dubber', async () => {
    const trackA = makeTrack('trA', 'Даббер А', 'Герой А');
    const trackB = makeTrack('trB', 'Даббер Б', 'Герой Б');

    const subA = makeSub(10, 5.00, 6.10, 'Ошибочно записано на А, но озвучил Б', 'Герой А');
    const bufA = makeSpeechBuffer(8.0, []);
    const bufB = makeSpeechBuffer(8.0, [{ startSec: 4.95, endSec: 6.95, amp: 0.45 }]);

    const clipB: AudioClip = {
      id: 'b_wrongsub',
      trackId: 'trB',
      dubberName: 'Даббер Б',
      characterName: 'Герой Б',
      text: 'Фраза #1',
      sourceStartSec: 4.95,
      sourceEndSec: 6.95,
      clipStartSec: 4.95,
      durationSec: 2.00,
      offsetSec: 0,
      volumePercent: 100,
      speechOnsetOffsetSec: 0.02,
      speechOffsetSec: 1.98,
    };

    const result = await runStage1Pass1And2Engine({
      tracks: [trackA, trackB],
      audioClips: { trA: [], trB: [clipB] },
      trackSubLinesMap: { trA: [subA], trB: [] },
      isSilenceRemoved: true,
      timingSettings: {
        minSilenceDurationSec: 0.24,
        leadInPaddingSec: 0.03,
        leadOutPaddingSec: 0.03,
        minSpeechDurationSec: 0.14,
        mergeCloseGapsSec: 0.22,
        silenceThresholdDb: -45,
        autoAnalyzeNoiseFloor: true,
        minGapSec: 0.08,
        autoTimeFitEnabled: true,
      } as never,
      vocalsPath: null,
      audioBuffersRef: { current: { trA: bufA, trB: bufB } },
      setIsSilenceRemoved: vi.fn(),
      updateProcess: vi.fn(),
      addLog: vi.fn(),
    });

    const missingIssues = result.newIssues.filter(i => i.type === 'missing');
    expect(missingIssues.length).toBe(0);
    expect(result.newMissingMarkers.length).toBe(0);
    expect(result.updatedClips.trB[0].isPhysics).toBe(false);
    expect(result.updatedClips.trB[0].crossRoleMatched).toBe(true);
  });

  it('QA missingLinesMatcher ignores false missing on misassigned subtitle voiced by unassigned other dubber, but flags simultaneous genuine missing', () => {
    const trackA = makeTrack('trA', 'Даббер А', 'Герой А');
    const trackB = makeTrack('trB', 'Даббер Б', 'Герой Б');

    const misassignedSub = makeSub(1, 2.00, 3.40, 'Реплика отдана не тому в сабах', 'Герой А');
    const simSubA = makeSub(2, 6.00, 7.40, 'Параллельная реплика А (забыта)', 'Герой А');
    const simSubB = makeSub(3, 6.05, 7.45, 'Параллельная реплика Б (озвучена)', 'Герой Б');

    const bufA = makeSpeechBuffer(9.0, []);
    const bufB = makeSpeechBuffer(9.0, [
      { startSec: 2.00, endSec: 3.35, amp: 0.45 },
      { startSec: 6.05, endSec: 7.40, amp: 0.45 },
    ]);

    const ctxA: DecodedTrackContext = {
      track: trackA,
      audioUrl: 'a.wav',
      audioBuffer: bufA,
      assignedCharacters: new Set(['герой а']),
      fixBuffer: null,
      fixAudioUrl: null,
    };
    const ctxB: DecodedTrackContext = {
      track: trackB,
      audioUrl: 'b.wav',
      audioBuffer: bufB,
      assignedCharacters: new Set(['герой б']),
      fixBuffer: null,
      fixAudioUrl: null,
    };

    const episode = {
      id: 'ep1',
      assignments: [],
    } as unknown as Episode;

    const { results } = scanSubtitlesForMissingAndTiming({
      episode,
      validSubLines: [misassignedSub, simSubA, simSubB],
      decodedTracks: [ctxA, ctxB],
      aliases: {},
      minDurationSec: 0.25,
      silencePeakThresholdDb: -42,
      silenceRmsThresholdDb: -52,
      speechDynamicThresholdDb: 4,
      scanMissingLines: true,
      scanTimingMismatches: false,
      shortLineThresholdPercent: 30,
      longLineThresholdPercent: 40,
      originalAudioBuffer: null,
    });

    const missingDetections = results.filter(r => r.defectCategory === 'missing_line');
    expect(missingDetections.length).toBe(1);
    expect(missingDetections[0].subId).toBe('2');
  });
});
