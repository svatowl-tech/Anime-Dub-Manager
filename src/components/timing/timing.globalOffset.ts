import { SubtitleLine } from '../../types';
import { TIMING_RULES } from './timing.rules';
import { AudioClip, TrackOffsetMetadata } from './timing.types';

export interface GlobalOffsetDetectionResult extends TrackOffsetMetadata {
  shouldApply: boolean;
  offsetSec: number;
  reason: string;
}

interface EnvelopeFrameData {
  rms: Float32Array;
  frameSec: number;
}

function buildEnergyEnvelope(audioBuffer: AudioBuffer, frameSec = 0.05): EnvelopeFrameData | null {
  if (!audioBuffer || typeof audioBuffer.getChannelData !== 'function') return null;
  const sampleRate = audioBuffer.sampleRate;
  const channel = audioBuffer.getChannelData(0);
  if (!channel || channel.length === 0 || sampleRate <= 0) return null;

  const winSamples = Math.max(64, Math.floor(sampleRate * frameSec));
  const numFrames = Math.floor(channel.length / winSamples);
  if (numFrames < 10) return null;

  const rms = new Float32Array(numFrames);
  let maxVal = 0;
  for (let f = 0; f < numFrames; f++) {
    const base = f * winSamples;
    let sumSq = 0;
    for (let i = 0; i < winSamples; i++) {
      const s = channel[base + i];
      sumSq += s * s;
    }
    const val = Math.sqrt(sumSq / winSamples);
    rms[f] = val;
    if (val > maxVal) maxVal = val;
  }

  if (maxVal < 1e-4) return null;

  // Compute robust noise floor (20th percentile) and subtract baseline so silence doesn't correlate
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.2)] || 0;
  const denom = Math.max(1e-4, maxVal - floor);
  for (let f = 0; f < numFrames; f++) {
    const norm = Math.max(0, (rms[f] - floor) / denom);
    // Log-like compression prevents a single scream from dominating correlation
    rms[f] = Math.sqrt(norm);
  }

  return { rms, frameSec: winSamples / sampleRate };
}

/**
 * Вычисляет глобальный сдвиг дорожки даббера относительно эталонного вокала по кросс-корреляции огибающей энергии.
 * Положительный offsetSec означает, что дорожку даббера нужно сдвинуть ВПРАВО (+offsetSec) для совпадения с оригиналом.
 */
export function computeEnergyXCorrOffset(
  dubberBuffer: AudioBuffer | undefined,
  vocalsBuffer: AudioBuffer | undefined,
  maxSearchSec: number = TIMING_RULES.GLOBAL_OFFSET_MAX_SEARCH_SEC,
  frameSec = 0.05
): { offsetSec: number; confidence: number; peakCorr: number; found: boolean } {
  if (!dubberBuffer || !vocalsBuffer) {
    return { offsetSec: 0, confidence: 0, peakCorr: 0, found: false };
  }

  const dubEnv = buildEnergyEnvelope(dubberBuffer, frameSec);
  const vocEnv = buildEnergyEnvelope(vocalsBuffer, frameSec);
  if (!dubEnv || !vocEnv) {
    return { offsetSec: 0, confidence: 0, peakCorr: 0, found: false };
  }

  const nDub = dubEnv.rms.length;
  const nVoc = vocEnv.rms.length;
  const maxLag = Math.min(Math.floor(maxSearchSec / frameSec), Math.max(nDub, nVoc) - 10);
  if (maxLag <= 0) {
    return { offsetSec: 0, confidence: 0, peakCorr: 0, found: false };
  }

  // Lag k means vocals[t + k] aligns with dubber[t], i.e. dubber shifted by +k*frameSec matches vocals
  const corrs: Array<{ lag: number; corr: number }> = [];
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const startT = Math.max(0, -lag);
    const endT = Math.min(nDub, nVoc - lag);
    const overlapLen = endT - startT;
    if (overlapLen < Math.max(20, Math.floor(Math.min(nDub, nVoc) * 0.25))) continue;

    let sumDV = 0;
    let sumDD = 0;
    let sumVV = 0;
    for (let t = startT; t < endT; t++) {
      const d = dubEnv.rms[t];
      const v = vocEnv.rms[t + lag];
      sumDV += d * v;
      sumDD += d * d;
      sumVV += v * v;
    }

    const denom = Math.sqrt(sumDD * sumVV);
    const corr = denom > 1e-6 ? sumDV / denom : 0;
    corrs.push({ lag, corr });
  }

  if (corrs.length < 5) {
    return { offsetSec: 0, confidence: 0, peakCorr: 0, found: false };
  }

  corrs.sort((a, b) => b.corr - a.corr);
  const best = corrs[0];
  const medianCorr = corrs[Math.floor(corrs.length / 2)].corr;
  const peakLift = best.corr - medianCorr;

  // Find best competing lag at least 1.0s away from the main peak
  const minSeparationFrames = Math.max(4, Math.round(1.0 / frameSec));
  const second = corrs.find(c => Math.abs(c.lag - best.lag) >= minSeparationFrames);
  const marginOverSecond = second ? best.corr - second.corr : best.corr;

  const isStrong = best.corr >= 0.30 && peakLift >= 0.14 && marginOverSecond >= 0.05;
  const confidence = isStrong
    ? Number(Math.min(1, best.corr * 0.7 + Math.min(0.3, peakLift)).toFixed(3))
    : 0;

  return {
    offsetSec: Number((best.lag * frameSec).toFixed(3)),
    confidence,
    peakCorr: Number(best.corr.toFixed(3)),
    found: isStrong,
  };
}

/**
 * Устойчивый гистограммный консенсус смещений начал обнаруженных фраз к стартам субтитров.
 * Положительный offsetSec означает сдвиг дорожки ВПРАВО (+offsetSec): phraseStart + offsetSec ≈ subStart.
 */
export function computeOnsetHistogramOffset(
  phraseStartsSec: number[],
  subStartsSec: number[],
  maxSearchSec: number = TIMING_RULES.GLOBAL_OFFSET_MAX_SEARCH_SEC,
  binSec: number = TIMING_RULES.GLOBAL_OFFSET_BIN_SEC
): { offsetSec: number; confidence: number; matchedCount: number; found: boolean } {
  if (
    phraseStartsSec.length < TIMING_RULES.GLOBAL_OFFSET_MIN_MATCHED_PHRASES ||
    subStartsSec.length < TIMING_RULES.GLOBAL_OFFSET_MIN_MATCHED_PHRASES
  ) {
    return { offsetSec: 0, confidence: 0, matchedCount: 0, found: false };
  }

  const bins = new Map<number, number>();
  const deltas: number[] = [];

  for (const pStart of phraseStartsSec) {
    for (const sStart of subStartsSec) {
      const delta = sStart - pStart;
      if (Math.abs(delta) > maxSearchSec) continue;
      deltas.push(delta);
      const binIdx = Math.round(delta / binSec);
      bins.set(binIdx, (bins.get(binIdx) || 0) + 1.0);
      // Soft neighbor voting handles natural ±0.15..0.25s acting variation
      bins.set(binIdx - 1, (bins.get(binIdx - 1) || 0) + 0.5);
      bins.set(binIdx + 1, (bins.get(binIdx + 1) || 0) + 0.5);
    }
  }

  if (bins.size === 0) {
    return { offsetSec: 0, confidence: 0, matchedCount: 0, found: false };
  }

  const ranked = Array.from(bins.entries()).sort((a, b) => b[1] - a[1]);
  const [bestBinIdx, bestScore] = ranked[0];
  const coarseOffsetSec = bestBinIdx * binSec;

  // Competing peak must be at least 1.2s away
  const sepBins = Math.max(3, Math.round(1.2 / binSec));
  const secondPeak = ranked.find(([idx]) => Math.abs(idx - bestBinIdx) >= sepBins);
  const secondScore = secondPeak ? secondPeak[1] : 0;

  // Refine offset via median of unique inlier phrase-to-subtitle matches within ±0.55s of coarse peak
  const matchedDeltas: number[] = [];
  const usedSubIdx = new Set<number>();
  for (const pStart of phraseStartsSec) {
    let bestSubIdx = -1;
    let bestAbsErr = 0.55;
    let bestDelta = 0;
    for (let sIdx = 0; sIdx < subStartsSec.length; sIdx++) {
      if (usedSubIdx.has(sIdx)) continue;
      const d = subStartsSec[sIdx] - pStart;
      const err = Math.abs(d - coarseOffsetSec);
      if (err <= bestAbsErr) {
        bestAbsErr = err;
        bestSubIdx = sIdx;
        bestDelta = d;
      }
    }
    if (bestSubIdx !== -1) {
      usedSubIdx.add(bestSubIdx);
      matchedDeltas.push(bestDelta);
    }
  }

  if (matchedDeltas.length < TIMING_RULES.GLOBAL_OFFSET_MIN_MATCHED_PHRASES) {
    return { offsetSec: 0, confidence: 0, matchedCount: matchedDeltas.length, found: false };
  }

  matchedDeltas.sort((a, b) => a - b);
  const mid = Math.floor(matchedDeltas.length / 2);
  const medianOffset =
    matchedDeltas.length % 2 === 1
      ? matchedDeltas[mid]
      : (matchedDeltas[mid - 1] + matchedDeltas[mid]) / 2;

  const minCount = Math.min(phraseStartsSec.length, subStartsSec.length);
  const matchRatio = matchedDeltas.length / Math.max(1, minCount);
  const peakDistinct = secondScore === 0 || bestScore >= secondScore * 1.35 || matchedDeltas.length >= 6;
  const confidence = Number(Math.min(1, matchRatio * (peakDistinct ? 1.0 : 0.65)).toFixed(3));

  const found =
    peakDistinct &&
    matchedDeltas.length >= TIMING_RULES.GLOBAL_OFFSET_MIN_MATCHED_PHRASES &&
    confidence >= TIMING_RULES.GLOBAL_OFFSET_MIN_CONFIDENCE;

  return {
    offsetSec: Number(medianOffset.toFixed(3)),
    confidence,
    matchedCount: matchedDeltas.length,
    found,
  };
}

/**
 * Комплексный детектор глобального сдвига дорожки даббера перед нарезкой и подгонкой.
 * Совмещает кросс-корреляцию с выделенным вокалом оригинала (при наличии) и консенсус с субтитрами.
 */
export function detectGlobalTrackOffset(params: {
  audioBuffer?: AudioBuffer;
  vocalsBuffer?: AudioBuffer;
  phraseStartsSec: number[];
  subLines: SubtitleLine[];
  maxSearchSec?: number;
}): GlobalOffsetDetectionResult {
  const {
    audioBuffer,
    vocalsBuffer,
    phraseStartsSec,
    subLines,
    maxSearchSec = TIMING_RULES.GLOBAL_OFFSET_MAX_SEARCH_SEC,
  } = params;

  const subStartsSec = subLines.map(s => s.startSec).sort((a, b) => a - b);
  const onsetRes = computeOnsetHistogramOffset(phraseStartsSec, subStartsSec, maxSearchSec);
  const xcorrRes = computeEnergyXCorrOffset(audioBuffer, vocalsBuffer, maxSearchSec);

  let chosenOffset = 0;
  let chosenConfidence = 0;
  let chosenMethod: TrackOffsetMetadata['method'] = 'none';
  let matchedCount = onsetRes.matchedCount;

  if (onsetRes.found && xcorrRes.found && Math.abs(onsetRes.offsetSec - xcorrRes.offsetSec) <= 0.85) {
    // Both independent detectors agree — combine with confidence weighting
    const totalW = onsetRes.confidence + xcorrRes.confidence;
    chosenOffset = (onsetRes.offsetSec * onsetRes.confidence + xcorrRes.offsetSec * xcorrRes.confidence) / Math.max(1e-6, totalW);
    chosenConfidence = Math.min(1, Math.max(onsetRes.confidence, xcorrRes.confidence) * 1.08);
    chosenMethod = 'combined';
  } else if (onsetRes.found && onsetRes.confidence >= xcorrRes.confidence) {
    chosenOffset = onsetRes.offsetSec;
    chosenConfidence = onsetRes.confidence;
    chosenMethod = 'onset_consensus';
  } else if (xcorrRes.found) {
    chosenOffset = xcorrRes.offsetSec;
    chosenConfidence = xcorrRes.confidence;
    chosenMethod = 'vocals_xcorr';
    matchedCount = Math.max(matchedCount, phraseStartsSec.length);
  }

  chosenOffset = Number(chosenOffset.toFixed(3));
  chosenConfidence = Number(chosenConfidence.toFixed(3));

  const shouldApply =
    chosenMethod !== 'none' &&
    chosenConfidence >= TIMING_RULES.GLOBAL_OFFSET_MIN_CONFIDENCE &&
    Math.abs(chosenOffset) >= TIMING_RULES.GLOBAL_OFFSET_MIN_APPLY_SEC;

  if (!shouldApply) {
    return {
      shouldApply: false,
      offsetSec: 0,
      detectedTrackOffsetSec: 0,
      originalRawOffsetSec: 0,
      confidence: chosenConfidence,
      matchedCount,
      method: 'none',
      reason:
        chosenMethod === 'none'
          ? 'Устойчивое глобальное смещение дорожки не обнаружено'
          : `Смещение ${chosenOffset >= 0 ? '+' : ''}${chosenOffset.toFixed(2)}с ниже порога автосдвига (${TIMING_RULES.GLOBAL_OFFSET_MIN_APPLY_SEC.toFixed(2)}с)`,
    };
  }

  const sign = chosenOffset >= 0 ? '+' : '';
  return {
    shouldApply: true,
    offsetSec: chosenOffset,
    detectedTrackOffsetSec: chosenOffset,
    originalRawOffsetSec: 0,
    confidence: chosenConfidence,
    matchedCount,
    method: chosenMethod,
    reason: `Обнаружен глобальный сдвиг дорожки ${sign}${chosenOffset.toFixed(2)}с (уверенность ${Math.round(chosenConfidence * 100)}%, совпадений: ${matchedCount})`,
  };
}

/**
 * Применяет глобальный сдвиг ко всем клипам дорожки с сохранением исходного положения для сброса/отмены.
 */
export function applyGlobalOffsetToClips(clips: AudioClip[], offsetSec: number): AudioClip[] {
  if (!Number.isFinite(offsetSec) || Math.abs(offsetSec) < 0.01) return clips;
  return clips.map(clip => {
    const prevGlobal = clip.globalTrackOffsetSec || 0;
    const baseStart = Math.max(0, clip.clipStartSec + offsetSec);
    return {
      ...clip,
      clipStartSec: Number(baseStart.toFixed(3)),
      globalTrackOffsetSec: Number((prevGlobal + offsetSec).toFixed(3)),
    };
  });
}

/**
 * Полностью откатывает ранее применённый глобальный сдвиг дорожки к исходным позициям клипов.
 */
export function resetGlobalOffsetOnClips(clips: AudioClip[]): { clips: AudioClip[]; revertedSec: number } {
  let revertedSec = 0;
  const next = clips.map(clip => {
    const applied = clip.globalTrackOffsetSec || 0;
    if (Math.abs(applied) < 0.001) return clip;
    revertedSec = applied;
    return {
      ...clip,
      clipStartSec: Number(Math.max(0, clip.clipStartSec - applied).toFixed(3)),
      globalTrackOffsetSec: undefined,
    };
  });
  return { clips: next, revertedSec };
}
