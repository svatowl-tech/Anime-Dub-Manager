import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SafeLoudnessDsp = require('../electron/services/mixing/SafeLoudnessDsp.cjs');

function resolveTestFfmpeg(): string | null {
  try {
    const ffmpegStatic = require('ffmpeg-static');
    if (ffmpegStatic && typeof ffmpegStatic === 'string' && fs.existsSync(ffmpegStatic)) {
      execFileSync(ffmpegStatic, ['-version'], { stdio: 'ignore' });
      return ffmpegStatic;
    }
  } catch {
    // fallback to PATH
  }
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return 'ffmpeg';
  } catch {
    return null;
  }
}

function writeTestWav(filePath: string, samples: Float32Array, sampleRate: number): void {
  const byteLength = samples.length * 2;
  const buf = Buffer.alloc(44 + byteLength);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + byteLength, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(byteLength, 40);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

function readWavPcmMono(filePath: string): { samples: Float32Array; sampleRate: number } {
  const buf = fs.readFileSync(filePath);
  const sampleRate = buf.readUInt32LE(24);
  let offset = 12;
  let dataStart = -1;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    if (chunkId === 'data') {
      dataStart = offset + 8;
      dataSize = Math.min(chunkSize, buf.length - dataStart);
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }
  if (dataStart < 0) {
    throw new Error('WAV data chunk not found');
  }
  const sampleCount = Math.floor(dataSize / 2);
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = buf.readInt16LE(dataStart + i * 2) / 32768;
  }
  return { samples, sampleRate };
}

function measureWindow(samples: Float32Array, startIdx: number, endIdx: number): { rmsDb: number; peakDb: number } {
  const a = Math.max(0, startIdx);
  const b = Math.min(samples.length, endIdx);
  let sumSq = 0;
  let peak = 0;
  for (let i = a; i < b; i++) {
    const x = samples[i];
    sumSq += x * x;
    const ax = Math.abs(x);
    if (ax > peak) peak = ax;
  }
  const count = Math.max(1, b - a);
  const rms = Math.sqrt(sumSq / count);
  return {
    rmsDb: 20 * Math.log10(Math.max(rms, 1e-9)),
    peakDb: 20 * Math.log10(Math.max(peak, 1e-9)),
  };
}

describe('SafeLoudnessDsp unit checks', () => {
  it('converts dB to exact linear gain multipliers', () => {
    expect(SafeLoudnessDsp.dbToLinear(0)).toBeCloseTo(1.0, 4);
    expect(SafeLoudnessDsp.dbToLinear(4.5)).toBeCloseTo(1.6788, 3);
    expect(SafeLoudnessDsp.dbToLinear(7.5)).toBeCloseTo(2.3714, 3);
    expect(SafeLoudnessDsp.dbToLinear(11.0)).toBeCloseTo(3.5481, 3);
  });

  it('exposes ordered Gentle / Standard / Dense presets with safe caps', () => {
    const { gentle, standard, dense } = SafeLoudnessDsp.LOUDNESS_PRESETS;
    expect(gentle.label).toBe('Бережный');
    expect(standard.label).toBe('Стандарт');
    expect(dense.label).toBe('Плотный');

    expect(gentle.maxGainDb).toBeLessThan(standard.maxGainDb);
    expect(standard.maxGainDb).toBeLessThan(dense.maxGainDb);
    expect(dense.maxGainDb).toBeLessThanOrEqual(SafeLoudnessDsp.HARD_MAX_GAIN_DB);

    expect(gentle.pauseAttenDb).toBeLessThan(0);
    expect(standard.pauseAttenDb).toBeLessThan(gentle.pauseAttenDb);
    expect(dense.pauseAttenDb).toBeLessThan(standard.pauseAttenDb);
  });

  it('always disables alimiter auto-leveling', () => {
    const filter = SafeLoudnessDsp.buildSafeLimiterFilter({ limitDb: -1.0, attackMs: 3, releaseMs: 60 });
    expect(filter).toContain('alimiter=');
    expect(filter).toContain('level=disabled');
    expect(filter).toContain('limit=-1.00dB');

    const clamped = SafeLoudnessDsp.buildSafeLimiterFilter({ limitDb: 3.0 });
    expect(clamped).toContain('limit=-0.10dB');
    expect(clamped).toContain('level=disabled');
  });

  it('uses normalize=0 for parallel dry/wet mixes', () => {
    expect(SafeLoudnessDsp.buildSafeDryWetMixFilter({ coreFilter: 'anull', mixRatio: 1.0 })).toBe('anull');
    expect(SafeLoudnessDsp.buildSafeDryWetMixFilter({ coreFilter: 'anull', mixRatio: 0.0 })).toBe('anull');
    const wet = SafeLoudnessDsp.buildSafeDryWetMixFilter({ coreFilter: 'volume=2dB', mixRatio: 0.6 });
    expect(wet).toContain('amix=inputs=2:duration=first:dropout_transition=0:normalize=0');
  });

  it('builds safe dynaudnorm with linear m, non-zero t, odd g, n=1, c=0, b=0', () => {
    const f = SafeLoudnessDsp.buildSafeDynaudnormFilter({
      frameLenMs: 200,
      gaussSize: 16,
      maxGainDb: 7.5,
      thresholdDb: -40,
      compress: 9,
    });
    const mMatch = f.match(/m=([\d.]+)/);
    const tMatch = f.match(/t=([\d.]+)/);
    const gMatch = f.match(/g=(\d+)/);

    expect(mMatch).not.toBeNull();
    expect(parseFloat(mMatch![1])).toBeCloseTo(2.37, 1);
    expect(parseFloat(mMatch![1])).toBeLessThanOrEqual(5.02);

    expect(tMatch).not.toBeNull();
    expect(parseFloat(tMatch![1])).toBeGreaterThan(0);

    expect(gMatch).not.toBeNull();
    expect(parseInt(gMatch![1], 10) % 2).toBe(1);

    expect(f).toContain(':n=1:c=0:b=0');
  });

  it('builds zero-lookahead phrase leveler with RMS agate, monotonic compand, level=disabled, and normalize=0', () => {
    const built = SafeLoudnessDsp.buildSafePhraseLevelerFilter({
      stats: { noiseFloorDb: -48, speechRmsDb: -24 },
      maxBoostDb: 7.5,
      pauseAttenDb: -12,
      peakCeilingDb: -1.0,
      mixRatio: 0.8,
    });
    expect(built.meta.engine).toBe('compand');
    expect(built.coreFilter).toContain('agate=');
    expect(built.coreFilter).toContain('detection=rms');
    expect(built.coreFilter).toContain('compand=');
    expect(built.coreFilter).not.toContain('dynaudnorm=');
    expect(built.coreFilter).toContain('level=disabled');
    expect(built.filter).toContain('normalize=0');

    const ptsMatch = built.meta.compandPoints.split('|').map((p: string) => p.split('/').map(Number));
    for (let i = 1; i < ptsMatch.length; i++) {
      expect(ptsMatch[i][0]).toBeGreaterThan(ptsMatch[i - 1][0]);
      expect(ptsMatch[i][1]).toBeGreaterThanOrEqual(ptsMatch[i - 1][1]);
    }
  });

  it('enforces strict two-pass loudnorm with maxGainDb cap and silent-track skip', () => {
    const capped = SafeLoudnessDsp.buildSafeLoudnormFilter({
      targetLufs: -16.0,
      truePeak: -1.0,
      lra: 11.0,
      maxGainDb: 7.5,
      measured: {
        input_i: -30.0,
        input_tp: -12.0,
        input_lra: 8.0,
        input_thresh: -40.0,
        target_offset: 0.25,
      },
    });
    expect(capped.skipped).toBe(false);
    expect(capped.cappedTargetLufs).toBe(-22.5);
    expect(capped.appliedGainDb).toBe(7.5);
    expect(capped.filter).toContain('measured_I=-30.00');
    expect(capped.filter).toContain('linear=true');
    expect(capped.filter).toContain('level=disabled');

    const silent = SafeLoudnessDsp.buildSafeLoudnormFilter({
      targetLufs: -16.0,
      measured: { input_i: -68.0, input_tp: -52.0, input_lra: 2.0, input_thresh: -75.0 },
    });
    expect(silent.skipped).toBe(true);
    expect(silent.filter).not.toContain('loudnorm=');
    expect(silent.filter).toContain('level=disabled');

    const missing = SafeLoudnessDsp.buildSafeLoudnormFilter({ targetLufs: -16.0, measured: null });
    expect(missing.skipped).toBe(true);
    expect(missing.filter).not.toContain('loudnorm=');
    expect(missing.filter).toContain('level=disabled');
  });

  it('parses FFmpeg loudnorm JSON output from stderr', () => {
    const stderr = `
[Parsed_loudnorm_0 @ 0xabc]
{
  "input_i" : "-21.45",
  "input_tp" : "-4.12",
  "input_lra" : "7.80",
  "input_thresh" : "-31.60",
  "target_offset" : "0.18"
}`;
    const parsed = SafeLoudnessDsp.parseLoudnormJsonFromStderr(stderr);
    expect(parsed).toEqual({
      input_i: -21.45,
      input_tp: -4.12,
      input_lra: 7.8,
      input_thresh: -31.6,
      target_offset: 0.18,
    });
  });
});

describe('Source code audit for unsafe FFmpeg loudness flags', () => {
  const auditedFiles = [
    'electron/services/mixing/MixingVocalDspExecutors.cjs',
    'electron/services/mixing/MixingAlignmentExecutors.cjs',
    'electron/services/mixing/MixingMasterExecutors.cjs',
    'electron/services/ffmpegService.cjs',
  ];

  it('has zero level=true / level=enabled and zero alimiter= without level=disabled', () => {
    for (const relPath of auditedFiles) {
      const content = fs.readFileSync(path.resolve(relPath), 'utf8');
      expect(content, `${relPath} should not contain level=true`).not.toMatch(/level\s*=\s*(true|enabled|1)\b/i);

      const alimiterMatches = content.match(/alimiter=[^'"`,;)\n]*/g) || [];
      for (const m of alimiterMatches) {
        expect(m, `${relPath} has raw alimiter without level=disabled: ${m}`).toContain('level=disabled');
      }
    }
  });
});

describe('Real FFmpeg phrase-leveler integration checks', () => {
  const ffmpegBin = resolveTestFfmpeg();

  it('attenuates pre-phrase pauses & breaths, lifts quiet speech, and respects ceiling across all 3 presets', () => {
    if (!ffmpegBin) return;

    const sampleRate = 48000;
    const segSamples = sampleRate * 1; // 1s each, 6s total
    const samples = new Float32Array(segSamples * 6);
    let seed = 20261218;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return (seed / 0xffffffff) * 2 - 1;
    };

    for (let i = 0; i < samples.length; i++) {
      const seg = Math.floor(i / segSamples);
      if (seg === 0 || seg === 3) {
        // -48 dB room noise floor (before quiet & loud phrases)
        samples[i] = rand() * Math.pow(10, -48 / 20) * Math.SQRT2;
      } else if (seg === 1) {
        // -41 dB breath right before quiet phrase
        samples[i] = rand() * Math.pow(10, -41 / 20) * Math.SQRT2;
      } else if (seg === 2) {
        // -32 dB quiet speech phrase
        samples[i] = Math.sin((2 * Math.PI * 300 * i) / sampleRate) * Math.pow(10, -32 / 20) * Math.SQRT2;
      } else if (seg === 4) {
        // -12 dB loud speech phrase
        samples[i] = Math.sin((2 * Math.PI * 300 * i) / sampleRate) * Math.pow(10, -12 / 20) * Math.SQRT2;
      } else {
        // -3 dB RMS / 0 dBFS peak shout
        samples[i] = Math.sin((2 * Math.PI * 300 * i) / sampleRate) * Math.pow(10, -3 / 20) * Math.SQRT2;
      }
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-loudness-test-'));
    const inWav = path.join(tmpDir, 'in.wav');
    const outWav = path.join(tmpDir, 'out.wav');

    try {
      writeTestWav(inWav, samples, sampleRate);
      const inputNoise = measureWindow(samples, Math.floor(0.25 * sampleRate), Math.floor(0.9 * sampleRate));
      const inputBreath = measureWindow(samples, Math.floor(1.25 * sampleRate), Math.floor(1.9 * sampleRate));
      const inputQuiet = measureWindow(samples, Math.floor(2.25 * sampleRate), Math.floor(2.9 * sampleRate));
      const inputPause2 = measureWindow(samples, Math.floor(3.35 * sampleRate), Math.floor(3.9 * sampleRate));

      for (const presetId of ['gentle', 'standard', 'dense'] as const) {
        const preset = SafeLoudnessDsp.getLoudnessPreset(presetId);
        const built = SafeLoudnessDsp.buildSafePhraseLevelerFilter({
          stats: { noiseFloorDb: -48, speechRmsDb: -22 },
          targetLevelDb: preset.targetLevelDb,
          maxBoostDb: preset.maxGainDb,
          maxCutDb: preset.maxCutDb,
          frameLenMs: preset.frameLenMs,
          gaussSize: preset.gaussSize,
          compress: preset.compress,
          pauseAttenDb: preset.pauseAttenDb,
          peakCeilingDb: preset.truePeak,
          attackMs: preset.attackMs,
          releaseMs: preset.releaseMs,
          knee: preset.knee,
        });

        execFileSync(
          ffmpegBin,
          ['-hide_banner', '-loglevel', 'error', '-y', '-i', inWav, '-af', built.filter, '-c:a', 'pcm_s16le', outWav],
          { stdio: 'pipe' }
        );

        const { samples: outSamples } = readWavPcmMono(outWav);
        const outNoise = measureWindow(outSamples, Math.floor(0.25 * sampleRate), Math.floor(0.9 * sampleRate));
        const outBreath = measureWindow(outSamples, Math.floor(1.25 * sampleRate), Math.floor(1.9 * sampleRate));
        const outQuiet = measureWindow(outSamples, Math.floor(2.25 * sampleRate), Math.floor(2.9 * sampleRate));
        const outPause2 = measureWindow(outSamples, Math.floor(3.35 * sampleRate), Math.floor(3.9 * sampleRate));
        const outFull = measureWindow(outSamples, 0, outSamples.length);

        // Pre-phrase room noise and breath MUST be attenuated, never boosted!
        expect(outNoise.rmsDb, `${presetId} initial noise`).toBeLessThanOrEqual(inputNoise.rmsDb);
        expect(outBreath.rmsDb, `${presetId} pre-phrase breath`).toBeLessThanOrEqual(inputBreath.rmsDb);
        expect(outPause2.rmsDb, `${presetId} pause before loud phrase`).toBeLessThanOrEqual(inputPause2.rmsDb);

        // Quiet speech MUST be cleanly boosted, bounded by maxGainDb + small knee margin
        expect(outQuiet.rmsDb, `${presetId} quiet speech boosted`).toBeGreaterThan(inputQuiet.rmsDb + 2.0);
        expect(outQuiet.rmsDb - inputQuiet.rmsDb, `${presetId} boost capped`).toBeLessThanOrEqual(preset.maxGainDb + 1.0);

        // Output peak MUST respect ceiling (allow 0.25 dB for 16-bit rounding)
        expect(outFull.peakDb, `${presetId} true peak ceiling`).toBeLessThanOrEqual(preset.truePeak + 0.25);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
