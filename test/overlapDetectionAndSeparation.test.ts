import { describe, it, expect } from 'vitest';
import {
  TIMING_RULES,
  isIntentionalOverlapDecision,
  isDialogueSubtitleLine,
  doSubtitleSpansOverlapInAss,
} from '../shared/timingRules';
import { separateOverlappingClipPairService } from '../src/components/timing/timing.service';
import { applySoftTimeFitToTrackClips } from '../src/components/timing/timing.edgeRules.service';
import { scanActorOverlaps } from '../src/lib/qa/detector/missingLinesMatcher';
import type { AudioClip } from '../src/components/timing/timing.types';
import type { SubtitleLine, Track } from '../src/types';

type VoicedRecord = Parameters<typeof scanActorOverlaps>[0][number];

const makeClip = (overrides: Partial<AudioClip>): AudioClip => ({
  id: 'clip_1',
  trackId: 'tr1',
  dubberName: 'ActorA',
  characterName: 'Hero',
  clipStartSec: 10.0,
  durationSec: 2.0,
  sourceStartSec: 10.0,
  sourceEndSec: 12.0,
  volumePercent: 100,
  isFix: false,
  hasCollision: false,
  offsetSec: 0,
  text: 'Реплика',
  ...overrides,
});

const makeSub = (overrides: Partial<SubtitleLine>): SubtitleLine => ({
  id: 1,
  rawLineIndex: 0,
  start: '0:00:10.00',
  end: '0:00:12.00',
  startSec: 10.0,
  endSec: 12.0,
  name: 'Hero',
  style: 'Default',
  text: 'Реплика',
  ...overrides,
});

describe('Intentional vs Unwanted Overlap Rules (.ass Source of Truth)', () => {
  it('preserves .ass interruptions (>= 50ms overlap) and does not separate them', () => {
    const sub1 = makeSub({ id: 1, startSec: 10.0, endSec: 12.0, name: 'Hero' });
    const sub2 = makeSub({ id: 2, startSec: 11.75, endSec: 13.5, name: 'Rival' });

    expect(
      isIntentionalOverlapDecision({
        overlapSec: 0.25,
        earlyDurSec: 2.0,
        lateDurSec: 1.75,
        sub1,
        sub2,
      })
    ).toBe(true);

    const earlyClip = makeClip({
      id: 'c1',
      trackId: 'tr1',
      dubberName: 'ActorA',
      matchedSubId: '1',
      clipStartSec: 10.0,
      durationSec: 2.0,
      sourceStartSec: 10.0,
      sourceEndSec: 12.0,
      hasCollision: true,
      timingIssue: 'overlap',
    });
    const lateClip = makeClip({
      id: 'c2',
      trackId: 'tr2',
      dubberName: 'ActorB',
      matchedSubId: '2',
      clipStartSec: 11.75,
      durationSec: 1.75,
      sourceStartSec: 11.75,
      sourceEndSec: 13.5,
      hasCollision: true,
      timingIssue: 'overlap',
    });

    const moved = separateOverlappingClipPairService({
      earlyClip,
      lateClip,
      earlyTrackClips: [earlyClip],
      lateTrackClips: [lateClip],
      trackSubLinesMap: { tr1: [sub1], tr2: [sub2] },
      subtitles: [sub1, sub2],
    });

    expect(moved).toBe(false);
    expect(earlyClip.clipStartSec).toBe(10.0);
    expect(lateClip.clipStartSec).toBe(11.75);
    expect(earlyClip.hasCollision).toBe(false);
    expect(lateClip.hasCollision).toBe(false);
  });

  it('preserves background / contained speech present in .ass without pushing clips apart', () => {
    const mainSub = makeSub({ id: 10, startSec: 10.0, endSec: 15.0, name: 'Main' });
    const bgSub = makeSub({ id: 11, startSec: 11.2, endSec: 12.8, name: 'Crowd' });

    expect(
      isIntentionalOverlapDecision({
        overlapSec: 1.6,
        earlyDurSec: 5.0,
        lateDurSec: 1.6,
        sub1: mainSub,
        sub2: bgSub,
      })
    ).toBe(true);

    const mainClip = makeClip({
      id: 'c_main',
      trackId: 'tr1',
      dubberName: 'ActorA',
      matchedSubId: '10',
      clipStartSec: 10.0,
      durationSec: 5.0,
      sourceStartSec: 10.0,
      sourceEndSec: 15.0,
    });
    const bgClip = makeClip({
      id: 'c_bg',
      trackId: 'tr2',
      dubberName: 'ActorB',
      matchedSubId: '11',
      clipStartSec: 11.2,
      durationSec: 1.6,
      sourceStartSec: 11.2,
      sourceEndSec: 12.8,
    });

    const moved = separateOverlappingClipPairService({
      earlyClip: mainClip,
      lateClip: bgClip,
      earlyTrackClips: [mainClip],
      lateTrackClips: [bgClip],
      trackSubLinesMap: { tr1: [mainSub], tr2: [bgSub] },
      subtitles: [mainSub, bgSub],
    });

    expect(moved).toBe(false);
    expect(mainClip.clipStartSec).toBe(10.0);
    expect(bgClip.clipStartSec).toBe(11.2);
  });

  it('detects and separates unwanted >0.35s tail overruns on touching sequential .ass subtitles (0.00s boundary)', () => {
    const sub1 = makeSub({ id: 1, startSec: 10.0, endSec: 12.0, name: 'Hero' });
    const sub2 = makeSub({ id: 2, startSec: 12.0, endSec: 14.0, name: 'Rival' });

    // Even with 0.55s collision (>0.35s threshold), sequential .ass lines MUST NOT be marked intentional!
    expect(
      isIntentionalOverlapDecision({
        overlapSec: 0.55,
        earlyDurSec: 2.55,
        lateDurSec: 1.5,
        sub1,
        sub2,
      })
    ).toBe(false);

    const earlyClip = makeClip({
      id: 'c1',
      trackId: 'tr1',
      dubberName: 'ActorA',
      matchedSubId: '1',
      clipStartSec: 10.0,
      durationSec: 2.55, // overruns 12.00s subtitle end by 0.55s
      sourceStartSec: 10.0,
      sourceEndSec: 12.55,
      speechOffsetSec: 2.38, // has 170ms silent tail + genuine speech tail overrun
      refVocalStartSec: 10.0,
      hasCollision: true,
      timingIssue: 'overlap',
    });
    const lateClip = makeClip({
      id: 'c2',
      trackId: 'tr2',
      dubberName: 'ActorB',
      matchedSubId: '2',
      clipStartSec: 12.05,
      durationSec: 1.4,
      sourceStartSec: 12.05,
      sourceEndSec: 13.45,
      refVocalStartSec: 12.05,
      hasCollision: true,
      timingIssue: 'overlap',
    });

    const moved = separateOverlappingClipPairService({
      earlyClip,
      lateClip,
      earlyTrackClips: [earlyClip],
      lateTrackClips: [lateClip],
      trackSubLinesMap: { tr1: [sub1], tr2: [sub2] },
      subtitles: [sub1, sub2],
    });

    expect(moved).toBe(true);
    const finalEarlyEnd = earlyClip.clipStartSec + earlyClip.durationSec;
    const finalLateStart = lateClip.clipStartSec;
    expect(finalLateStart).toBeGreaterThanOrEqual(
      finalEarlyEnd + TIMING_RULES.MIN_INTER_TRACK_GAP_SEC - 1e-3
    );
    expect(earlyClip.hasCollision).toBe(false);
    expect(lateClip.hasCollision).toBe(false);
  });

  it('does not suppress sequential collision when overrunning clip overtakes a short next clip', () => {
    const sub1 = makeSub({ id: 1, startSec: 10.0, endSec: 12.0, name: 'Hero' });
    const sub2 = makeSub({ id: 2, startSec: 12.1, endSec: 12.6, name: 'Rival' });

    const earlyClip = makeClip({
      id: 'c1',
      trackId: 'tr1',
      dubberName: 'ActorA',
      matchedSubId: '1',
      clipStartSec: 10.0,
      durationSec: 2.65, // ends at 12.65, PAST lateClip's end at 12.50!
      sourceStartSec: 10.0,
      sourceEndSec: 12.65,
      speechOffsetSec: 2.40,
      refVocalStartSec: 10.0,
    });
    const lateClip = makeClip({
      id: 'c2',
      trackId: 'tr2',
      dubberName: 'ActorB',
      matchedSubId: '2',
      clipStartSec: 12.15,
      durationSec: 0.35, // ends at 12.50 <= 12.65 + 0.15
      sourceStartSec: 12.15,
      sourceEndSec: 12.50,
    });

    const moved = separateOverlappingClipPairService({
      earlyClip,
      lateClip,
      earlyTrackClips: [earlyClip],
      lateTrackClips: [lateClip],
      trackSubLinesMap: { tr1: [sub1], tr2: [sub2] },
      subtitles: [sub1, sub2],
    });

    expect(moved).toBe(true);
    expect(lateClip.clipStartSec).toBeGreaterThanOrEqual(
      earlyClip.clipStartSec + earlyClip.durationSec + TIMING_RULES.MIN_INTER_TRACK_GAP_SEC - 1e-3
    );
  });

  it('trims colliding silent tail in Soft Time-Fit even when sequential .ass subtitles touch at 0.00s', () => {
    const sub1 = makeSub({ id: 1, startSec: 10.0, endSec: 11.2, name: 'Hero' });
    const sub2 = makeSub({ id: 2, startSec: 11.2, endSec: 12.4, name: 'Rival' });

    const c1 = makeClip({
      id: 'c1',
      trackId: 'tr1',
      matchedSubId: '1',
      clipStartSec: 10.0,
      durationSec: 2.0,
      sourceStartSec: 10.0,
      sourceEndSec: 12.0,
      speechOffsetSec: 1.75, // >25% overhang over 1.2s sub AND collides with c2 at 11.25s + has silent tail
    });
    const c2 = makeClip({
      id: 'c2',
      trackId: 'tr2',
      matchedSubId: '2',
      clipStartSec: 11.25,
      durationSec: 1.1,
      sourceStartSec: 11.25,
      sourceEndSec: 12.35,
    });

    const clipsMap = { tr1: [c1], tr2: [c2] };
    const fitStats = applySoftTimeFitToTrackClips({
      trackId: 'tr1',
      clipsMap,
      trackSubLinesMap: { tr1: [sub1], tr2: [sub2] },
      subtitles: [sub1, sub2],
    });

    expect(fitStats.trimmedCount).toBe(1);
    expect(c1.durationSec).toBeLessThan(2.0);
    // Still overhangs >25% after trimming trailing silence and collides with c2 -> activates safe playbackRate compression
    expect(fitStats.stretchedCount).toBe(1);
    expect(c1.timeFitApplied).toBe(true);
    expect(c1.playbackRate).toBeGreaterThanOrEqual(1.015);
    expect(c1.playbackRate).toBeLessThanOrEqual(TIMING_RULES.SOFT_TIME_FIT_MAX_RATE);
    expect(c1.durationSec).toBeLessThan(c1.unscaledDurationSec!);
  });

  it('checks all coveredSubIds for multi-subtitle clips and excludes screen signs from dialogue overlap detection', () => {
    const s1 = makeSub({ id: 1, startSec: 10.0, endSec: 11.5 });
    const s2 = makeSub({ id: 2, startSec: 11.6, endSec: 13.0 });
    const s3 = makeSub({ id: 3, startSec: 12.5, endSec: 14.0 });

    expect(doSubtitleSpansOverlapInAss([s1, s2], [s3])).toBe(true);

    expect(
      isDialogueSubtitleLine(makeSub({ name: 'Надпись', style: 'Sign', text: 'Глава 1' }))
    ).toBe(false);
    expect(
      isDialogueSubtitleLine(makeSub({ name: '', style: 'Default', text: '{\\pos(320,100)}Вывеска' }))
    ).toBe(false);
    expect(
      isDialogueSubtitleLine(makeSub({ name: 'Герой', style: 'Default', text: 'Привет!' }))
    ).toBe(true);
  });

  it('QA scanActorOverlaps preserves >=50ms .ass interruptions and flags sequential tail overruns', () => {
    const mockBuf = {
      sampleRate: 8000,
      numberOfChannels: 1,
      length: 8000,
      duration: 1.0,
      getChannelData: () => new Float32Array(8000),
    } as unknown as AudioBuffer;

    const trA: Track = { id: 'trA', participant: 'ActorA', character: 'Hero', status: 'recorded' };
    const trB: Track = { id: 'trB', participant: 'ActorB', character: 'Rival', status: 'recorded' };

    const baseMetrics = { peakDb: -12, rmsDb: -18, dynamicRangeDb: 12, clippingCount: 0 } as unknown as VoicedRecord['metrics'];
    const intA: VoicedRecord = {
      track: trA,
      audioBuffer: mockBuf,
      audioUrl: '',
      lineIndex: 0,
      line: makeSub({ id: 1, startSec: 5.0, endSec: 7.0, name: 'Hero', text: 'Эй!' }),
      subId: '1',
      subStartSec: 5.0,
      subEndSec: 7.0,
      subDurationSec: 2.0,
      speechStartSec: 5.0,
      speechEndSec: 7.0,
      speechDurationSec: 2.0,
      rawCharName: 'Hero',
      resolvedCharName: 'Hero',
      cleanedText: 'Эй!',
      metrics: baseMetrics,
      matchingAssignmentId: 'a1',
    };
    const intB: VoicedRecord = {
      track: trB,
      audioBuffer: mockBuf,
      audioUrl: '',
      lineIndex: 1,
      line: makeSub({ id: 2, startSec: 6.94, endSec: 8.5, name: 'Rival', text: 'Постой!' }),
      subId: '2',
      subStartSec: 6.94,
      subEndSec: 8.5,
      subDurationSec: 1.56,
      speechStartSec: 6.90,
      speechEndSec: 8.5,
      speechDurationSec: 1.6,
      rawCharName: 'Rival',
      resolvedCharName: 'Rival',
      cleanedText: 'Постой!',
      metrics: baseMetrics,
      matchingAssignmentId: 'a2',
    };

    expect(scanActorOverlaps([intA, intB], new Map(), null)).toHaveLength(0);

    // Sequential touching subs (0.00s): ActorA overruns by 0.45s -> MUST be flagged!
    const seqA: VoicedRecord = {
      ...intA,
      line: makeSub({ id: 1, startSec: 10.0, endSec: 12.0, name: 'Hero', text: 'Эй!' }),
      subStartSec: 10.0,
      subEndSec: 12.0,
      subDurationSec: 2.0,
      speechStartSec: 10.0,
      speechEndSec: 12.45,
      speechDurationSec: 2.45,
    };
    const seqB: VoicedRecord = {
      ...intB,
      line: makeSub({ id: 2, startSec: 12.0, endSec: 14.0, name: 'Rival', text: 'Постой!' }),
      subStartSec: 12.0,
      subEndSec: 14.0,
      subDurationSec: 2.0,
      speechStartSec: 12.0,
      speechEndSec: 13.8,
      speechDurationSec: 1.8,
    };

    const collisions = scanActorOverlaps([seqA, seqB], new Map(), null);
    expect(collisions).toHaveLength(1);
    expect(collisions[0].defectCategory).toBe('actor_overlap');
    expect(collisions[0].typeLabel).toContain('0.45');
  });
});
