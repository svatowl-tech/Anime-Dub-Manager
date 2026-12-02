/**
 * Automatic Gap Detection Engine for Dubber Audio vs Subtitles
 * 
 * Orchestrates analysis of dubber audio tracks against assigned subtitle lines to find:
 * - Missing voiced lines (complete silence or stationary background noise without dialogue).
 * - Unwanted speech outside subtitle timestamps.
 * - Collisions and overlaps between concurrent dubbers.
 * - Timing mismatches (short speech / hanging original tail, or speech overrunning subtitles).
 * - Audio artifacts (clipping, clicks, plosives, gate cutoffs).
 * - Text discrepancies via Whisper ASR.
 */

import { Episode, Track, SubtitleLine } from '../../types';
import { SIGN_KEYWORDS } from '../../constants';
import { scanTrackForArtifacts } from './artifactDetector';
import {
  checkEpisodeTracksWithWhisper,
  checkTrackTextWithWhisper,
  checkWhisperSystemReadiness,
  EpisodeLineToCheck,
} from './whisperTextChecker';

import { qaActingService } from '../../services/qaActingService';

import {
  QAScanLogEntry,
  WhisperScanStatus,
  QAScanReport,
  DefectCategory,
  DefectType,
  DefectResolution,
  DefectImportanceTier,
  getDefectImportanceTier,
  MissingLineDetection,
  GapDetectionOptions,
  QADetectionSettings,
  DEFAULT_QA_DETECTION_SETTINGS,
  DecodedTrackContext,
  VoicedLineRecord,
  formatTimecode,
  resolveAudioUrl,
  decodeAudioFile,
} from './detector/missingLinesTypes';

import {
  findFullPhraseSilenceBoundaries,
  silenceAudioBufferInterval,
  transferAudioBufferPhrase,
  analyzeSegmentDynamics,
  findVoicedBoundaries,
  SnippetAudioPlayer,
} from './detector/missingLinesDspEngine';

import {
  scanSubtitlesForMissingAndTiming,
  scanUnwantedSpeechGaps,
  scanDubberCollisions,
  scanActorOverlaps,
} from './detector/missingLinesMatcher';

// Re-export all public contracts for 100% backward compatibility
export type {
  QAScanLogEntry,
  WhisperScanStatus,
  QAScanReport,
  DefectCategory,
  DefectType,
  DefectResolution,
  DefectImportanceTier,
  MissingLineDetection,
  GapDetectionOptions,
  DecodedTrackContext,
  VoicedLineRecord,
};

export {
  formatTimecode,
  resolveAudioUrl,
  decodeAudioFile,
  getDefectImportanceTier,
  findFullPhraseSilenceBoundaries,
  silenceAudioBufferInterval,
  transferAudioBufferPhrase,
  analyzeSegmentDynamics,
  findVoicedBoundaries,
  SnippetAudioPlayer,
};

/**
 * Main detection function to analyze dubber tracks against subtitles in an episode.
 */
export async function detectEpisodeGaps(
  episode: Episode,
  tracks: Track[],
  subLines: SubtitleLine[],
  options: GapDetectionOptions = {},
  onProgress?: (current: number, total: number, message: string) => void,
  onLog?: (logEntry: QAScanLogEntry) => void
): Promise<MissingLineDetection[]> {
  const cfg: QADetectionSettings = { ...DEFAULT_QA_DETECTION_SETTINGS, ...options };
  const {
    speechDynamicThresholdDb,
    silencePeakThresholdDb,
    silenceRmsThresholdDb,
    minDurationSec,
    scanMissingLines,
    scanUnwantedSpeech,
    scanCollisions,
    scanTimingMismatches,
    scanOverlaps,
    shortLineThresholdPercent,
    longLineThresholdPercent,
    scanWhisperText,
    whisperModel,
  } = cfg;

  const scanLogs: QAScanLogEntry[] = [];
  const addLog = (
    stage: QAScanLogEntry['stage'],
    level: QAScanLogEntry['level'],
    message: string,
    details?: string
  ) => {
    const now = new Date();
    const ts = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}:${now.getSeconds().toString().padStart(2, '0')}.${now.getMilliseconds().toString().padStart(3, '0').slice(0, 2)}`;
    const entry: QAScanLogEntry = {
      id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: ts,
      stage,
      level,
      message,
      details
    };
    scanLogs.push(entry);
    onLog?.(entry);
  };

  let whisperStatus: WhisperScanStatus = {
    attempted: scanWhisperText,
    ready: false,
    success: false,
    modelUsed: whisperModel,
    totalLinesChecked: 0,
    discrepanciesCount: 0
  };

  let results: MissingLineDetection[] = [];

  const dubberTracks = tracks.filter(t => t.id !== 'original' && t.files.length > 0);
  if (dubberTracks.length === 0 || subLines.length === 0) {
    addLog('general', 'warn', 'Не найдены дорожки озвучки с аудиофайлами или список субтитров пуст.');
    const report: QAScanReport = {
      timestamp: new Date().toISOString(),
      totalTracks: dubberTracks.length,
      totalSubLines: subLines.length,
      totalGapsFound: 0,
      whisperStatus,
      logs: scanLogs
    };
    (results as any).scanReport = report;
    return results;
  }

  addLog('general', 'info', `Старт комплексного QA сканирования серии: ${dubberTracks.length} дабберских дорожек, ${subLines.length} субтитров.`);

  let aliases: Record<string, string> = {};
  if (episode.project?.characterAliases) {
    try {
      aliases = JSON.parse(episode.project.characterAliases);
    } catch (e) {
      console.warn('Failed to parse characterAliases:', e);
    }
  }

  const validSubLines = subLines.filter(l => {
    const name = (l.name || '').toLowerCase();
    const style = (l.style || '').toLowerCase();
    const isSign = SIGN_KEYWORDS.some(k => name.includes(k.toLowerCase()) || style.includes(k.toLowerCase()));
    const duration = (l.endSec || 0) - (l.startSec || 0);
    return !isSign && duration >= minDurationSec && (l.text || '').trim().length > 0;
  });

  let originalAudioBuffer: AudioBuffer | null = null;
  const originalTrack = tracks.find(t => t.id === 'original');
  const rawFile = originalTrack?.files[0]?.path || episode.rawPath;
  if (rawFile) {
    try {
      const origUrl = resolveAudioUrl(rawFile);
      if (origUrl) {
        originalAudioBuffer = await decodeAudioFile(origUrl);
      }
    } catch (e) {
      console.warn('Original audio decode for reference skipped:', e);
    }
  }

  const totalTracks = dubberTracks.length;
  const decodedTracks: DecodedTrackContext[] = [];

  for (let i = 0; i < totalTracks; i++) {
    const track = dubberTracks[i];
    onProgress?.(
      i + 1,
      totalTracks,
      `Загрузка и декодирование дорожки [${i + 1}/${totalTracks}]: ${track.participant}...`
    );

    const sortedFiles = [...track.files].sort((a, b) => (b.size || 0) - (a.size || 0));
    const mainFile = sortedFiles[0] || track.files.find(f => f.id === track.selectedFileId) || track.files[0];
    if (!mainFile || !mainFile.path) continue;

    const fixFileCandidate = track.patchSnippet || sortedFiles.find(f => f.path !== mainFile.path);
    const audioUrl = resolveAudioUrl(mainFile.path);
    if (!audioUrl) continue;

    try {
      const audioBuffer = await decodeAudioFile(audioUrl);
      if (audioBuffer && audioBuffer.length > 0) {
        let fixBuffer: AudioBuffer | null = null;
        let fixAudioUrl: string | null = null;

        if (fixFileCandidate && fixFileCandidate.path && fixFileCandidate.path !== mainFile.path) {
          try {
            fixAudioUrl = resolveAudioUrl(fixFileCandidate.path);
            if (fixAudioUrl) {
              fixBuffer = await decodeAudioFile(fixAudioUrl);
            }
          } catch (fixErr) {
            console.warn(`Не удалось декодировать фикс-дорожку для ${track.participant}:`, fixErr);
          }
        }

        const assignedCharacters = new Set<string>();
        (episode.assignments || []).forEach(as => {
          const assignedId = as.substituteId || as.dubberId;
          if (assignedId === track.id && as.characterName) {
            assignedCharacters.add(as.characterName.trim().toLowerCase());
          }
        });

        track.character.split(',').forEach(c => {
          if (c.trim()) assignedCharacters.add(c.trim().toLowerCase());
        });

        decodedTracks.push({
          track,
          audioUrl,
          audioBuffer,
          assignedCharacters,
          fixBuffer,
          fixAudioUrl
        });
      }
    } catch (err) {
      console.warn(`Не удалось декодировать аудио для даббера ${track.participant}:`, err);
    }
  }

  if (decodedTracks.length === 0) {
    return results;
  }

  // 1. SCAN FOR MISSING LINES & TIMING MISMATCHES
  onProgress?.(totalTracks, totalTracks, 'Анализ пропусков и тайминга реплик...');
  const { results: missingResults, voicedLines, longTimingDetections } = scanSubtitlesForMissingAndTiming({
    episode,
    validSubLines,
    decodedTracks,
    aliases,
    minDurationSec,
    silencePeakThresholdDb,
    silenceRmsThresholdDb,
    speechDynamicThresholdDb,
    stationaryNoiseStdDevDb: cfg.stationaryNoiseStdDevDb,
    stationaryNoisePeakDb: cfg.stationaryNoisePeakDb,
    scanMissingLines,
    scanTimingMismatches,
    shortLineThresholdPercent,
    shortLineMinDiffSec: cfg.shortLineMinDiffSec,
    shortLineMinTailSec: cfg.shortLineMinTailSec,
    longLineThresholdPercent,
    longLineMinOverflowSec: cfg.longLineMinOverflowSec,
    originalAudioBuffer,
  });
  results.push(...missingResults);

  // 2. SCAN FOR UNWANTED SPEECH
  if (scanUnwantedSpeech) {
    onProgress?.(totalTracks, totalTracks, 'Поиск лишней озвучки вне сабов...');
    const unwantedResults = scanUnwantedSpeechGaps(
      decodedTracks,
      validSubLines,
      aliases,
      speechDynamicThresholdDb,
      originalAudioBuffer,
      {
        ownSubPreMarginSec: cfg.unwantedOwnSubPreMarginSec,
        ownSubPostMarginSec: cfg.unwantedOwnSubPostMarginSec,
        otherSubPreMarginSec: cfg.unwantedOtherSubPreMarginSec,
        otherSubPostMarginSec: cfg.unwantedOtherSubPostMarginSec,
        minBurstSec: cfg.unwantedMinBurstSec,
        peakThresholdDb: cfg.unwantedPeakThresholdDb,
        rmsThresholdDb: cfg.unwantedRmsThresholdDb,
      }
    );
    results.push(...unwantedResults);
  }

  // 3. SCAN FOR DUBBER COLLISIONS
  if (scanCollisions && decodedTracks.length >= 2) {
    onProgress?.(totalTracks, totalTracks, 'Поиск конфликтов дубляжа...');
    const collisionResults = scanDubberCollisions(
      decodedTracks,
      validSubLines,
      aliases,
      minDurationSec,
      speechDynamicThresholdDb,
      originalAudioBuffer,
      {
        minCoverageRatio: cfg.collisionMinCoverageRatio,
        peakThresholdDb: cfg.collisionPeakThresholdDb,
        parallelSubToleranceSec: cfg.collisionParallelSubToleranceSec,
      }
    );
    results.push(...collisionResults);
  }

  // 4. SCAN FOR ACTOR OVERLAPS
  if (scanOverlaps && voicedLines.length >= 2) {
    onProgress?.(totalTracks, totalTracks, 'Поиск наездов хвостов фраз дублеров друг на друга...');
    const overlapResults = scanActorOverlaps(
      voicedLines,
      longTimingDetections,
      originalAudioBuffer,
      {
        minSec: cfg.overlapMinSec,
        allowedSubOverlapSec: cfg.overlapAllowedSubOverlapSec,
        minSubBoundaryOverrunSec: cfg.overlapMinSubBoundaryOverrunSec,
      }
    );
    results.push(...overlapResults);
  } else {
    for (const longDet of longTimingDetections.values()) {
      results.push(longDet);
    }
  }

  // 5. SCAN FOR TECHNICAL ARTIFACTS
  if (cfg.scanArtifacts !== false) {
    onProgress?.(totalTracks, totalTracks, 'Сканирование технических артефактов (перегруз, клики, задувы)...');
    for (const trackCtx of decodedTracks) {
      const { track, audioBuffer, audioUrl } = trackCtx;
      const artifacts = scanTrackForArtifacts(audioBuffer, track, validSubLines, {
        detectClipping: cfg.detectClipping,
        clipMinConsecutive: cfg.clipMinConsecutive,
        clipThresholdLinear: cfg.clipThresholdLinear,
        detectClicks: cfg.detectClicks,
        clickRatioThreshold: cfg.clickRatioThreshold,
        clickMinDiff: cfg.clickMinDiff,
        detectPlosives: cfg.detectPlosives,
        plosiveLowDbThreshold: cfg.plosiveLowDbThreshold,
        plosiveDeltaDbThreshold: cfg.plosiveDeltaDbThreshold,
        detectSwallowed: cfg.detectSwallowed,
        cutoffDropDbThreshold: cfg.cutoffDropDbThreshold,
        cutoffMinSubDurationSec: cfg.cutoffMinSubDurationSec,
      });

      for (const art of artifacts) {
        const typeLabel = 
          art.type === 'clipping' ? 'Перегруз' :
          art.type === 'mouse_click' ? 'Клик мыши' :
          art.type === 'plosive' ? 'Задув (П/Б)' : 'Обрыв фразы';

        const matchingAssignment = (episode.assignments || []).find(a => {
          const assignedId = a.substituteId || a.dubberId;
          return assignedId === track.id || 
            (a.characterName && track.character.toLowerCase().includes(a.characterName.toLowerCase()));
        });

        results.push({
          id: art.id,
          defectCategory: 'audio_artifact',
          type: art.type,
          typeLabel,
          severity: art.severity === 'low' ? 'info' : 'warning',
          trackId: art.trackId,
          dubberName: art.dubberName,
          characterName: art.characterName,
          assignmentId: matchingAssignment?.id,
          lineIndex: art.lineIndex ?? -1,
          subId: art.subId,
          startSec: art.startSec,
          endSec: art.endSec,
          startFormatted: art.startFormatted,
          endFormatted: art.endFormatted,
          durationSec: art.durationSec,
          text: art.nearestSubtitleText || `[Технический огрех]: ${art.title}`,
          peakDb: art.type === 'clipping' ? 0.0 : -6.0,
          rmsDb: -18.0,
          dynamicRangeDb: 15.0,
          selected: art.selected,
          comment: art.comment,
          audioUrl,
          audioBuffer,
          originalAudioBuffer,
          resolutionAction: art.resolutionAction,
          artifactType: art.type,
          artifactMetric: art.metricDetails,
          artifactSeverity: art.severity,
          artifactTimestampSec: art.timestampSec,
          artifactTitle: art.title,
          artifactDescription: art.description,
          nearestSubtitleText: art.nearestSubtitleText
        });
      }
    }
  }

  // Shared Whisper ASR results by canonical lineId so Acting QA reuses them without a second Whisper pass
  const precomputedWhisperByLineId: Record<
    string,
    {
      recognizedText?: string;
      words?: Array<{ word: string; start: number; end: number; prob?: number }>;
    }
  > = {};

  // 6. SCAN FOR TEXT DISCREPANCIES VIA CONSOLIDATED WHISPER BATCH
  if (scanWhisperText) {
    addLog('whisper', 'whisper', `--- НАЧАЛО ПРОВЕРКИ ПО WHISPER ---`);
    addLog('whisper', 'whisper', `Инициализация консолидированной сверки текста. Модель: «${whisperModel}», реплик к проверке: ${voicedLines.length}.`);
    onProgress?.(totalTracks, totalTracks, `Проверка готовности Whisper системы к загрузке модели «${whisperModel}»...`);

    const trackPathsForWhisper: Record<string, string> = {};
    const trackCtxByTrackId = new Map<string, DecodedTrackContext>();
    for (const trackCtx of decodedTracks) {
      trackCtxByTrackId.set(trackCtx.track.id, trackCtx);
      const sortedFiles = [...trackCtx.track.files].sort((a, b) => (b.size || 0) - (a.size || 0));
      const mainFile = sortedFiles[0] || trackCtx.track.files.find(f => f.id === trackCtx.track.selectedFileId) || trackCtx.track.files[0];
      const filePath = mainFile?.path || trackCtx.audioUrl;
      if (filePath) {
        trackPathsForWhisper[trackCtx.track.id] = filePath;
      }
    }

    const voicedById = new Map<string, VoicedLineRecord>();
    const episodeLinesToCheck: EpisodeLineToCheck[] = [];
    for (const v of voicedLines) {
      const canonicalId = `${v.track.id}_${v.lineIndex}_${v.subStartSec.toFixed(2)}`;
      voicedById.set(canonicalId, v);
      episodeLinesToCheck.push({
        id: canonicalId,
        trackId: v.track.id,
        trackFilePath: trackPathsForWhisper[v.track.id],
        lineIndex: v.lineIndex,
        subId: v.subId,
        startSec: v.speechStartSec,
        endSec: v.speechEndSec,
        startFormatted: formatTimecode(v.speechStartSec),
        endFormatted: formatTimecode(v.speechEndSec),
        characterName: v.resolvedCharName || v.track.character,
        text: v.cleanedText,
      });
    }

    const readiness = await checkWhisperSystemReadiness(whisperModel);

    whisperStatus = {
      attempted: true,
      ready: readiness.isReady && readiness.canLoadModel,
      success: false,
      modelUsed: whisperModel,
      totalLinesChecked: 0,
      discrepanciesCount: 0,
      errorMessage: undefined
    };

    if (!readiness.isReady || !readiness.canLoadModel) {
      const failReason = readiness.errorMessage || readiness.statusText || 'Служба Whisper недоступна';
      whisperStatus.success = false;
      whisperStatus.errorMessage = `Проверка по Whisper не произошла: ${failReason}`;
      addLog('whisper', 'error', `❌ Система Whisper не готова к загрузке модели «${whisperModel}»: ${failReason}`);
      addLog('whisper', 'whisper', `--- ЗАВЕРШЕНИЕ ПРОВЕРКИ ПО WHISPER (ОШИБКА ГОТОВНОСТИ) ---`);
    } else if (episodeLinesToCheck.length === 0) {
      whisperStatus.success = true;
      whisperStatus.completedAt = new Date().toISOString();
      addLog('whisper', 'info', `Нет озвученных реплик для сверки через Whisper.`);
    } else {
      addLog('whisper', 'success', `🟢 ${readiness.statusText}`);

      const unsubWhisperProgress = qaActingService.subscribeProgress((prog) => {
        onProgress?.(prog.percent, 100, prog.message);
      });

      let batchResult;
      try {
        batchResult = await checkEpisodeTracksWithWhisper(
          trackPathsForWhisper,
          episodeLinesToCheck,
          whisperModel,
          (curr, tot, msg) => {
            onProgress?.(curr, tot, msg);
          },
          (msg, level) => {
            addLog('whisper', level, msg);
          },
          cfg.whisperSimilarityThresholdPercent
        );
      } finally {
        unsubWhisperProgress();
      }

      if (!batchResult.success) {
        // Safe per-track fallback if consolidated endpoint was unavailable in an older runner
        let totalCheckedLines = 0;
        let totalDiscrepancies = 0;
        let hasFailure = false;
        let lastErrorMessage = batchResult.errorMessage || 'Ошибка сверки реплик через Whisper';

        for (const trackCtx of decodedTracks) {
          const trackVoiced = voicedLines.filter(v => v.track.id === trackCtx.track.id);
          if (trackVoiced.length === 0) continue;
          const filePath = trackPathsForWhisper[trackCtx.track.id] || trackCtx.audioUrl;
          const singleRes = await checkTrackTextWithWhisper(
            filePath,
            trackVoiced.map(v => ({
              lineIndex: v.lineIndex,
              subId: v.subId,
              startSec: v.speechStartSec,
              endSec: v.speechEndSec,
              startFormatted: formatTimecode(v.speechStartSec),
              endFormatted: formatTimecode(v.speechEndSec),
              characterName: v.resolvedCharName || trackCtx.track.character,
              text: v.cleanedText,
            })),
            whisperModel,
            (curr, tot) => onProgress?.(curr, tot, `Whisper (${whisperModel}): ${trackCtx.track.participant} [${curr}/${tot}]`),
            (msg, level) => addLog('whisper', level, msg),
            cfg.whisperSimilarityThresholdPercent
          );

          if (!singleRes.success) {
            hasFailure = true;
            lastErrorMessage = singleRes.errorMessage || lastErrorMessage;
            continue;
          }

          totalCheckedLines += trackVoiced.length;
          for (const comp of singleRes.results) {
            const voicedItem = trackVoiced.find(v => v.lineIndex === comp.lineIndex);
            if (!voicedItem) continue;
            const canonicalId = `${trackCtx.track.id}_${voicedItem.lineIndex}_${voicedItem.subStartSec.toFixed(2)}`;
            precomputedWhisperByLineId[canonicalId] = {
              recognizedText: comp.recognizedText,
              words: comp.words || [],
            };
            if (!comp.isDiscrepancy) continue;

            totalDiscrepancies++;
            const discType = comp.discrepancyType || 'changed_words';
            const typeLabel =
              discType === 'missing_words' ? 'Пропуск слов' :
              discType === 'extra_words_or_retake' ? 'Лишние слова / дубль' : 'Отсебятина / замена слов';

            results.push({
              id: `whisper_text_${trackCtx.track.id}_${comp.lineIndex}_${voicedItem.speechStartSec.toFixed(2)}`,
              defectCategory: 'text_mismatch',
              type: 'text_mismatch',
              typeLabel: `ASR: ${typeLabel}`,
              severity: 'warning',
              trackId: trackCtx.track.id,
              dubberName: trackCtx.track.participant,
              characterName: voicedItem.resolvedCharName || trackCtx.track.character,
              assignmentId: voicedItem.matchingAssignmentId,
              lineIndex: comp.lineIndex,
              subId: voicedItem.subId,
              startSec: voicedItem.speechStartSec,
              endSec: voicedItem.speechEndSec,
              startFormatted: formatTimecode(voicedItem.speechStartSec),
              endFormatted: formatTimecode(voicedItem.speechEndSec),
              durationSec: Math.round((voicedItem.speechEndSec - voicedItem.speechStartSec) * 10) / 10,
              text: comp.expectedText,
              expectedText: comp.expectedText,
              recognizedText: comp.recognizedText,
              textSimilarityPercent: comp.similarityPercent,
              textDiscrepancyType: discType,
              wordDiffs: comp.wordDiffs,
              whisperModelUsed: whisperModel,
              peakDb: voicedItem.metrics.peakDb,
              rmsDb: voicedItem.metrics.rmsDb,
              dynamicRangeDb: voicedItem.metrics.dynamicRangeDb,
              selected: true,
              resolutionAction: 'legitimate_fix',
              comment: `[Несовпадение текста] В сценарии: "${comp.expectedText}". Сказано: "${comp.recognizedText}".`,
              audioUrl: trackCtx.audioUrl,
              audioBuffer: trackCtx.audioBuffer,
              originalAudioBuffer
            });
          }
        }

        whisperStatus.totalLinesChecked = totalCheckedLines;
        whisperStatus.discrepanciesCount = totalDiscrepancies;
        whisperStatus.completedAt = new Date().toISOString();
        whisperStatus.success = !hasFailure;
        if (hasFailure) {
          whisperStatus.errorMessage = `Проверка по Whisper завершилась с ошибкой: ${lastErrorMessage}`;
        }
      } else {
        let totalDiscrepancies = 0;
        for (const comp of batchResult.results) {
          const voicedItem =
            (comp.id ? voicedById.get(comp.id) : undefined) ||
            voicedLines.find(v => (!comp.trackId || v.track.id === comp.trackId) && v.lineIndex === comp.lineIndex);
          if (!voicedItem) continue;

          const canonicalId = `${voicedItem.track.id}_${voicedItem.lineIndex}_${voicedItem.subStartSec.toFixed(2)}`;
          precomputedWhisperByLineId[canonicalId] = {
            recognizedText: comp.recognizedText,
            words: comp.words || [],
          };

          if (!comp.isDiscrepancy) continue;

          const trackCtx = trackCtxByTrackId.get(voicedItem.track.id);
          totalDiscrepancies++;
          const discType = comp.discrepancyType || 'changed_words';
          const typeLabel =
            discType === 'missing_words' ? 'Пропуск слов' :
            discType === 'extra_words_or_retake' ? 'Лишние слова / дубль' : 'Отсебятина / замена слов';

          results.push({
            id: `whisper_text_${voicedItem.track.id}_${comp.lineIndex}_${voicedItem.speechStartSec.toFixed(2)}`,
            defectCategory: 'text_mismatch',
            type: 'text_mismatch',
            typeLabel: `ASR: ${typeLabel}`,
            severity: 'warning',
            trackId: voicedItem.track.id,
            dubberName: voicedItem.track.participant,
            characterName: voicedItem.resolvedCharName || voicedItem.track.character,
            assignmentId: voicedItem.matchingAssignmentId,
            lineIndex: comp.lineIndex,
            subId: voicedItem.subId,
            startSec: voicedItem.speechStartSec,
            endSec: voicedItem.speechEndSec,
            startFormatted: formatTimecode(voicedItem.speechStartSec),
            endFormatted: formatTimecode(voicedItem.speechEndSec),
            durationSec: Math.round((voicedItem.speechEndSec - voicedItem.speechStartSec) * 10) / 10,
            text: comp.expectedText,
            expectedText: comp.expectedText,
            recognizedText: comp.recognizedText,
            textSimilarityPercent: comp.similarityPercent,
            textDiscrepancyType: discType,
            wordDiffs: comp.wordDiffs,
            whisperModelUsed: batchResult.modelUsed || whisperModel,
            peakDb: voicedItem.metrics.peakDb,
            rmsDb: voicedItem.metrics.rmsDb,
            dynamicRangeDb: voicedItem.metrics.dynamicRangeDb,
            selected: true,
            resolutionAction: 'legitimate_fix',
            comment: `[Несовпадение текста] В сценарии: "${comp.expectedText}". Сказано: "${comp.recognizedText}".`,
            audioUrl: trackCtx?.audioUrl || voicedItem.audioUrl,
            audioBuffer: trackCtx?.audioBuffer || voicedItem.audioBuffer,
            originalAudioBuffer
          });
        }

        whisperStatus.totalLinesChecked = batchResult.results.length;
        whisperStatus.discrepanciesCount = totalDiscrepancies;
        whisperStatus.modelUsed = batchResult.modelUsed || whisperModel;
        whisperStatus.completedAt = new Date().toISOString();
        whisperStatus.success = true;
      }

      addLog('whisper', 'whisper', `--- ЗАВЕРШЕНИЕ ПРОВЕРКИ ПО WHISPER ---`);
    }
  } else {
    addLog('whisper', 'info', 'Сверка текста через Whisper отключена в параметрах сканирования.');
  }

  // 7. LOCAL ACTING, DICTION, STRESS & PERSONA QA (Stage 0 original vocal stems + 4-stage AI_env pass)
  const anyActingEnabled =
    cfg.scanSpeechDisfluencies ||
    cfg.scanDictionClarity ||
    cfg.scanEmotionMismatch ||
    cfg.scanStressErrors ||
    cfg.scanPersonaMismatch;

  if (anyActingEnabled && voicedLines.length > 0) {
    addLog('acting', 'info', `Запуск локального анализа актёрской подачи и дикции (${cfg.actingResourceProfile}, оригинальный стем: ${cfg.originalStemMode})...`);
    onProgress?.(totalTracks, totalTracks, 'Проверка дикции, эмоций, ударений и сбивок (AI_env)...');

    const unsubProgress = qaActingService.subscribeProgress((prog) => {
      onProgress?.(prog.percent, 100, prog.message);
      addLog(prog.stage === 'stems' ? 'stems' : 'acting', 'info', prog.message);
    });

    try {
      const trackPaths: Record<string, string> = {};
      for (const t of dubberTracks) {
        const sortedFiles = [...t.files].sort((a, b) => (b.size || 0) - (a.size || 0));
        const mainFile = sortedFiles[0] || t.files.find(f => f.id === t.selectedFileId) || t.files[0];
        if (mainFile?.path) trackPaths[t.id] = mainFile.path;
      }

      const payloadLines = voicedLines.map((v) => {
        const canonicalId = `${v.track.id}_${v.lineIndex}_${v.subStartSec.toFixed(2)}`;
        const cachedWhisper = precomputedWhisperByLineId[canonicalId];
        return {
          id: canonicalId,
          character: v.resolvedCharName || v.track.character || '',
          dubberId: v.track.id,
          trackId: v.track.id,
          text: v.cleanedText,
          startSec: v.speechStartSec,
          endSec: v.speechEndSec,
          trackFilePath: trackPaths[v.track.id],
          ...(cachedWhisper?.recognizedText ? { precomputedRecognizedText: cachedWhisper.recognizedText } : {}),
          ...(cachedWhisper?.words?.length ? { precomputedWords: cachedWhisper.words } : {}),
        };
      });

      const actingRes = await qaActingService.analyzeEpisode({
        projectId: episode.projectId,
        projectTitle: episode.project?.title,
        episodeId: episode.id,
        episode,
        videoPath: rawFile || undefined,
        lines: payloadLines,
        trackPaths,
        settings: cfg,
        ...(Object.keys(precomputedWhisperByLineId).length > 0 ? { precomputedWhisperByLineId } : {}),
      });

      let origVocalsBuffer = originalAudioBuffer;
      const origVocalsUrl = actingRes.originalVocalsPath ? resolveAudioUrl(actingRes.originalVocalsPath) : undefined;
      if (origVocalsUrl) {
        try {
          origVocalsBuffer = await decodeAudioFile(origVocalsUrl);
        } catch {}
      }

      const voicedLookup = new Map<string, VoicedLineRecord>();
      voicedLines.forEach((v) => {
        voicedLookup.set(`${v.track.id}_${v.lineIndex}_${v.subStartSec.toFixed(2)}`, v);
      });

      const actingTypeLabels: Record<string, string> = {
        speech_disfluency: '🗣 Оговорка / кашель / пауза',
        diction_clarity: '👄 Дикция и темп речи',
        emotion_mismatch: '🎭 Эмоции и энергетика',
        stress_error: '❗ Ошибка ударения',
        persona_mismatch: '👤 Образ / возраст / тембр',
      };

      const actingTags: Record<string, string> = {
        speech_disfluency: '[Сбивка/Оговорка]',
        diction_clarity: '[Дикция/Темп]',
        emotion_mismatch: '[Эмоции/Подача]',
        stress_error: '[Ударение]',
        persona_mismatch: '[Образ/Тембр]',
      };

      for (const issue of actingRes.issues || []) {
        const v = voicedLookup.get(issue.lineId);
        if (!v) continue;

        const matchingDecoded = decodedTracks.find((d) => d.track.id === v.track.id);
        const startSec = Math.max(0, v.speechStartSec + (issue.eventOffsetSec || 0));
        const endSec = Math.max(startSec + 0.35, v.speechEndSec);

        results.push({
          id: `acting_${issue.type}_${v.track.id}_${v.lineIndex}_${Math.random().toString(36).slice(2, 6)}`,
          defectCategory: issue.type,
          type: issue.type,
          typeLabel: actingTypeLabels[issue.type] || issue.title,
          severity: issue.severity || 'info',
          trackId: v.track.id,
          dubberName: v.track.participant,
          characterName: v.resolvedCharName || v.track.character,
          assignmentId: v.matchingAssignmentId,
          lineIndex: v.lineIndex,
          subId: v.subId,
          startSec: v.speechStartSec,
          endSec: v.speechEndSec,
          startFormatted: formatTimecode(v.speechStartSec),
          endFormatted: formatTimecode(v.speechEndSec),
          durationSec: Math.round((v.speechEndSec - v.speechStartSec) * 10) / 10,
          text: v.cleanedText,
          peakDb: v.metrics.peakDb,
          rmsDb: v.metrics.rmsDb,
          dynamicRangeDb: v.metrics.dynamicRangeDb,
          selected: true,
          resolutionAction: 'request_dubber_fix',
          comment: `${actingTags[issue.type] || '[Правка]'} [${formatTimecode(v.speechStartSec)}] ${issue.title}: ${issue.description}`,
          audioUrl: matchingDecoded?.audioUrl || v.audioUrl,
          audioBuffer: matchingDecoded?.audioBuffer || v.audioBuffer,
          originalAudioBuffer: origVocalsBuffer,
          originalVocalsUrl: origVocalsUrl,
          artifactTitle: issue.title,
          artifactDescription: issue.description,
          disfluencySubtype: issue.disfluencySubtype,
          disfluencyDetails: issue.disfluencyDetails,
          gopScore: issue.gopScore,
          speechRateSyllablesPerSec: issue.speechRateSyllablesPerSec,
          originalSpeechRateSyllablesPerSec: issue.originalSpeechRateSyllablesPerSec,
          emotionDubberArousal: issue.emotionDubberArousal,
          emotionOrigArousal: issue.emotionOrigArousal,
          emotionDubberValence: issue.emotionDubberValence,
          emotionOrigValence: issue.emotionOrigValence,
          f0StdHz: issue.f0StdHz,
          stressWord: issue.stressWord,
          stressExpectedIndex: issue.stressExpectedIndex,
          stressActualIndex: issue.stressActualIndex,
          stressExpectedMarked: issue.stressExpectedMarked,
          stressActualMarked: issue.stressActualMarked,
          stressRuleSource: issue.stressRuleSource,
          personaExpectedAgeGroup: issue.personaExpectedAgeGroup,
          personaDetectedAgeYears: issue.personaDetectedAgeYears,
          personaDetectedGender: issue.personaDetectedGender,
          personaVoiceSimilarity: issue.personaVoiceSimilarity,
          nearestSubtitleText: v.cleanedText,
        });
      }

      addLog('acting', 'success', `Актёрский/дикционный QA завершён: проверено ${actingRes.analyzedLines} реплик, выявлено замечаний: ${(actingRes.issues || []).length}.`);
    } catch (actingErr: any) {
      addLog('acting', 'warn', `Актёрский анализ пропущен или завершился с предупреждением: ${actingErr?.message || actingErr}`);
    } finally {
      unsubProgress();
    }
  }

  results.sort((a, b) => a.startSec - b.startSec);
  addLog('general', 'success', `Комплексный анализ завершён. Всего выявлено замечаний: ${results.length}.`);

  const report: QAScanReport = {
    timestamp: new Date().toISOString(),
    totalTracks: dubberTracks.length,
    totalSubLines: validSubLines.length,
    totalGapsFound: results.length,
    whisperStatus,
    logs: scanLogs
  };
  (results as any).scanReport = report;

  return results;
}
