import { describe, it, expect, vi } from 'vitest';
import { evaluatePreSubPhysicsClipMatch } from '../shared/timingRules';
import { detectSpeechIntervals, trySplitPreSubPhysicsClip } from '../src/components/timing/timing.dsp';
import { bindTrackClipsToSubtitlesMonotonicallyService } from '../src/components/timing/timing.waveform';
import { runStage1Pass1And2Engine } from '../src/components/timing/timing.stage1Pass1And2.engine';
import type { AudioClip, SubtitleLine, Track } from '../src/components/timing/timing.types';

function makeAudioBufferFrom10msFrames(frameAmps: number[], sampleRate = 8000): AudioBuffer {
  const winSamples = Math.floor(sampleRate * 0.01);
  const data = new Float32Array(frameAmps.length * winSamples);
  for (let f = 0; f < frameAmps.length; f++) {
    const amp = frameAmps[f];
    const base = f * winSamples;
    for (let i = 0; i < winSamples; i++) {
      data[base + i] = amp;
    }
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

describe('Pre-Subtitle Physics Splitting & False-Missing Prevention', () => {
  it('evaluatePreSubPhysicsClipMatch matches merged [pre-physics + phrase] clips and protects genuine standalone physics', () => {
    // 1. Merged [physics 8.50..9.80 + phrase 9.80..12.10] for subtitle [10.00..12.00]
    const merged = evaluatePreSubPhysicsClipMatch({
      clipStartSec: 8.50,
      clipDurationSec: 3.60,
      subStartSec: 10.00,
      subEndSec: 12.00,
    });
    expect(merged.matches).toBe(true);
    expect(merged.shouldKeepInPlace).toBe(true);
    expect(merged.overlapWithSubSec).toBeGreaterThanOrEqual(2.0);

    // 2. Genuine standalone physics [8.50..9.50] before skipped subtitle [10.00..12.00]
    const purePhysics = evaluatePreSubPhysicsClipMatch({
      clipStartSec: 8.50,
      clipDurationSec: 1.00,
      subStartSec: 10.00,
      subEndSec: 12.00,
    });
    expect(purePhysics.matches).toBe(false);

    // 3. Standalone physics whose padding barely touches 10.10s of skipped subtitle [10.00..12.00]
    const grazingPhysics = evaluatePreSubPhysicsClipMatch({
      clipStartSec: 8.50,
      clipDurationSec: 1.60,
      subStartSec: 10.00,
      subEndSec: 12.00,
    });
    expect(grazingPhysics.matches).toBe(false);

    // 4. Genuine early dialogue WITHOUT attached physics [9.20..11.20] for [10.00..12.00] -> matches, allows alignment
    const earlyPhraseOnly = evaluatePreSubPhysicsClipMatch({
      clipStartSec: 9.20,
      clipDurationSec: 2.00,
      subStartSec: 10.00,
      subEndSec: 12.00,
    });
    expect(earlyPhraseOnly.matches).toBe(true);
    expect(earlyPhraseOnly.shouldKeepInPlace).toBe(false);

    // 5. Does not steal a clip primarily belonging to previous subtitle [7.00..9.00]
    const prevSubClip = evaluatePreSubPhysicsClipMatch({
      clipStartSec: 7.10,
      clipDurationSec: 3.10,
      subStartSec: 10.00,
      subEndSec: 12.00,
      prevSubEndSec: 9.00,
    });
    expect(prevSubClip.matches).toBe(false);
  });

  it('detectSpeechIntervals splits pre-subtitle physics from the subtitle phrase at a quiet valley', () => {
    // 14s buffer (1400 frames x 10ms):
    // 8.60..9.50 (860..950): physics sigh/grunt (0.12)
    // 9.50..9.90 (950..990): quiet inhale dip (0.0005)
    // 9.90..11.90 (990..1190): dialogue phrase (0.35)
    const frames = new Array(1400).fill(0.0005);
    for (let f = 860; f < 950; f++) frames[f] = 0.12;
    for (let f = 990; f < 1190; f++) frames[f] = 0.35;

    const audioBuf = makeAudioBufferFrom10msFrames(frames);
    const intervals = detectSpeechIntervals(audioBuf, {
      minSilenceDurationSec: 0.24,
      leadInPaddingSec: 0.18,
      leadOutPaddingSec: 0.26,
      minSpeechDurationSec: 0.14,
      mergeCloseGapsSec: 0.22,
      subLines: [{ startSec: 10.00, endSec: 12.00 }],
    });

    expect(intervals.length).toBe(2);
    expect(intervals[0].endSec).toBeLessThanOrEqual(9.92);
    expect(intervals[1].startSec).toBeGreaterThanOrEqual(9.50);
    expect(intervals[1].endSec).toBeGreaterThanOrEqual(11.8);
  });

  it('trySplitPreSubPhysicsClip splits an already-merged clip when a quiet dip exists near subtitle start', () => {
    const frames = new Array(1400).fill(0.0005);
    for (let f = 860; f < 950; f++) frames[f] = 0.12;
    for (let f = 990; f < 1190; f++) frames[f] = 0.35;
    const audioBuf = makeAudioBufferFrom10msFrames(frames);

    const split = trySplitPreSubPhysicsClip({
      audioBuffer: audioBuf,
      sourceStartSec: 8.42,
      sourceEndSec: 12.16,
      subStartSec: 10.00,
      subEndSec: 12.00,
    });

    expect(split).not.toBeNull();
    expect(split!.leftEndSec).toBeLessThanOrEqual(9.92);
    expect(split!.rightStartSec).toBeGreaterThanOrEqual(9.50);
  });

  it('bindTrackClipsToSubtitlesMonotonicallyService matches continuous merged [physics + phrase] clip instead of marking it isPhysics', () => {
    const frames = new Array(1400).fill(0.0005);
    for (let f = 850; f < 990; f++) frames[f] = 0.10;
    for (let f = 990; f < 1210; f++) frames[f] = 0.30;
    const audioBuf = makeAudioBufferFrom10msFrames(frames);

    const track: Track = {
      id: 'tr1',
      dubberName: 'Dubber1',
      participant: 'Dubber1',
      character: 'Hero',
      characterName: 'Hero',
      status: 'recorded',
    };
    const subs: SubtitleLine[] = [
      makeSub(1, 10.00, 12.00, 'Привет, мир!', 'Hero'),
    ];
    const clips: AudioClip[] = [
      {
        id: 'clip_1',
        trackId: 'tr1',
        dubberName: 'Dubber1',
        characterName: 'Hero',
        clipStartSec: 8.50,
        durationSec: 3.60,
        sourceStartSec: 8.50,
        sourceEndSec: 12.10,
        rawSourceStartSec: 8.50,
        rawSourceEndSec: 12.10,
        text: '⚡ Физика (Hero)',
        isPhysics: true, // Previously misclassified!
        volumePercent: 100,
        offsetSec: 0,
      },
    ];

    const bound = bindTrackClipsToSubtitlesMonotonicallyService(
      track,
      clips,
      subs,
      { tr1: audioBuf }
    );

    expect(bound).toHaveLength(1);
    expect(bound[0].isPhysics).toBe(false);
    expect(bound[0].matchedSubId).toBe('1');
    expect(bound[0].text).toBe('Привет, мир!');
    expect(bound[0].timingNotRequired).toBe(true);
    expect(bound[0].targetSubStartSec).toBe(8.5);
  });

  it('runStage1Pass1And2Engine avoids false missing defect on continuous merged [physics + phrase] clip and flags real missing', async () => {
    // Track 1: continuous merged [physics 8.50..9.90 + phrase 9.90..12.10] for sub_1 [10.00..12.00]
    // Track 2: standalone physics 13.50..14.40 before genuinely missing sub_2 [15.00..17.00]
    const framesContinuous = new Array(2000).fill(0.0005);
    for (let f = 850; f < 990; f++) framesContinuous[f] = 0.10;
    for (let f = 990; f < 1210; f++) framesContinuous[f] = 0.30;
    const bufContinuous = makeAudioBufferFrom10msFrames(framesContinuous);

    const framesPurePhysics = new Array(2000).fill(0.0005);
    for (let f = 1350; f < 1440; f++) framesPurePhysics[f] = 0.18;
    const bufPurePhysics = makeAudioBufferFrom10msFrames(framesPurePhysics);

    const track1: Track = { id: 'tr1', dubberName: 'Dubber1', participant: 'Dubber1', character: 'Hero1', characterName: 'Hero1', status: 'recorded' };
    const track2: Track = { id: 'tr2', dubberName: 'Dubber2', participant: 'Dubber2', character: 'Hero2', characterName: 'Hero2', status: 'recorded' };

    const sub1 = makeSub(1, 10.00, 12.00, 'Я здесь!', 'Hero1');
    const sub2 = makeSub(2, 15.00, 17.00, 'Где ты?', 'Hero2');

    const res = await runStage1Pass1And2Engine({
      tracks: [track1, track2],
      audioClips: {
        tr1: [{
          id: 'c1',
          trackId: 'tr1',
          dubberName: 'Dubber1',
          characterName: 'Hero1',
          clipStartSec: 8.50,
          durationSec: 3.60,
          sourceStartSec: 8.50,
          sourceEndSec: 12.10,
          rawSourceStartSec: 8.50,
          rawSourceEndSec: 12.10,
          text: 'Фраза 1',
          volumePercent: 100,
          offsetSec: 0,
        }],
        tr2: [{
          id: 'c2',
          trackId: 'tr2',
          dubberName: 'Dubber2',
          characterName: 'Hero2',
          clipStartSec: 13.50,
          durationSec: 0.90,
          sourceStartSec: 13.50,
          sourceEndSec: 14.40,
          rawSourceStartSec: 13.50,
          rawSourceEndSec: 14.40,
          text: 'Фраза 1',
          volumePercent: 100,
          offsetSec: 0,
        }],
      },
      trackSubLinesMap: { tr1: [sub1], tr2: [sub2] },
      isSilenceRemoved: true,
      timingSettings: {
        minSilenceDurationSec: 0.24,
        leadInPaddingSec: 0.18,
        leadOutPaddingSec: 0.26,
        minSpeechDurationSec: 0.14,
        mergeCloseGapsSec: 0.22,
        silenceThresholdDb: -45,
        autoAnalyzeNoiseFloor: true,
        minGapSec: 0.08,
        autoTimeFitEnabled: true,
      } as any,
      audioBuffersRef: { current: { tr1: bufContinuous, tr2: bufPurePhysics } },
      setIsSilenceRemoved: vi.fn(),
      updateProcess: vi.fn(),
      addLog: vi.fn(),
    });

    // Track 1: merged [physics + phrase] clip matched to sub_1, NOT isPhysics, ZERO missing issue!
    const t1Clips = res.updatedClips.tr1;
    expect(t1Clips).toHaveLength(1);
    expect(t1Clips[0].isPhysics).toBe(false);
    expect(t1Clips[0].matchedSubId).toBe('1');
    expect(res.newMissingMarkers.filter(m => m.trackId === 'tr1')).toHaveLength(0);
    expect(res.newIssues.filter(i => i.trackId === 'tr1' && i.type === 'missing')).toHaveLength(0);

    // Track 2: standalone physics stays isPhysics = true AND missing sub_2 IS properly reported!
    const t2Clips = res.updatedClips.tr2;
    expect(t2Clips).toHaveLength(1);
    expect(t2Clips[0].isPhysics).toBe(true);
    expect(res.newMissingMarkers.filter(m => m.trackId === 'tr2')).toHaveLength(1);
    expect(res.newIssues.filter(i => i.trackId === 'tr2' && i.type === 'missing')).toHaveLength(1);
  });
});
