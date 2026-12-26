const { execFile } = require('child_process');
const fs = require('fs');
const log = require('electron-log');
const { trackProcess } = require('../../lib/ProcessTracker.cjs');

/**
 * Unified non-neural loudness presets (Gentle / Standard / Dense).
 * Every maxGainDb value is strictly in dB and converted to linear magnitude
 * before being passed to FFmpeg dynaudnorm (`m`).
 */
const LOUDNESS_PRESETS = Object.freeze({
  gentle: Object.freeze({
    id: 'gentle',
    label: 'Бережный',
    targetLufs: -18.0,
    targetLevelDb: -19.0,
    truePeak: -1.5,
    lra: 13.0,
    maxGainDb: 4.5,
    maxCutDb: -12.0,
    pauseAttenDb: -8.0,
    frameLenMs: 250,
    gaussSize: 31,
    compress: 6.0,
    gateMarginDb: 8.0,
    fallbackGateDb: -46.0,
    attackMs: 18,
    releaseMs: 260,
    knee: 4.0,
  }),
  standard: Object.freeze({
    id: 'standard',
    label: 'Стандарт',
    targetLufs: -16.0,
    targetLevelDb: -17.5,
    truePeak: -1.0,
    lra: 11.0,
    maxGainDb: 7.5,
    maxCutDb: -15.0,
    pauseAttenDb: -12.0,
    frameLenMs: 200,
    gaussSize: 25,
    compress: 9.0,
    gateMarginDb: 7.0,
    fallbackGateDb: -43.0,
    attackMs: 15,
    releaseMs: 240,
    knee: 3.5,
  }),
  dense: Object.freeze({
    id: 'dense',
    label: 'Плотный',
    targetLufs: -14.5,
    targetLevelDb: -16.0,
    truePeak: -1.0,
    lra: 9.0,
    maxGainDb: 11.0,
    maxCutDb: -18.0,
    pauseAttenDb: -16.0,
    frameLenMs: 160,
    gaussSize: 21,
    compress: 12.0,
    gateMarginDb: 6.0,
    fallbackGateDb: -40.0,
    attackMs: 12,
    releaseMs: 220,
    knee: 3.0,
  }),
});

const HARD_MAX_GAIN_DB = 14.0;
const HARD_MIN_GATE_DB = -62.0;
const HARD_MAX_GATE_DB = -24.0;
const SILENT_TRACK_LUFS = -60.0;

function clamp(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function dbToLinear(db) {
  const n = Number(db);
  if (!Number.isFinite(n)) return 1.0;
  return Math.pow(10, n / 20.0);
}

function clampMaxGainDb(maxGainDb, hardCap = HARD_MAX_GAIN_DB) {
  return clamp(maxGainDb, 0.5, hardCap, LOUDNESS_PRESETS.standard.maxGainDb);
}

function makeOddInRange(val, min, max, fallback) {
  let n = Math.round(clamp(val, min, max, fallback));
  if (n % 2 === 0) n = n + 1 <= max ? n + 1 : n - 1;
  return Math.max(min, Math.min(max, n));
}

function getLoudnessPreset(presetId) {
  if (presetId && LOUDNESS_PRESETS[presetId]) {
    return LOUDNESS_PRESETS[presetId];
  }
  return LOUDNESS_PRESETS.standard;
}

/**
 * Computes a safe noise-floor-aware gate threshold in dBFS.
 * Keeps speech intact while softly attenuating pre-phrase pauses and breath.
 */
function computeSafeGateThresholdDb(stats = {}, options = {}) {
  const explicit = Number(options.explicitThresholdDb);
  const marginDb = clamp(options.marginDb, 3.0, 15.0, LOUDNESS_PRESETS.standard.gateMarginDb);
  const fallbackDb = clamp(options.fallbackDb, HARD_MIN_GATE_DB, HARD_MAX_GATE_DB, LOUDNESS_PRESETS.standard.fallbackGateDb);

  let derived = fallbackDb;
  if (Number.isFinite(stats?.noiseFloorDb) && stats.noiseFloorDb > -85 && stats.noiseFloorDb < -20) {
    derived = stats.noiseFloorDb + marginDb;
  } else if (Number.isFinite(stats?.speechRmsDb) && stats.speechRmsDb > -55 && stats.speechRmsDb < -5) {
    // Typical speech-to-pause separation when explicit noiseFloorDb is absent
    derived = Math.min(fallbackDb, stats.speechRmsDb - 22.0);
  }

  if (Number.isFinite(explicit) && explicit >= -70 && explicit <= -20) {
    // Respect explicit user threshold, but prevent dropping way below measured noise floor
    if (Number.isFinite(stats?.noiseFloorDb) && stats.noiseFloorDb > -85 && stats.noiseFloorDb < -20) {
      derived = Math.max(explicit, stats.noiseFloorDb + 3.0);
    } else {
      derived = explicit;
    }
  }

  return Number(clamp(derived, HARD_MIN_GATE_DB, HARD_MAX_GATE_DB, fallbackDb).toFixed(1));
}

/**
 * Computes safe peak-limiter filter string.
 * ALWAYS appends `level=disabled` so FFmpeg never auto-normalizes audio back up to 0 dBFS.
 */
function buildSafeLimiterFilter({ limitDb = -1.0, attackMs = 3, releaseMs = 60 } = {}) {
  const safeLimitDb = clamp(limitDb, -24.0, -0.1, -1.0);
  const safeAttack = clamp(attackMs, 0.5, 50, 3);
  const safeRelease = clamp(releaseMs, 10, 500, 60);
  return `alimiter=limit=${safeLimitDb.toFixed(2)}dB:attack=${safeAttack}:release=${safeRelease}:level=disabled`;
}

/**
 * Wraps a core filter in a parallel dry/wet mix WITHOUT `amix` volume halving.
 */
function buildSafeDryWetMixFilter({ coreFilter, mixRatio = 1.0 }) {
  const ratio = clamp(mixRatio, 0.0, 1.0, 1.0);
  if (ratio >= 0.999) return coreFilter;
  if (ratio <= 0.001) return 'anull';
  const dry = (1.0 - ratio).toFixed(3);
  const wet = ratio.toFixed(3);
  return `asplit[orig][tofilt];[tofilt]${coreFilter}[filt];[orig]volume=${dry}[dry];[filt]volume=${wet}[wet];[dry][wet]amix=inputs=2:duration=first:dropout_transition=0:normalize=0`;
}

/**
 * Soft RMS downward expander / pause attenuator.
 * Gently pulls down silence/breath before phrases without chopping consonants.
 */
function buildSafeSoftPauseGateFilter({
  thresholdDb = -43.0,
  rangeDb = -12.0,
  attackMs = 15,
  releaseMs = 240,
  knee = 3.5,
  detection = 'rms',
} = {}) {
  const safeThresh = clamp(thresholdDb, HARD_MIN_GATE_DB, HARD_MAX_GATE_DB, -43.0);
  // Keep range negative and gentle (never hard mute unless caller explicitly requests extreme gate)
  const rawRange = Number(rangeDb);
  const safeRange = Number.isFinite(rawRange)
    ? clamp(rawRange > 0 ? -rawRange : rawRange, -36.0, -3.0, -12.0)
    : -12.0;
  const safeAttack = Math.round(clamp(attackMs, 4, 80, 15));
  const safeRelease = Math.round(clamp(releaseMs, 60, 800, 240));
  const safeKnee = clamp(knee, 1.0, 8.0, 3.5);
  const det = detection === 'peak' ? 'peak' : 'rms';
  return `agate=threshold=${safeThresh.toFixed(1)}dB:range=${safeRange.toFixed(1)}dB:attack=${safeAttack}:release=${safeRelease}:knee=${safeKnee.toFixed(1)}:detection=${det}`;
}

/**
 * Safe FFmpeg `dynaudnorm` filter:
 * - Converts `maxGainDb` (dB) -> `m` (linear gain multiplier).
 * - Enforces non-zero noise threshold `t` (linear magnitude) so silence/pre-phrase noise is guarded.
 * - Uses coupled channels (`n=1`), leaves DC correction off (`c=0`), and disables alt boundary fade (`b=0`)
 *   so the final phrase is not faded out.
 */
function buildSafeDynaudnormFilter({
  frameLenMs = 200,
  gaussSize = 15,
  peakTarget = 0.89,
  maxGainDb = 7.5,
  thresholdDb = -40.0,
  compress = 9.0,
  altBoundary = false,
} = {}) {
  const safeFrameLen = Math.round(clamp(frameLenMs, 80, 1000, 200));
  const safeGauss = makeOddInRange(gaussSize, 7, 101, 15);
  const safePeak = clamp(peakTarget, 0.5, 0.96, 0.89);
  const safeMaxGainDb = clampMaxGainDb(maxGainDb);
  const maxGainLinear = clamp(dbToLinear(safeMaxGainDb), 1.05, 5.02, 2.37);

  // Convert dBFS threshold to linear magnitude in [0.002, 0.25] — NEVER 0!
  const safeThreshDb = clamp(thresholdDb, -54.0, -18.0, -40.0);
  const threshLinear = clamp(dbToLinear(safeThreshDb), 0.002, 0.25, 0.01);

  let safeCompress = clamp(compress, 0.0, 30.0, 9.0);
  if (safeCompress > 0 && safeCompress < 3.0) safeCompress = 3.0;

  return `dynaudnorm=f=${safeFrameLen}:g=${safeGauss}:p=${safePeak.toFixed(2)}:m=${maxGainLinear.toFixed(2)}:t=${threshLinear.toFixed(4)}:s=${safeCompress.toFixed(1)}:n=1:c=0:b=${altBoundary ? 1 : 0}`;
}

/**
 * Zero-lookahead speech-only compand transfer curve.
 * - Strictly 1:1 (0 dB boost) below `anchorDb` so pauses & breaths are NEVER lifted.
 * - Smoothly lifts quiet speech (-30..-20 dB) by at most `maxBoostDb`.
 * - Gently controls loud speech up to `peakCeilingDb` without crushing or end-fading.
 * - Guaranteed monotonically non-decreasing input/output points for FFmpeg `compand`.
 */
function buildSafeSpeechCompandFilter({
  gateThresholdDb = -40.0,
  targetLevelDb = -17.5,
  maxBoostDb = 7.5,
  maxCutDb = -15.0,
  peakCeilingDb = -1.0,
  attackMs = 18,
  releaseMs = 160,
  softKnee = 4.0,
} = {}) {
  const safeMaxBoost = clampMaxGainDb(maxBoostDb);
  const safeMaxCut = -Math.abs(clamp(maxCutDb, -30.0, 0.0, -15.0));
  const safeCeiling = clamp(peakCeilingDb, -18.0, -0.1, -1.0);
  const safeGate = clamp(gateThresholdDb, -56.0, -28.0, -40.0);
  const safeTarget = clamp(targetLevelDb, -28.0, -10.0, -17.5);
  const safeAttackSec = clamp(attackMs / 1000, 0.008, 0.08, 0.018);
  const safeReleaseSec = clamp(releaseMs / 1000, 0.08, 0.45, 0.16);
  const safeKnee = clamp(softKnee, 1.0, 8.0, 4.0);

  // Build ordered input breakpoints relative to the pause gate threshold.
  const holdDb = clamp(safeGate + 4.0, -52.0, -26.0, -36.0);
  const quietIn = clamp(holdDb + 6.0, -42.0, -22.0, -30.0);
  const midIn = clamp(quietIn + 10.0, -30.0, -14.0, -20.0);
  const loudIn = clamp(Math.max(midIn + 6.0, safeCeiling - 10.0), -18.0, -6.0, -11.0);

  // Desired boost for quiet speech = limited by maxBoostDb; fades smoothly on loud speech.
  const quietOut = clamp(quietIn + safeMaxBoost, quietIn, Math.min(safeCeiling - 2.0, safeTarget + 3.0), quietIn + safeMaxBoost);
  const midBoost = Math.max(0.0, Math.min(safeMaxBoost * 0.72, safeTarget - midIn + 4.0));
  const midOut = clamp(midIn + midBoost, quietOut + 0.5, safeCeiling - 1.5, midIn);
  const loudDelta = clamp(safeCeiling - 10.0 - loudIn, safeMaxCut, Math.min(1.0, safeMaxBoost * 0.2), 0.0);
  const loudOut = clamp(loudIn + loudDelta, midOut + 0.5, safeCeiling, loudIn);

  const fmt = (n) => Number(n.toFixed(1));
  const rawPoints = [
    [-90.0, -90.0],
    [safeGate, safeGate],
    [holdDb, holdDb],
    [quietIn, quietOut],
    [midIn, midOut],
    [loudIn, loudOut],
    [safeCeiling, safeCeiling],
    [0.0, safeCeiling],
  ];

  // Guarantee strictly increasing X and non-decreasing Y for FFmpeg compand.
  const ordered = [];
  for (const [xRaw, yRaw] of rawPoints) {
    const x = fmt(xRaw);
    const y = fmt(yRaw);
    if (ordered.length === 0) {
      ordered.push([x, y]);
      continue;
    }
    const prev = ordered[ordered.length - 1];
    if (x <= prev[0]) continue;
    ordered.push([x, Math.max(prev[1], y)]);
  }

  const pointsStr = ordered.map(([x, y]) => `${x}/${y}`).join('|');
  const filter = `compand=attacks=${safeAttackSec.toFixed(3)}:decays=${safeReleaseSec.toFixed(3)}:soft-knee=${safeKnee.toFixed(1)}:points=${pointsStr}`;

  return {
    filter,
    meta: {
      holdDb: fmt(holdDb),
      quietIn: fmt(quietIn),
      quietOut: fmt(quietOut),
      appliedQuietBoostDb: fmt(quietOut - quietIn),
      points: pointsStr,
    },
  };
}

/**
 * Full safe phrase-level speech normalizer chain:
 * 1) Soft RMS pause gate (attenuates pauses & breath before phrases)
 * 2) Zero-lookahead speech-only compand curve (NO Gaussian lookahead noise smear before phrases,
 *    NO static pre-gain boosting noise floors, NO FFmpeg 4.4 dynaudnorm t>0 pumping holes)
 * 3) True-peak limiter with `level=disabled`
 */
function buildSafePhraseLevelerFilter({
  stats = {},
  targetLevelDb = -17.5,
  maxBoostDb = 7.5,
  maxCutDb = -15.0,
  frameLenMs = 200,
  gaussSize = 15,
  compress = 9.0,
  silenceGateDb,
  pauseAttenDb = -12.0,
  peakCeilingDb = -1.0,
  attackMs = 15,
  releaseMs = 200,
  knee = 3.5,
  mixRatio = 1.0,
  allowPreGain = false,
  dynaudnormThresholdDb,
  engine = 'compand',
} = {}) {
  const safeMaxBoostDb = clampMaxGainDb(maxBoostDb);
  const safeMaxCutDb = -Math.abs(clamp(maxCutDb, -30.0, 0.0, -15.0));
  const safeCeilingDb = clamp(peakCeilingDb, -18.0, -0.1, -1.0);
  const peakTarget = clamp(dbToLinear(safeCeilingDb) * 0.96, 0.5, 0.95, 0.86);

  const gateThresholdDb = computeSafeGateThresholdDb(stats, {
    explicitThresholdDb: silenceGateDb,
    fallbackDb: -40.0,
  });

  const gateFilter = buildSafeSoftPauseGateFilter({
    thresholdDb: gateThresholdDb,
    rangeDb: pauseAttenDb,
    attackMs,
    releaseMs,
    knee,
    detection: 'rms',
  });

  const limiterFilter = buildSafeLimiterFilter({
    limitDb: safeCeilingDb,
    attackMs: 3,
    releaseMs: 60,
  });

  if (engine === 'dynaudnorm') {
    let preGainDb = 0.0;
    const currentRms = Number.isFinite(stats?.speechRmsDb) ? stats.speechRmsDb : null;
    if (allowPreGain && currentRms !== null && currentRms > SILENT_TRACK_LUFS) {
      const rawDelta = targetLevelDb - currentRms;
      const preBoostCap = Math.min(safeMaxBoostDb, 6.0);
      preGainDb = clamp(rawDelta, safeMaxCutDb, preBoostCap, 0.0);
    }
    const remainingBoostDb = Math.max(0.5, preGainDb > 0 ? Math.max(1.5, safeMaxBoostDb - preGainDb * 0.5) : safeMaxBoostDb);
    const effectiveDynThreshDb = Number.isFinite(dynaudnormThresholdDb)
      ? dynaudnormThresholdDb
      : clamp(gateThresholdDb + preGainDb + 2.0, -52.0, -22.0, -39.0);

    const dynFilter = buildSafeDynaudnormFilter({
      frameLenMs,
      gaussSize,
      peakTarget,
      maxGainDb: remainingBoostDb,
      thresholdDb: effectiveDynThreshDb,
      compress,
      altBoundary: false,
    });

    const parts = [gateFilter];
    if (Math.abs(preGainDb) >= 0.2) parts.push(`volume=${preGainDb.toFixed(1)}dB`);
    parts.push(dynFilter, limiterFilter);
    const coreFilter = parts.join(',');
    return {
      filter: buildSafeDryWetMixFilter({ coreFilter, mixRatio }),
      coreFilter,
      meta: {
        engine: 'dynaudnorm',
        gateThresholdDb,
        pauseAttenDb: Number(pauseAttenDb),
        preGainDb: Number(preGainDb.toFixed(1)),
        dynMaxGainDb: Number(remainingBoostDb.toFixed(1)),
        dynMaxGainLinear: Number(dbToLinear(remainingBoostDb).toFixed(2)),
        dynThresholdDb: Number(effectiveDynThreshDb.toFixed(1)),
        dynThresholdLinear: Number(dbToLinear(effectiveDynThreshDb).toFixed(4)),
        peakCeilingDb: safeCeilingDb,
      },
    };
  }

  // Default: zero-lookahead speech-only compand curve (immune to pre-phrase Gaussian noise bursts).
  // Map frameLenMs -> envelope attack/release scale, gaussSize -> soft-knee width, compress -> quiet-speech lift strength.
  const safeFrameLen = clamp(frameLenMs, 50, 1000, 200);
  const frameScale = clamp(safeFrameLen / 200.0, 0.55, 1.55, 1.0);
  const safeGauss = clamp(gaussSize, 3, 61, 25);
  const gaussKneeDelta = ((safeGauss - 25.0) / 36.0) * 1.4; // smoother knee for wider gaussSize
  const safeCompress = clamp(compress, 0.5, 30.0, 9.0);
  const compressLiftFactor = clamp(0.65 + (safeCompress / 20.0) * 0.55, 0.65, 1.25, 1.0);
  const effectiveMaxBoost = clamp(safeMaxBoostDb * compressLiftFactor, 0.5, safeMaxBoostDb, safeMaxBoostDb);
  const compand = buildSafeSpeechCompandFilter({
    gateThresholdDb,
    targetLevelDb,
    maxBoostDb: effectiveMaxBoost,
    maxCutDb: safeMaxCutDb,
    peakCeilingDb: safeCeilingDb,
    attackMs: Math.max(10, Math.min(35, Math.round(attackMs * frameScale))),
    releaseMs: Math.max(100, Math.min(260, Math.round(releaseMs * 0.72 * frameScale))),
    softKnee: Math.max(2.0, Math.min(6.0, knee + gaussKneeDelta)),
  });

  const coreFilter = [gateFilter, compand.filter, limiterFilter].join(',');
  return {
    filter: buildSafeDryWetMixFilter({ coreFilter, mixRatio }),
    coreFilter,
    meta: {
      engine: 'compand',
      gateThresholdDb,
      pauseAttenDb: Number(pauseAttenDb),
      preGainDb: 0.0,
      dynMaxGainDb: Number(effectiveMaxBoost.toFixed(1)),
      dynMaxGainLinear: Number(dbToLinear(effectiveMaxBoost).toFixed(2)),
      dynThresholdDb: compand.meta.holdDb,
      dynThresholdLinear: Number(dbToLinear(compand.meta.holdDb).toFixed(4)),
      peakCeilingDb: safeCeilingDb,
      compandPoints: compand.meta.points,
    },
  };
}

/**
 * Builds a strict two-pass linear EBU R128 loudnorm filter with maxGainDb protection
 * and `alimiter level=disabled`. Never falls back to pumping single-pass dynamic mode.
 */
function buildSafeLoudnormFilter({
  targetLufs = -16.0,
  truePeak = -1.0,
  lra = 11.0,
  measured = null,
  maxGainDb = 7.5,
  dualMono = false,
} = {}) {
  const safeMaxGainDb = clampMaxGainDb(maxGainDb);
  const safeTruePeak = clamp(truePeak, -12.0, -0.1, -1.0);
  const safeLra = clamp(lra, 1.0, 20.0, 11.0);
  const limiter = buildSafeLimiterFilter({ limitDb: safeTruePeak, attackMs: 3, releaseMs: 60 });

  const measuredI = Number(measured?.input_i ?? measured?.integratedLufsDb);
  const measuredTp = Number(measured?.input_tp ?? measured?.truePeakDb);
  const measuredLra = Number(measured?.input_lra ?? measured?.loudnessRangeDb);
  const measuredThresh = Number(measured?.input_thresh ?? measured?.lufsThresholdDb);
  const offset = Number(measured?.target_offset);

  const hasValidMeasure =
    Number.isFinite(measuredI) &&
    Number.isFinite(measuredTp) &&
    Number.isFinite(measuredLra) &&
    Number.isFinite(measuredThresh);

  if (!hasValidMeasure || measuredI <= SILENT_TRACK_LUFS) {
    // Do NOT engage single-pass dynamic loudnorm or amplify silence/noise!
    return {
      filter: limiter,
      skipped: true,
      cappedTargetLufs: null,
      appliedGainDb: 0.0,
      reason: !hasValidMeasure ? 'missing_measurement' : 'silent_track',
    };
  }

  const cappedTargetLufs = Number(Math.min(Number(targetLufs), measuredI + safeMaxGainDb).toFixed(1));
  const appliedGainDb = Number((cappedTargetLufs - measuredI).toFixed(1));
  const offsetPart = Number.isFinite(offset) ? `:offset=${offset.toFixed(2)}` : '';
  const dualPart = dualMono ? ':dual_mono=true' : '';

  const loudnorm = `loudnorm=I=${cappedTargetLufs.toFixed(1)}:TP=${safeTruePeak.toFixed(1)}:LRA=${safeLra.toFixed(1)}:measured_I=${measuredI.toFixed(2)}:measured_TP=${measuredTp.toFixed(2)}:measured_LRA=${measuredLra.toFixed(2)}:measured_thresh=${measuredThresh.toFixed(2)}${offsetPart}:linear=true${dualPart}`;

  return {
    filter: `${loudnorm},${limiter}`,
    skipped: false,
    cappedTargetLufs,
    appliedGainDb,
    reason: appliedGainDb < Number(targetLufs) - measuredI ? 'capped_by_max_gain' : 'linear_two_pass',
  };
}

/**
 * Extracts FFmpeg `loudnorm=print_format=json` measurement block from stderr.
 */
function parseLoudnormJsonFromStderr(stderr) {
  const text = String(stderr || '');
  const matches = text.match(/\{[\s\S]*?"input_i"[\s\S]*?\}/g);
  if (!matches || matches.length === 0) return null;
  try {
    const raw = JSON.parse(matches[matches.length - 1]);
    const input_i = parseFloat(raw.input_i);
    const input_tp = parseFloat(raw.input_tp);
    const input_lra = parseFloat(raw.input_lra);
    const input_thresh = parseFloat(raw.input_thresh);
    const target_offset = parseFloat(raw.target_offset);
    if (!Number.isFinite(input_i) || !Number.isFinite(input_tp)) return null;
    return {
      input_i,
      input_tp,
      input_lra: Number.isFinite(input_lra) ? input_lra : 11.0,
      input_thresh: Number.isFinite(input_thresh) ? input_thresh : input_i - 10.0,
      target_offset: Number.isFinite(target_offset) ? target_offset : 0.0,
    };
  } catch {
    return null;
  }
}

function resolveFfmpegBin() {
  try {
    const ffmpegService = require('../ffmpegService.cjs');
    const p = ffmpegService.getFfmpegPath && ffmpegService.getFfmpegPath();
    if (p && typeof p === 'string' && fs.existsSync(p)) return p;
  } catch (_) {}
  return 'ffmpeg';
}

/**
 * Runs a fast FFmpeg first-pass loudness measurement (`loudnorm=print_format=json`).
 */
function measureLoudnessTwoPass(inputPath, { targetLufs = -16.0, truePeak = -1.0, lra = 11.0, dualMono = false, ffmpegBin } = {}) {
  return new Promise((resolve) => {
    const bin = ffmpegBin || resolveFfmpegBin();
    const safeTarget = clamp(targetLufs, -40.0, -5.0, -16.0);
    const safeTp = clamp(truePeak, -12.0, -0.1, -1.0);
    const safeLra = clamp(lra, 1.0, 20.0, 11.0);
    const filter = `loudnorm=I=${safeTarget.toFixed(1)}:TP=${safeTp.toFixed(1)}:LRA=${safeLra.toFixed(1)}${dualMono ? ':dual_mono=true' : ''}:print_format=json`;
    const args = ['-hide_banner', '-nostats', '-i', inputPath, '-af', filter, '-f', 'null', '-'];

    const child = execFile(
      bin,
      args,
      { maxBuffer: 1024 * 1024 * 10, timeout: 120000, windowsHide: true },
      (err, _stdout, stderr) => {
        const parsed = parseLoudnormJsonFromStderr(stderr);
        if (parsed) {
          return resolve({ ok: true, measured: parsed, error: null });
        }
        const message = err?.message || 'Не удалось получить JSON-замер loudnorm';
        log.warn(`[SafeLoudnessDsp] Two-pass measure failed for ${inputPath}: ${message}`);
        resolve({ ok: false, measured: null, error: message });
      }
    );
    trackProcess(child);
  });
}

module.exports = {
  LOUDNESS_PRESETS,
  HARD_MAX_GAIN_DB,
  SILENT_TRACK_LUFS,
  clamp,
  dbToLinear,
  clampMaxGainDb,
  makeOddInRange,
  getLoudnessPreset,
  computeSafeGateThresholdDb,
  buildSafeLimiterFilter,
  buildSafeDryWetMixFilter,
  buildSafeSoftPauseGateFilter,
  buildSafeDynaudnormFilter,
  buildSafeSpeechCompandFilter,
  buildSafePhraseLevelerFilter,
  buildSafeLoudnormFilter,
  parseLoudnormJsonFromStderr,
  measureLoudnessTwoPass,
};
