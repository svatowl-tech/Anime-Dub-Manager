import { describe, it, expect } from 'vitest';
import { TIMING_RULES } from '../shared/timingRules';
import {
  detectGlobalTrackOffset,
  applyGlobalOffsetToClips,
  resetGlobalOffsetOnClips,
} from '../src/components/timing/timing.globalOffset';
import { detectSpeechIntervals } from '../src/components/timing/timing.dsp';
import { applyAdaptiveInternalPauseRuleOnTrack } from '../src/components/timing/timing.edgeRules.service';
import {
  matchFixTrackToMainTrack,
  validatePostStitchIntegrity,
} from '../src/components/timing/timing.stitchIntegrity';
import {
  assignSubtitlesAcrossSplitTracks,
  isSubtitleCoveredInTrackGroup,
} from '../src/components/timing/timing.splitTrackPool';
import {
  analyzeAndHealClipEdgeCutoffs,
  collectEdgeCutoffIssues,
} from '../src/components/timing/timing.edgeCutoff';
import { computeTimingSyncQualitySummary } from '../src/components/timing/timing.rules';
import type { AudioClip } from '../src/components/timing/timing.types';
import type { Track, SubtitleLine } from '../src/types';

function makeMockAudioBuffer(durationSec: number, sampleRate = 8000, fillFn?: (t: number) => number): AudioBuffer {
  const length = Math.floor(durationSec * sampleRate);
  const data = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    data[i] = fillFn ? fillFn(t) : 0;
  }
  return {
    duration: durationSec,
    length,
    sampleRate,
    numberOfChannels: 1,
    getChannelData: () => data,
  } as unknown as AudioBuffer;
}

function makeSub(id: string, startSec: number, endSec: number, text = `Line ${id}`): SubtitleLine {
  return {
    id,
    start: String(startSec),
    end: String(endSec),
    startSec,
    endSec,
    text,
    name: 'Hero',
    style: 'Default',
    rawLineIndex: 0,
  };
}

function makeClip(overrides: Partial<AudioClip> = {}): AudioClip {
  return {
    id: 'c1',
    trackId: 't1',
    dubberName: 'Actor',
    characterName: 'Hero',
    clipStartSec: 1,
    durationSec: 1,
    sourceStartSec: 1,
    sourceEndSec: 2,
    text: 'Test',
    volumePercent: 100,
    offsetSec: 0,
    ...overrides,
  };
}

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: 't1',
    participant: 'Actor',
    dubberName: 'Actor',
    character: 'Hero',
    characterName: 'Hero',
    filePath: '/audio/actor.wav',
    ...overrides,
  } as Track;
}

describe('1. Global Track Offset Detection & Reset', () => {
  it('detects a constant positive track shift (+4.2s) from phrase onset consensus and resets cleanly', () => {
    const subs = [
      makeSub('1', 10.0, 11.5),
      makeSub('2', 15.0, 16.5),
      makeSub('3', 22.0, 23.2),
      makeSub('4', 30.0, 32.0),
    ];
    // Dubber recorded 4.2s earlier than reference video
    const phraseStarts = subs.map(s => s.startSec - 4.2);

    const res = detectGlobalTrackOffset({
      phraseStartsSec: phraseStarts,
      subLines: subs,
    });

    expect(res.shouldApply).toBe(true);
    expect(res.offsetSec).toBeCloseTo(4.2, 1);

    const clips = phraseStarts.map((st, idx) => makeClip({ id: `c_${idx}`, clipStartSec: st }));
    const shifted = applyGlobalOffsetToClips(clips, res.offsetSec);
    expect(shifted[0].clipStartSec).toBeCloseTo(10.0, 1);
    expect(shifted[0].globalTrackOffsetSec).toBeCloseTo(4.2, 1);

    const reverted = resetGlobalOffsetOnClips(shifted);
    expect(reverted.revertedSec).toBeCloseTo(4.2, 1);
    expect(reverted.clips[0].clipStartSec).toBeCloseTo(5.8, 1);
    expect(reverted.clips[0].globalTrackOffsetSec).toBeUndefined();
  });

  it('detects a negative track shift (-7.5s) via energy envelope cross-correlation', () => {
    const bursts: Array<[number, number]> = [
      [12.0, 13.0],
      [16.0, 17.5],
      [21.0, 22.2],
      [26.5, 28.0],
    ];
    const vocalsBuf = makeMockAudioBuffer(32, 4000, t =>
      bursts.some(([s, e]) => t >= s && t <= e) ? 0.5 * Math.sin(2 * Math.PI * 220 * t) : 0.001
    );
    // Dubber is shifted +7.5s late (needs -7.5s shift to align with vocals)
    const dubberBuf = makeMockAudioBuffer(40, 4000, t =>
      bursts.some(([s, e]) => t >= s + 7.5 && t <= e + 7.5) ? 0.5 * Math.sin(2 * Math.PI * 220 * t) : 0.001
    );

    const res = detectGlobalTrackOffset({
      audioBuffer: dubberBuf,
      vocalsBuffer: vocalsBuf,
      phraseStartsSec: bursts.map(([s]) => s + 7.5),
      subLines: bursts.map(([s, e], i) => makeSub(`s${i}`, s, e)),
    });

    expect(res.shouldApply).toBe(true);
    expect(res.offsetSec).toBeCloseTo(-7.5, 1);
    expect(res.method).toBe('combined');
  });

  it('does not apply offset on silent or aligned tracks', () => {
    const subs = [makeSub('1', 5, 6), makeSub('2', 10, 11), makeSub('3', 15, 16)];
    const resAligned = detectGlobalTrackOffset({
      phraseStartsSec: [5.05, 9.95, 15.10],
      subLines: subs,
    });
    expect(resAligned.shouldApply).toBe(false);
    expect(resAligned.offsetSec).toBe(0);
  });
});

describe('2. Phrase Protection (> 2.0s Pause Split Rule)', () => {
  it('enforces 2.0s minimum intra-subtitle split threshold in TIMING_RULES', () => {
    expect(TIMING_RULES.MIN_INTRA_SUB_SPLIT_PAUSE_SEC).toBe(2.0);
    expect(TIMING_RULES.INTERNAL_PAUSE_MIN_SEC).toBe(2.0);
  });

  it('does NOT split a phrase inside a single subtitle on 0.3s, 0.8s, or 1.8s pauses', () => {
    for (const pauseSec of [0.3, 0.8, 1.8]) {
      const subEnd = 1.0 + 1.0 + pauseSec + 1.0 + 0.5;
      const buf = makeMockAudioBuffer(subEnd + 1.0, 8000, t => {
        const inPart1 = t >= 1.0 && t <= 2.0;
        const inPart2 = t >= 2.0 + pauseSec && t <= 3.0 + pauseSec;
        return inPart1 || inPart2 ? 0.35 * Math.sin(2 * Math.PI * 300 * t) : 0.0005;
      });
      const ivs = detectSpeechIntervals(buf, {
        minSilenceDurationSec: 0.2,
        mergeCloseGapsSec: 0.16,
        subLines: [makeSub('s1', 0.8, subEnd)],
      });
      expect(ivs.length).toBe(1);
    }
  });

  it('DOES split when internal pause inside a long subtitle exceeds 2.0s (e.g. 2.6s)', () => {
    const pauseSec = 2.6;
    const buf = makeMockAudioBuffer(8.0, 8000, t => {
      const inPart1 = t >= 1.0 && t <= 2.0;
      const inPart2 = t >= 2.0 + pauseSec && t <= 3.2 + pauseSec;
      return inPart1 || inPart2 ? 0.35 * Math.sin(2 * Math.PI * 300 * t) : 0.0005;
    });
    const ivs = detectSpeechIntervals(buf, {
      minSilenceDurationSec: 0.2,
      mergeCloseGapsSec: 0.16,
      leadInPaddingSec: 0.12,
      leadOutPaddingSec: 0.18,
      subLines: [makeSub('s1', 0.8, 6.2)],
    });
    expect(ivs.length).toBe(2);
  });

  it('applyAdaptiveInternalPauseRuleOnTrack refuses to split on a 0.6s pause inside a subtitle', () => {
    const buf = makeMockAudioBuffer(5.0, 8000, t => {
      const inPart1 = t >= 0.5 && t <= 1.5;
      const inPart2 = t >= 2.1 && t <= 3.2;
      return inPart1 || inPart2 ? 0.4 * Math.sin(2 * Math.PI * 260 * t) : 0.0005;
    });
    const clip = makeClip({
      id: 'c1',
      clipStartSec: 0.4,
      durationSec: 3.0,
      sourceStartSec: 0.4,
      sourceEndSec: 3.4,
      matchedSubId: 's1',
    });
    const res = applyAdaptiveInternalPauseRuleOnTrack({
      track: makeTrack(),
      clips: [clip],
      trSubs: [makeSub('s1', 0.4, 3.4, 'Очень длинная фраза с драматической паузой')],
      audioBuffer: buf,
      vocalsBuffer: buf,
    });
    expect(res.splitCount).toBe(0);
    expect(res.compressedCount).toBe(0);
    expect(res.clips.length).toBe(1);
  });
});

describe('3. Atomic Fix Stitching Integrity Gate & Strict Pairing', () => {
  it('blocks collapsing 4 tracks into 1 and reports explicit failure reasons', () => {
    const tracksBefore = [
      makeTrack({ id: 't1', participant: 'Actor 1' }),
      makeTrack({ id: 't2', participant: 'Actor 2' }),
      makeTrack({ id: 't3', participant: 'Actor 3' }),
      makeTrack({ id: 't4', participant: 'Actor 4' }),
      makeTrack({ id: 't1_fix', participant: 'Actor 1 (Фикс)' }),
    ];
    const clipsBefore: Record<string, AudioClip[]> = {
      t1: [makeClip({ id: 'a1', trackId: 't1' }), makeClip({ id: 'a2', trackId: 't1' })],
      t2: [makeClip({ id: 'b1', trackId: 't2' })],
      t3: [makeClip({ id: 'c1', trackId: 't3' })],
      t4: [makeClip({ id: 'd1', trackId: 't4' })],
      t1_fix: [makeClip({ id: 'f1', trackId: 't1_fix', isFix: true })],
    };

    const collapsedTracks = [tracksBefore[0]];
    const collapsedClips = { t1: clipsBefore.t1 };

    const check = validatePostStitchIntegrity({
      tracksBefore,
      clipsBefore,
      tracksAfter: collapsedTracks,
      clipsAfter: collapsedClips,
    });
    expect(check.ok).toBe(false);
    expect(check.reasons.length).toBeGreaterThanOrEqual(2);
    expect(check.details.mainTracksBefore).toBe(4);
    expect(check.details.mainTracksAfter).toBe(1);
  });

  it('blocks unexplained >30% dialogue phrase loss on a single track', () => {
    const tracksBefore = [makeTrack({ id: 't1' }), makeTrack({ id: 't1_fix', participant: 'Actor Fix' })];
    const clipsBefore = {
      t1: Array.from({ length: 10 }, (_, i) => makeClip({ id: `c${i}`, trackId: 't1', clipStartSec: i * 2 })),
      t1_fix: [makeClip({ id: 'f1', trackId: 't1_fix', isFix: true })],
    };
    const clipsAfter = {
      t1: clipsBefore.t1.slice(0, 6), // 40% lost!
    };
    const check = validatePostStitchIntegrity({
      tracksBefore,
      clipsBefore,
      tracksAfter: [tracksBefore[0]],
      clipsAfter,
    });
    expect(check.ok).toBe(false);
    expect(check.reasons.some(r => r.includes('40%'))).toBe(true);
  });

  it('refuses ambiguous fix pairing instead of dumping into mainTracks[0]', () => {
    const mainTracks = [
      makeTrack({ id: 't1', character: 'Naruto', dubberName: 'Ivan' }),
      makeTrack({ id: 't2', character: 'Sasuke', dubberName: 'Ivan' }),
    ];
    const ambiguousFix = makeTrack({
      id: 'mystery_fix_file',
      character: 'Unknown',
      dubberName: 'Ivan',
      participant: 'Ivan Фикс',
    });
    const res = matchFixTrackToMainTrack({
      fixTrack: ambiguousFix,
      mainTracks,
      audioBuffers: {},
      clipsMap: {},
    });
    expect(res.mainTrack).toBeNull();
  });

  it('allows valid fix stitch when all main tracks and phrases are preserved', () => {
    const tracksBefore = [
      makeTrack({ id: 't1', participant: 'Actor 1' }),
      makeTrack({ id: 't2', participant: 'Actor 2' }),
      makeTrack({ id: 't1_fix', participant: 'Actor 1 Фикс' }),
    ];
    const clipsBefore = {
      t1: [makeClip({ id: 'a1', trackId: 't1' }), makeClip({ id: 'a2', trackId: 't1' })],
      t2: [makeClip({ id: 'b1', trackId: 't2' })],
      t1_fix: [makeClip({ id: 'f1', trackId: 't1_fix', isFix: true })],
    };
    const tracksAfter = [tracksBefore[0], tracksBefore[1]];
    const clipsAfter = {
      t1: [makeClip({ id: 'a1_fix', trackId: 't1', isFix: true }), makeClip({ id: 'a2', trackId: 't1' })],
      t2: clipsBefore.t2,
    };
    const check = validatePostStitchIntegrity({
      tracksBefore,
      clipsBefore,
      tracksAfter,
      clipsAfter,
    });
    expect(check.ok).toBe(true);
    expect(check.reasons).toEqual([]);
  });
});

describe('4. Split-Track Logical Coverage Pool (N >= 2)', () => {
  it('distributes subtitles across 3 split tracks using acoustic activity instead of dropping track 3', () => {
    const t1 = makeTrack({ id: 't1', participant: 'Max (часть 1)', dubberName: 'Max', character: 'Hero' });
    const t2 = makeTrack({ id: 't2', participant: 'Max (часть 2)', dubberName: 'Max', character: 'Hero' });
    const t3 = makeTrack({ id: 't3', participant: 'Max (часть 3)', dubberName: 'Max', character: 'Hero' });
    const subs = [
      makeSub('s1', 1.0, 2.0),
      makeSub('s2', 5.0, 6.0),
      makeSub('s3', 9.0, 10.0),
    ];
    const b1 = makeMockAudioBuffer(12, 4000, t => (t >= 1.0 && t <= 2.0 ? 0.35 : 0.001));
    const b2 = makeMockAudioBuffer(12, 4000, t => (t >= 5.0 && t <= 6.0 ? 0.35 : 0.001));
    const b3 = makeMockAudioBuffer(12, 4000, t => (t >= 9.0 && t <= 10.0 ? 0.35 : 0.001));

    const assigned = assignSubtitlesAcrossSplitTracks([t1, t2, t3], subs, { t1: b1, t2: b2, t3: b3 });
    expect(assigned.t1.map(s => s.id)).toEqual(['s1']);
    expect(assigned.t2.map(s => s.id)).toEqual(['s2']);
    expect(assigned.t3.map(s => s.id)).toEqual(['s3']);
  });

  it('marks subtitle as covered when sibling split track voices it (zero false missing)', () => {
    const t1 = makeTrack({ id: 't1', participant: 'Max (часть 1)', dubberName: 'Max', character: 'Hero' });
    const t2 = makeTrack({ id: 't2', participant: 'Max (часть 2)', dubberName: 'Max', character: 'Hero' });
    const sub = makeSub('s2', 5.0, 6.2);
    const clipsMap: Record<string, AudioClip[]> = {
      t1: [],
      t2: [makeClip({ id: 'c2', trackId: 't2', clipStartSec: 5.0, durationSec: 1.2, matchedSubId: 's2' })],
    };
    const res = isSubtitleCoveredInTrackGroup({
      trackId: 't1',
      subIdStr: 's2',
      sub,
      tracks: [t1, t2],
      clipsMap,
    });
    expect(res.covered).toBe(true);
    expect(res.coveringTrackId).toBe('t2');
  });
});

describe('5. Abrupt Volume Cutoff Detection & Safe Auto-Extension', () => {
  it('auto-extends a clipped right edge into natural decay tail and clears warning', () => {
    // Speech from 1.0..2.2s, drops cleanly to silence at 2.2s
    const buf = makeMockAudioBuffer(4.0, 8000, t => {
      if (t >= 1.0 && t <= 2.2) return 0.4 * Math.sin(2 * Math.PI * 240 * t);
      return 0.0005;
    });
    // Clip was cut prematurely at 2.05s (mid-speech!)
    const clip = makeClip({
      id: 'c_cut',
      clipStartSec: 0.9,
      durationSec: 1.15,
      sourceStartSec: 0.9,
      sourceEndSec: 2.05,
    });

    const healed = analyzeAndHealClipEdgeCutoffs({
      clips: [clip],
      audioBuffers: { t1: buf },
      defaultTrackId: 't1',
    });

    expect(healed.autoExtendedCount).toBe(1);
    expect(healed.clips[0].sourceEndSec).toBeGreaterThanOrEqual(2.2);
    expect(healed.clips[0].edgeAutoExtended?.rightMs).toBeGreaterThanOrEqual(140);
    expect(healed.clips[0].edgeCutoffWarning).toBeUndefined();
  });

  it('flags edgeCutoffWarning and creates a cutoff issue when auto-extend is blocked by neighbor', () => {
    const buf = makeMockAudioBuffer(5.0, 8000, t =>
      t >= 0.5 && t <= 4.0 ? 0.45 * Math.sin(2 * Math.PI * 220 * t) : 0.0005
    );
    const clip1 = makeClip({
      id: 'c1',
      clipStartSec: 0.8,
      durationSec: 1.0,
      sourceStartSec: 0.8,
      sourceEndSec: 1.8,
    });
    const clip2 = makeClip({
      id: 'c2',
      clipStartSec: 1.87, // Only 70ms gap — blocks full auto-extension
      durationSec: 1.0,
      sourceStartSec: 1.87,
      sourceEndSec: 2.87,
    });

    const healed = analyzeAndHealClipEdgeCutoffs({
      clips: [clip1, clip2],
      audioBuffers: { t1: buf },
      defaultTrackId: 't1',
    });

    expect(healed.remainingCutoffCount).toBeGreaterThanOrEqual(1);
    expect(healed.clips[0].edgeCutoffWarning).toBeDefined();
    expect(healed.clips[0].edgeCutoffWarning?.clampedByNeighbor).toBe(true);

    const issues = collectEdgeCutoffIssues({ t1: healed.clips });
    expect(issues.some(i => i.type === 'cutoff')).toBe(true);

    const summary = computeTimingSyncQualitySummary({ t1: healed.clips });
    expect(summary.edgeCutoffCount).toBeGreaterThanOrEqual(1);
  });
});
