import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  getDefectImportanceTier,
  MissingLineDetection,
} from '../src/lib/qa/detector/missingLinesTypes';
import { generateSoundEngineerQAReport } from '../src/lib/templates';
import { classifyDiscrepancy } from '../src/lib/qa/whisperTextChecker';

const require = createRequire(import.meta.url);
const { createPythonStdoutParser } = require('../electron/lib/pythonStdoutParser.cjs');
const {
  SAMPLE_RATE,
  BYTES_PER_SAMPLE,
  createWavHeader,
  readWavDataChunkInfo,
  buildConsolidatedSegmentTimeline,
  consolidateAudioTracksToMergedWav,
} = require('../electron/lib/qaAudioConsolidator.cjs');

const tempDirs: string[] = [];

function makeTempDir(prefix = 'adm-qa-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Python stdout line-buffered parser', () => {
  it('reassembles large fragmented RESULT JSON payloads across arbitrary pipe chunk splits and flushes tail without newline', () => {
    const progressEvents: Array<{ percent: number; message: string }> = [];
    const results: any[] = [];
    const parser = createPythonStdoutParser({
      operationName: 'QA Acting',
      onProgress: (p: any) => progressEvents.push(p),
      onResult: (r: any) => results.push(r),
    });

    const largeIssues = Array.from({ length: 211 }, (_, idx) => ({
      lineId: `track_1_${idx}`,
      type: idx % 2 === 0 ? 'diction_clarity' : 'speech_disfluency',
      severity: idx % 5 === 0 ? 'warning' : 'info',
      title: `Замечание #${idx + 1}`,
      description: `Подробное описание актёрского замечания для реплики №${idx + 1} с кириллицей «привет».`,
    }));

    const fullPayload = `PROGRESS:50:Этап 3 из 4\nRESULT:${JSON.stringify({ issues: largeIssues, analyzedLines: 350 })}`;
    const rawBytes = Buffer.from(fullPayload, 'utf8');

    // Slice into awkward byte chunks (37 bytes) including multi-byte UTF-8 boundaries and mid-JSON breaks
    for (let offset = 0; offset < rawBytes.length; offset += 37) {
      parser.pushChunk(rawBytes.subarray(offset, offset + 37));
    }

    // No trailing newline yet -> flush() must finalize the RESULT line
    const flushed = parser.flush();

    expect(progressEvents).toEqual([{ percent: 50, message: 'Этап 3 из 4' }]);
    expect(results).toHaveLength(1);
    expect(flushed.result).toBeTruthy();
    expect(flushed.result.issues).toHaveLength(211);
    expect(flushed.result.analyzedLines).toBe(350);
    expect(flushed.result.issues[210].title).toBe('Замечание #211');
  });
});

describe('Audio consolidator & reverse timestamp demuxing', () => {
  it('builds deterministic timeline offsets across multi-track lines', () => {
    const timeline = buildConsolidatedSegmentTimeline(
      [
        { id: 't1_0', trackId: 't1', lineIndex: 0, startSec: 1.0, endSec: 2.0 },
        { id: 't2_1', trackId: 't2', lineIndex: 1, startSec: 5.0, endSec: 6.5 },
      ],
      0.25
    );

    expect(timeline).toHaveLength(2);
    expect(timeline[0].mergedStartSec).toBeCloseTo(0, 5);
    expect(timeline[0].mergedEndSec).toBeCloseTo(1.0, 5);
    expect(timeline[1].mergedStartSec).toBeCloseTo(1.25, 5);
    expect(timeline[1].mergedEndSec).toBeCloseTo(2.75, 5);
  });

  it('decodes each unique track at most once and writes sliced PCM samples accurately', async () => {
    const workDir = makeTempDir();
    const srcTrackA = path.join(workDir, 'dubberA.mp3');
    const srcTrackB = path.join(workDir, 'dubberB.wav');
    fs.writeFileSync(srcTrackA, 'fake-mp3');
    fs.writeFileSync(srcTrackB, 'fake-wav');

    const ffmpegCalls: string[][] = [];
    const runFfmpeg = async (args: string[]) => {
      ffmpegCalls.push(args);
      const outPath = args[args.length - 1];
      const inputPath = args[args.indexOf('-i') + 1];
      const durationSec = 4;
      const totalSamples = durationSec * SAMPLE_RATE;
      const pcm = Buffer.alloc(totalSamples * BYTES_PER_SAMPLE);
      // Tag each track with a distinct sample amplitude per track so slice content can be verified
      const markerSample = inputPath.includes('dubberA') ? 1111 : 2222;
      for (let i = 0; i < totalSamples; i++) {
        pcm.writeInt16LE(markerSample, i * BYTES_PER_SAMPLE);
      }
      const header = createWavHeader(pcm.length, SAMPLE_RATE, 1, 16);
      fs.writeFileSync(outPath, Buffer.concat([header, pcm]));
    };

    const res = await consolidateAudioTracksToMergedWav({
      lines: [
        { id: 'a_0', trackId: 'tA', dubberId: 'tA', lineIndex: 0, text: 'Первая', startSec: 0.5, endSec: 1.5 },
        { id: 'a_2', trackId: 'tA', dubberId: 'tA', lineIndex: 2, text: 'Третья', startSec: 2.0, endSec: 2.5 },
        { id: 'b_1', trackId: 'tB', dubberId: 'tB', lineIndex: 1, text: 'Вторая', startSec: 1.0, endSec: 2.0 },
      ],
      trackPaths: { tA: srcTrackA, tB: srcTrackB },
      workDir,
      runFfmpeg,
      padSec: 0.25,
      concurrency: 2,
    });

    // Only 2 FFmpeg calls total for 3 lines across 2 unique source tracks
    expect(ffmpegCalls).toHaveLength(2);
    expect(res.decodedTrackCount).toBe(2);
    expect(res.consolidatedLines).toHaveLength(3);
    expect(fs.existsSync(res.mergedDubWavPath)).toBe(true);

    // Check intermediate decoded full-track WAVs were cleaned up
    const remainingFiles = fs.readdirSync(workDir);
    expect(remainingFiles.filter((f) => f.startsWith('decoded_track_'))).toHaveLength(0);

    // Verify exact WAV chunk & slice sample values back out of mergedDubWavPath
    const wavInfo = await readWavDataChunkInfo(res.mergedDubWavPath);
    const mergedBuf = fs.readFileSync(res.mergedDubWavPath);

    const checkSlice = (lineObj: any, expectedSample: number) => {
      const startByte = wavInfo.dataOffset + Math.round(lineObj.mergedDubStartSec * SAMPLE_RATE) * BYTES_PER_SAMPLE;
      expect(mergedBuf.readInt16LE(startByte)).toBe(expectedSample);
    };

    checkSlice(res.consolidatedLines[0], 1111); // a_0
    checkSlice(res.consolidatedLines[1], 1111); // a_2
    checkSlice(res.consolidatedLines[2], 2222); // b_1
  });
});

describe('QA importance tier grouping and Whisper classification', () => {
  it('classifies warning/critical/technical defects into high tier and soft hints into info tier without dropping items', () => {
    const baseGap = (overrides: Partial<MissingLineDetection>): MissingLineDetection => ({
      id: `id_${Math.random()}`,
      trackId: 't1',
      dubberName: 'Даббер',
      characterName: 'Персонаж',
      lineIndex: 0,
      startSec: 10,
      endSec: 12,
      startFormatted: '00:10.0',
      endFormatted: '00:12.0',
      durationSec: 2,
      text: 'Тестовая реплика',
      peakDb: -6,
      rmsDb: -18,
      dynamicRangeDb: 12,
      type: 'diction_clarity',
      typeLabel: 'Дикция',
      selected: true,
      comment: '',
      ...overrides,
    });

    const items: MissingLineDetection[] = [
      baseGap({ defectCategory: 'text_mismatch', type: 'text_mismatch', severity: 'warning' }),
      baseGap({ defectCategory: 'stress_error', type: 'stress_error', severity: 'warning' }),
      baseGap({ defectCategory: 'diction_clarity', type: 'diction_clarity', severity: 'info' }),
      baseGap({ defectCategory: 'emotion_mismatch', type: 'emotion_mismatch', severity: 'info' }),
      baseGap({ defectCategory: 'audio_artifact', type: 'clipping', artifactSeverity: 'high' }),
      baseGap({ defectCategory: 'audio_artifact', type: 'plosive', artifactSeverity: 'low' }),
    ];

    const tiers = items.map(getDefectImportanceTier);
    expect(tiers).toEqual(['high', 'high', 'info', 'info', 'high', 'info']);
  });

  it('detects word discrepancies in Whisper checker output cleanly', () => {
    const cmp = classifyDiscrepancy('Привет, Мугино, как дела?', 'Привет Богина как дела', 4, 88);
    expect(cmp.isDiscrepancy).toBe(true);
    expect(cmp.discrepancyType).toBe('changed_words');
  });
});

describe('generateSoundEngineerQAReport with Whisper & Acting QA sections', () => {
  it('includes dedicated sections for Whisper text mismatches and acting/diction/stress remarks while skipping dismissed items', () => {
    const detections: MissingLineDetection[] = [
      {
        id: 'tm1',
        defectCategory: 'text_mismatch',
        type: 'text_mismatch',
        typeLabel: 'ASR: Замена слов',
        severity: 'warning',
        trackId: 't1',
        dubberName: 'Иван',
        characterName: 'Хамадзура',
        lineIndex: 12,
        startSec: 45.2,
        endSec: 48.0,
        startFormatted: '00:45.2',
        endFormatted: '00:48.0',
        durationSec: 2.8,
        text: 'Мугино, остановись!',
        expectedText: 'Мугино, остановись!',
        recognizedText: 'Богина, остановись!',
        textSimilarityPercent: 50,
        peakDb: -4,
        rmsDb: -16,
        dynamicRangeDb: 12,
        selected: true,
        resolutionAction: 'legitimate_fix',
        comment: 'Заменено слово',
      },
      {
        id: 'act_stress',
        defectCategory: 'stress_error',
        type: 'stress_error',
        typeLabel: 'Ошибка ударения',
        severity: 'warning',
        trackId: 't2',
        dubberName: 'Мария',
        characterName: 'Такицубо',
        lineIndex: 20,
        startSec: 61.5,
        endSec: 63.0,
        startFormatted: '01:01.5',
        endFormatted: '01:03.0',
        durationSec: 1.5,
        text: 'Позвонит позже',
        stressWord: 'позвонит',
        stressExpectedMarked: 'позвонИт',
        stressActualMarked: 'позвОнит',
        peakDb: -5,
        rmsDb: -17,
        dynamicRangeDb: 12,
        selected: true,
        resolutionAction: 'request_dubber_fix',
        artifactTitle: 'Неверное ударение в слове «позвонит»',
        artifactDescription: 'Ударный слог смещён вправо.',
        comment: '[Ударение] [01:01.5] Неверное ударение: позвОнит вместо позвонИт',
      },
      {
        id: 'act_disfluency',
        defectCategory: 'speech_disfluency',
        type: 'speech_disfluency',
        typeLabel: 'Сбивка',
        severity: 'info',
        trackId: 't1',
        dubberName: 'Иван',
        characterName: 'Хамадзура',
        lineIndex: 25,
        startSec: 80.0,
        endSec: 82.0,
        startFormatted: '01:20.0',
        endFormatted: '01:22.0',
        durationSec: 2.0,
        text: 'Ну, ладно',
        peakDb: -8,
        rmsDb: -20,
        dynamicRangeDb: 12,
        selected: true,
        resolutionAction: 'request_dubber_fix',
        artifactTitle: 'Лишняя пауза / запинка (0.55с)',
        artifactDescription: 'Обнаружена пауза в середине реплики.',
        comment: '[Сбивка/Оговорка] [01:20.0] Запинка в середине реплики',
      },
      {
        id: 'act_dismissed',
        defectCategory: 'emotion_mismatch',
        type: 'emotion_mismatch',
        typeLabel: 'Эмоции',
        severity: 'info',
        trackId: 't1',
        dubberName: 'Иван',
        characterName: 'Хамадзура',
        lineIndex: 30,
        startSec: 95.0,
        endSec: 96.5,
        startFormatted: '01:35.0',
        endFormatted: '01:36.5',
        durationSec: 1.5,
        text: 'Принято',
        peakDb: -8,
        rmsDb: -20,
        dynamicRangeDb: 12,
        selected: true,
        resolutionAction: 'accept_as_acting',
        comment: 'Принято как актёрская подача',
      },
    ];

    const report = generateSoundEngineerQAReport(
      { id: 'ep8', number: 8, title: 'Некий ITEM', project: { title: 'Некий ITEM' } } as any,
      detections,
      []
    );

    expect(report).toContain('РАСХОЖДЕНИЯ ТЕКСТА (WHISPER ASR):');
    expect(report).toContain('Мугино, остановись!');
    expect(report).toContain('Богина, остановись!');
    expect(report).toContain('АКТЁРСКИЕ, ДИКЦИОННЫЕ И ОРФОЭПИЧЕСКИЕ ЗАМЕЧАНИЯ:');
    expect(report).toContain('[Важно] Мария (Такицубо) — Ошибка ударения');
    expect(report).toContain('ожидалось «позвонИт», услышано «позвОнит»');
    expect(report).toContain('[Инфо] Иван (Хамадзура) — Сбивка / пауза / призвук');
    // Dismissed acting item must not leak into report
    expect(report).not.toContain('Принято как актёрская подача');
  });
});
