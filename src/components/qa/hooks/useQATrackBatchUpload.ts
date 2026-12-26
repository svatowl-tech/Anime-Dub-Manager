import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Episode, Participant, SubtitleLine, Track } from '../../../types';
import { ipcSafe, isWeb } from '../../../lib/ipcSafe';
import { sanitizeFolderName } from '../../../lib/pathUtils';
import { normalizeKey } from '../../../lib/qaTimingHelper';
import { emitStandaloneEpisodeUpdate, isStandaloneEpisodeClient } from '../../../lib/standalone/standaloneSessionManager';
import { getElectronFilePath, ingestStandaloneFiles } from '../../../lib/standalone/standaloneUploadService';
import { saveParticipant } from '../../../services/dbService';
import {
  buildEpisodeDubberEntries,
  isAudioFileName,
  matchFilenameToDubbers,
  mergeFilenameAndTimingMatches,
  mergeParticipantAlias,
  scoreTimingOverlap,
} from '../../../lib/qa/batchTrackMatcher';
import {
  BatchScanProgress,
  BatchTrackItem,
  CachedTrackAnalysis,
  TrackUploadProgress,
  TrackUploadStage,
} from '../../../lib/qa/trackBatchTypes';

const STAGE_META: Record<string, { stage: TrackUploadStage; label: string; percent: number }> = {
  queued: { stage: 'queued', label: 'В очереди…', percent: 3 },
  copying: { stage: 'copying', label: 'Копирование файла…', percent: 18 },
  analyzing_meta: { stage: 'analyzing_meta', label: 'Чтение параметров аудио…', percent: 34 },
  measuring_volume: { stage: 'measuring_volume', label: 'Замер громкости…', percent: 52 },
  detecting_speech: { stage: 'detecting_speech', label: 'Поиск фраз речи…', percent: 72 },
  segmenting_phrases: { stage: 'segmenting_phrases', label: 'Разметка интервалов…', percent: 88 },
  saving: { stage: 'saving', label: 'Сохранение в серию…', percent: 94 },
  completed: { stage: 'completed', label: 'Готово', percent: 100 },
  error: { stage: 'error', label: 'Ошибка', percent: 100 },
};

function normalizePathKey(p: string): string {
  return String(p || '').replace(/\\/g, '/').toLowerCase();
}

export interface RetryUploadPayload {
  file: File;
  sourcePath?: string;
  trackId: string;
  dubberId?: string;
  type: 'DUBBER_FILE' | 'FIXES';
  precomputedAnalysis?: CachedTrackAnalysis | null;
}

export interface UseQATrackBatchUploadParams {
  currentEpisode: Episode | null;
  tracks: Track[];
  subLines: SubtitleLine[];
  participants: Participant[];
  setParticipants: React.Dispatch<React.SetStateAction<Participant[]>>;
  onRefresh: () => void;
}

export function resolveTrackRowIdForDubber(
  dubberId: string,
  nickname: string,
  tracks: Track[]
): string {
  if (!dubberId) return '';
  const normNick = normalizeKey(nickname || '');

  // Exact or split track match by dubberId prefix
  const byId = tracks.find(
    (t) =>
      t.id !== 'original' &&
      (t.id === dubberId || t.id.startsWith(`${dubberId}__`))
  );
  if (byId) return byId.id;

  // Fallback match by normalized nickname / participant label
  if (normNick) {
    const byNick = tracks.find(
      (t) =>
        t.id !== 'original' &&
        (normalizeKey(t.participant || '') === normNick ||
          normalizeKey(t.dubberName || '') === normNick ||
          normalizeKey(t.id.replace(/^track_/, '').split('_')[0]) === normNick)
    );
    if (byNick) return byNick.id;
  }

  return dubberId;
}

function findAssignmentForUpload(
  episode: Episode,
  trackId: string,
  dubberIdOverride?: string,
  nicknameHint?: string
) {
  const assignments = episode.assignments || [];
  const baseDubberId = dubberIdOverride || trackId.split('__')[0];
  const rawNickKey = normalizeKey(
    nicknameHint || trackId.replace(/^track_/, '').split('_')[0]
  );

  return assignments.find((a) => {
    const aDubberId = a.substituteId || a.dubberId;
    if (aDubberId && (aDubberId === baseDubberId || aDubberId === trackId)) return true;
    const aNick = normalizeKey(a.substitute?.nickname || a.dubber?.nickname || '');
    return Boolean(aNick && (aNick === rawNickKey || aNick === normalizeKey(baseDubberId)));
  });
}

export function useQATrackBatchUpload({
  currentEpisode,
  tracks,
  subLines,
  participants,
  setParticipants,
  onRefresh,
}: UseQATrackBatchUploadParams) {
  const [uploadProgressByTrack, setUploadProgressByTrack] = useState<Record<string, TrackUploadProgress>>({});
  const [batchScanProgress, setBatchScanProgress] = useState<BatchScanProgress | null>(null);
  const [batchItems, setBatchItems] = useState<BatchTrackItem[]>([]);
  const [isBatchModalOpen, setIsBatchModalOpen] = useState(false);
  const [isCommittingBatch, setIsCommittingBatch] = useState(false);

  const audioPathToTrackIdRef = useRef<Map<string, string>>(new Map());
  const activeBatchScanPathRef = useRef<{ path: string; index: number; total: number; fileName: string } | null>(null);
  const clearTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const lastFailedUploadRef = useRef<Record<string, RetryUploadPayload>>({});
  const lastProgressEmitRef = useRef<Record<string, number>>({});

  const scheduleClearTrackProgress = useCallback((trackId: string, delayMs = 2600) => {
    const prev = clearTimersRef.current.get(trackId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      clearTimersRef.current.delete(trackId);
      setUploadProgressByTrack((curr) => {
        if (!curr[trackId] || curr[trackId].stage === 'error') return curr;
        const next = { ...curr };
        delete next[trackId];
        return next;
      });
    }, delayMs);
    clearTimersRef.current.set(trackId, timer);
  }, []);

  const dismissTrackProgress = useCallback((trackId: string) => {
    const prev = clearTimersRef.current.get(trackId);
    if (prev) {
      clearTimeout(prev);
      clearTimersRef.current.delete(trackId);
    }
    setUploadProgressByTrack((curr) => {
      if (!curr[trackId]) return curr;
      const next = { ...curr };
      delete next[trackId];
      return next;
    });
  }, []);

  const setTrackProgress = useCallback(
    (progress: TrackUploadProgress, force = false) => {
      const now = Date.now();
      const last = lastProgressEmitRef.current[progress.trackId] || 0;
      if (
        !force &&
        progress.stage !== 'completed' &&
        progress.stage !== 'error' &&
        now - last < 80
      ) {
        return;
      }
      lastProgressEmitRef.current[progress.trackId] = now;

      const existingTimer = clearTimersRef.current.get(progress.trackId);
      if (existingTimer && progress.stage !== 'completed') {
        clearTimeout(existingTimer);
        clearTimersRef.current.delete(progress.trackId);
      }

      setUploadProgressByTrack((prev) => ({
        ...prev,
        [progress.trackId]: progress,
      }));
    },
    []
  );

  // Subscribe once to backend audio-analysis-progress events
  useEffect(() => {
    const unsub = ipcSafe.on('audio-analysis-progress', (payload: any) => {
      if (!payload || !payload.audioPath) return;
      const key = normalizePathKey(payload.audioPath);
      const status = String(payload.status || '');
      const meta = STAGE_META[status] || {
        stage: 'analyzing_meta' as TrackUploadStage,
        label: 'Анализ аудиодорожки…',
        percent: typeof payload.progress === 'number' ? Math.max(25, Math.min(92, payload.progress)) : 50,
      };

      // Update active batch scan strip if this file is currently being scanned for timing match
      const scan = activeBatchScanPathRef.current;
      if (scan && normalizePathKey(scan.path) === key) {
        const filePct = typeof payload.progress === 'number' ? payload.progress : meta.percent;
        const overallPct = Math.round(((scan.index + filePct / 100) / Math.max(1, scan.total)) * 100);
        setBatchScanProgress({
          active: true,
          current: scan.index + 1,
          total: scan.total,
          fileName: scan.fileName,
          stageLabel: meta.label,
          percent: Math.min(99, Math.max(2, overallPct)),
        });
      }

      // Update per-track inline progress bar if this audioPath belongs to an active upload
      const trackId = audioPathToTrackIdRef.current.get(key);
      if (trackId) {
        const computedPct =
          typeof payload.progress === 'number'
            ? Math.max(28, Math.min(92, Math.round(25 + payload.progress * 0.68)))
            : meta.percent;
        setTrackProgress({
          trackId,
          fileName: payload.audioPath.split(/[\\/]/).pop() || '',
          stage: meta.stage,
          label: meta.label,
          percent: computedPct,
          audioPath: payload.audioPath,
          updatedAt: Date.now(),
        });
      }
    });

    return () => {
      if (typeof unsub === 'function') unsub();
      for (const timer of clearTimersRef.current.values()) clearTimeout(timer);
      clearTimersRef.current.clear();
    };
  }, [setTrackProgress]);

  const parsedCharacterAliases = useCallback((episode: Episode | null): Record<string, string> => {
    try {
      const raw = episode?.project?.characterAliases;
      if (!raw) return {};
      return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      return {};
    }
  }, []);

  /**
   * Core single-file upload + background analysis routine with inline track progress updates.
   * Accepts an optional episodeSnapshot to prevent race conditions during batch commits.
   */
  const uploadSingleTrackFile = useCallback(
    async ({
      file,
      sourcePath,
      trackId,
      dubberId,
      nicknameHint,
      type = 'DUBBER_FILE',
      precomputedAnalysis = null,
      episodeSnapshot,
      deferRefresh = false,
    }: {
      file: File;
      sourcePath?: string;
      trackId: string;
      dubberId?: string;
      nicknameHint?: string;
      type?: 'DUBBER_FILE' | 'FIXES';
      precomputedAnalysis?: CachedTrackAnalysis | null;
      episodeSnapshot?: Episode;
      deferRefresh?: boolean;
    }): Promise<{ success: boolean; updatedEpisode?: Episode; error?: string }> => {
      const baseEpisode = episodeSnapshot || currentEpisode;
      if (!baseEpisode) {
        return { success: false, error: 'Серия не выбрана' };
      }

      const assignment = findAssignmentForUpload(baseEpisode, trackId, dubberId, nicknameHint);
      if (!assignment) {
        const errMsg = 'Роль дабера не найдена в назначениях этой серии';
        setTrackProgress(
          {
            trackId,
            fileName: file.name,
            stage: 'error',
            label: errMsg,
            percent: 100,
            isFix: type === 'FIXES',
            error: errMsg,
            updatedAt: Date.now(),
          },
          true
        );
        return { success: false, error: errMsg };
      }

      const resolvedDubberId = assignment.substituteId || assignment.dubberId || dubberId || trackId.split('__')[0];
      const isFix = type === 'FIXES';

      lastFailedUploadRef.current[trackId] = {
        file,
        sourcePath,
        trackId,
        dubberId: resolvedDubberId,
        type,
        precomputedAnalysis,
      };

      setTrackProgress(
        {
          trackId,
          fileName: file.name,
          stage: 'copying',
          label: isFix ? 'Копирование фикса…' : 'Копирование файла…',
          percent: 15,
          isFix,
          updatedAt: Date.now(),
        },
        true
      );

      const isStandalone = isStandaloneEpisodeClient(baseEpisode);
      const projectTitle = sanitizeFolderName(baseEpisode.project?.title || 'Project');
      const episodeFolder = sanitizeFolderName(`Episode_${baseEpisode.number}`);
      const folderLabel = isFix ? 'Fixes' : 'QAFixes';
      const subDir =
        isStandalone && baseEpisode.standaloneSourceDir
          ? `${baseEpisode.standaloneSourceDir.replace(/[\\/]+$/, '')}/${folderLabel}`
          : `${projectTitle}/${episodeFolder}/${folderLabel}`;
      const prefix = isFix ? 'fix' : 'dub';
      const ext = file.name.split('.').pop() || 'wav';
      const fileName = `${prefix}_${assignment.id}_${Date.now()}_${Math.random().toString(36).slice(2, 5)}.${ext}`;

      try {
        let res: { path: string; size?: number } | null = null;
        const localElectronPath = sourcePath || getElectronFilePath(file);

        if (!isWeb && localElectronPath) {
          res = await ipcSafe.invoke('copy-file', {
            sourcePath: localElectronPath,
            targetDir: subDir,
            fileName,
          });
        } else if (isWeb) {
          const sessionSubDir = isStandalone
            ? `_standalone_sessions/${baseEpisode.id.replace(/^standalone-/, '')}`
            : subDir;
          const ingest = await ingestStandaloneFiles([file], {
            sessionId: baseEpisode.id.replace(/^standalone-/, ''),
            existingSessionDir: sessionSubDir,
          });
          if (ingest.files[0]?.path) {
            res = { path: ingest.files[0].path, size: ingest.files[0].size };
          }
        } else {
          const buffer = await file.arrayBuffer();
          res = await ipcSafe.invoke('save-file-buffer', {
            buffer,
            targetDir: subDir,
            fileName,
          });
        }

        if (!res || !res.path) {
          throw new Error('Не удалось получить путь сохранения файла');
        }

        setTrackProgress(
          {
            trackId,
            fileName: file.name,
            stage: 'saving',
            label: 'Сохранение в серию…',
            percent: 28,
            isFix,
            audioPath: res.path,
            updatedAt: Date.now(),
          },
          true
        );

        const newUpload = {
          id: Math.random().toString(36).slice(2, 11),
          episodeId: baseEpisode.id,
          type,
          isFix,
          targetTrackId: trackId,
          path: res.path,
          uploadedById: resolvedDubberId,
          assignmentId: assignment.id,
          dubberNick:
            (assignment as any)?.substitute?.nickname ||
            (assignment as any)?.dubber?.nickname ||
            (assignment as any)?.dubber?.username ||
            nicknameHint ||
            resolvedDubberId,
          dubberName: (assignment as any)?.characterName || '',
          name: file.name,
          fileName: file.name,
          createdAt: new Date().toISOString(),
          size: file.size || res.size || 0,
        };

        const updatedUploads = [...(baseEpisode.uploads || []), newUpload];
        const updatedAssignments =
          baseEpisode.assignments?.map((a) =>
            (a.substituteId || a.dubberId) === resolvedDubberId
              ? { ...a, status: 'RECORDED' }
              : a
          ) || [];

        const allRecorded = updatedAssignments.every(
          (a) => a.status === 'RECORDED' || a.status === 'APPROVED'
        );

        let newStatus = baseEpisode.status;
        if (allRecorded && (baseEpisode.status === 'FIXES' || baseEpisode.status === 'RECORDING')) {
          newStatus = 'QA';
        }

        const updatedEpisode: Episode = {
          ...baseEpisode,
          uploads: updatedUploads,
          assignments: updatedAssignments,
          status: newStatus,
        };

        await ipcSafe.invoke('save-episode', updatedEpisode);

        // Run FFmpeg/VAD pre-analysis only if not already cached from batch timing scan
        if (res.path && !precomputedAnalysis) {
          const pathKey = normalizePathKey(res.path);
          audioPathToTrackIdRef.current.set(pathKey, trackId);
          setTrackProgress(
            {
              trackId,
              fileName: file.name,
              stage: 'analyzing_meta',
              label: 'Анализ аудиодорожки…',
              percent: 32,
              isFix,
              audioPath: res.path,
              updatedAt: Date.now(),
            },
            true
          );
          try {
            await ipcSafe.invoke('audio-run-track-analysis', {
              audioPath: res.path,
              options: {
                skipWhisper: true,
                isFix,
                subLines: subLines.length > 0 ? subLines : undefined,
                dubberNick:
                  (assignment as any)?.substitute?.nickname ||
                  (assignment as any)?.dubber?.nickname ||
                  (assignment as any)?.dubber?.username ||
                  resolvedDubberId,
                characterName:
                  (assignment as any)?.characterName || 'Персонаж',
              },
            });
          } catch (err) {
            console.warn('[QA] Pre-analysis sidecar calculation warning:', err);
          } finally {
            audioPathToTrackIdRef.current.delete(pathKey);
          }
        }

        delete lastFailedUploadRef.current[trackId];

        setTrackProgress(
          {
            trackId,
            fileName: file.name,
            stage: 'completed',
            label: isFix ? 'Фикс загружен' : 'Дорожка готова',
            percent: 100,
            isFix,
            audioPath: res.path,
            updatedAt: Date.now(),
          },
          true
        );
        scheduleClearTrackProgress(trackId);

        if (!deferRefresh) {
          if (isStandalone) {
            await emitStandaloneEpisodeUpdate(updatedEpisode, 'qa');
          } else {
            onRefresh();
          }
        }

        return { success: true, updatedEpisode };
      } catch (error: any) {
        const msg = error?.message || String(error);
        console.error('[QA] Upload error:', error);
        setTrackProgress(
          {
            trackId,
            fileName: file.name,
            stage: 'error',
            label: msg,
            percent: 100,
            isFix,
            error: msg,
            updatedAt: Date.now(),
          },
          true
        );
        if (!deferRefresh) {
          toast.error('Ошибка загрузки: ' + msg);
        }
        return { success: false, error: msg };
      }
    },
    [currentEpisode, onRefresh, scheduleClearTrackProgress, setTrackProgress, subLines]
  );

  const retryTrackUpload = useCallback(
    async (trackId: string) => {
      const payload = lastFailedUploadRef.current[trackId];
      if (!payload) {
        dismissTrackProgress(trackId);
        return;
      }
      await uploadSingleTrackFile(payload);
    },
    [dismissTrackProgress, uploadSingleTrackFile]
  );

  const saveGlobalDubberAlias = useCallback(
    async (dubberId: string, rawAlias: string): Promise<Participant | null> => {
      const cleanAlias = rawAlias.trim();
      if (!dubberId || !cleanAlias) return null;

      const existing = participants.find((p) => p.id === dubberId);
      if (!existing) return null;

      const nextAliases = mergeParticipantAlias(existing.filenameAliases, cleanAlias);
      if (nextAliases.length === (existing.filenameAliases?.length || 0)) {
        return existing;
      }

      const updated: Participant = {
        ...existing,
        filenameAliases: nextAliases,
      };

      await saveParticipant(updated);
      setParticipants((prev) => prev.map((p) => (p.id === dubberId ? updated : p)));
      return updated;
    },
    [participants, setParticipants]
  );

  /**
   * Batch upload Phase A: Parse filenames, apply global aliases & character matching,
   * run lightweight VAD timing overlap only for ambiguous/unmatched files, then open review modal.
   */
  const prepareBatchUpload = useCallback(
    async (rawFiles: File[]) => {
      if (!currentEpisode) {
        toast.error('Сначала выберите серию');
        return;
      }

      const audioFiles = rawFiles.filter((f) => isAudioFileName(f.name) || f.type.startsWith('audio/'));
      const skipped = rawFiles.length - audioFiles.length;
      if (skipped > 0) {
        toast.warning(`Пропущено файлов не-аудио формата: ${skipped}`);
      }
      if (audioFiles.length === 0) {
        toast.error('Не выбрано ни одного аудиофайла');
        return;
      }

      const charAliases = parsedCharacterAliases(currentEpisode);
      const dubbers = buildEpisodeDubberEntries(currentEpisode, participants);

      const initialItems: BatchTrackItem[] = audioFiles.map((file, idx) => {
        const sourcePath = !isWeb ? getElectronFilePath(file) || undefined : undefined;
        const match = matchFilenameToDubbers(file.name, dubbers, charAliases);
        const rememberAlias = match.confidence !== 'high' && Boolean(match.suggestedAliasToken);

        return {
          id: `batch_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
          file,
          fileName: file.name,
          sourcePath,
          size: file.size || 0,
          selected: true,
          isFix: match.isFix,
          detectedFixKeyword: match.detectedFixKeyword,
          tokens: match.tokens,
          suggestedAliasToken: match.suggestedAliasToken,
          matchedDubberId: match.bestDubberId,
          autoMatchedDubberId: match.bestDubberId,
          confidence: match.confidence,
          primaryReason: match.primaryReason,
          primaryDetail: match.primaryDetail,
          candidates: match.candidates,
          rememberAlias,
          aliasValue: match.suggestedAliasToken,
          manualOverride: false,
          precomputedAnalysis: null,
          analysisStatus: match.confidence === 'high' ? 'skipped' : 'pending',
        };
      });

      // Determine which files need VAD timing-to-subtitle analysis
      const canRunTiming = !isWeb && subLines.length > 0 && dubbers.some((d) => d.inEpisode);
      const itemsNeedingTiming = initialItems.filter(
        (item) => item.confidence !== 'high' && Boolean(item.sourcePath) && canRunTiming
      );

      if (itemsNeedingTiming.length > 0) {
        setBatchScanProgress({
          active: true,
          current: 1,
          total: itemsNeedingTiming.length,
          fileName: itemsNeedingTiming[0].fileName,
          stageLabel: 'Проверка таймингов по субтитрам…',
          percent: 5,
        });

        for (let i = 0; i < itemsNeedingTiming.length; i++) {
          const target = itemsNeedingTiming[i];
          const pathToScan = target.sourcePath!;
          activeBatchScanPathRef.current = {
            path: pathToScan,
            index: i,
            total: itemsNeedingTiming.length,
            fileName: target.fileName,
          };

          setBatchScanProgress({
            active: true,
            current: i + 1,
            total: itemsNeedingTiming.length,
            fileName: target.fileName,
            stageLabel: 'Анализ фраз речи (VAD)…',
            percent: Math.round(((i + 0.1) / itemsNeedingTiming.length) * 100),
          });

          try {
            const analysis: CachedTrackAnalysis | null = await ipcSafe.invoke('audio-run-track-analysis', {
              audioPath: pathToScan,
              options: {
                skipWhisper: true,
                isFix: target.isFix,
                subLines,
              },
            });

            if (analysis && Array.isArray(analysis.phrases) && analysis.phrases.length > 0) {
              target.precomputedAnalysis = analysis;
              target.analysisStatus = 'done';

              const fnMatch = matchFilenameToDubbers(target.fileName, dubbers, charAliases);
              const timingScores = scoreTimingOverlap({
                phrases: analysis.phrases,
                subLines,
                dubbers,
                characterAliases: charAliases,
              });
              const merged = mergeFilenameAndTimingMatches(fnMatch, timingScores);

              target.matchedDubberId = merged.bestDubberId;
              target.autoMatchedDubberId = merged.bestDubberId;
              target.confidence = merged.confidence;
              target.primaryReason = merged.primaryReason;
              target.primaryDetail = merged.primaryDetail;
              target.timingOverlapPct = merged.timingOverlapPct;
              target.candidates = merged.candidates;
              target.rememberAlias =
                merged.confidence !== 'high' && Boolean(target.suggestedAliasToken);
            } else {
              target.analysisStatus = 'skipped';
            }
          } catch (err: any) {
            console.warn('[QA Batch] Timing scan fallback for', target.fileName, err);
            target.analysisStatus = 'error';
            target.analysisError = err?.message || 'Ошибка анализа';
          }
        }

        activeBatchScanPathRef.current = null;
        setBatchScanProgress(null);
      } else {
        for (const item of initialItems) {
          if (item.analysisStatus === 'pending') item.analysisStatus = 'skipped';
        }
      }

      setBatchItems(initialItems);
      setIsBatchModalOpen(true);
    },
    [currentEpisode, parsedCharacterAliases, participants, subLines]
  );

  /**
   * Batch upload Phase B: Persist learned global aliases, upload all confirmed tracks sequentially
   * against a single advancing episode snapshot, and update inline progress bars on each track row.
   */
  const commitBatchUpload = useCallback(
    async (itemsToUpload: BatchTrackItem[]) => {
      if (!currentEpisode) return;
      const ready = itemsToUpload.filter((i) => i.selected && i.matchedDubberId);
      if (ready.length === 0) {
        toast.warning('Выберите хотя бы один файл с указанным дабером');
        return;
      }

      setIsCommittingBatch(true);
      setIsBatchModalOpen(false);

      try {
        // 1. Save learned global aliases first (deduplicated per participant)
        const updatedParticipantsMap = new Map<string, Participant>();
        for (const p of participants) updatedParticipantsMap.set(p.id, p);

        let learnedAliasesCount = 0;
        for (const item of ready) {
          if (!item.rememberAlias || !item.aliasValue.trim()) continue;
          const p = updatedParticipantsMap.get(item.matchedDubberId);
          if (!p) continue;
          const nextAliases = mergeParticipantAlias(p.filenameAliases, item.aliasValue);
          if (nextAliases.length > (p.filenameAliases?.length || 0)) {
            const nextP: Participant = { ...p, filenameAliases: nextAliases };
            updatedParticipantsMap.set(p.id, nextP);
            learnedAliasesCount++;
          }
        }

        if (learnedAliasesCount > 0) {
          const allNext = Array.from(updatedParticipantsMap.values());
          for (const p of allNext) {
            const orig = participants.find((op) => op.id === p.id);
            if (orig && (orig.filenameAliases?.length || 0) !== (p.filenameAliases?.length || 0)) {
              try {
                await saveParticipant(p);
              } catch (aliasErr) {
                console.warn('[QA Batch] Failed to persist alias for', p.nickname, aliasErr);
              }
            }
          }
          setParticipants(allNext);
        }

        // 2. Mark queued progress bars inside every affected track row immediately
        const dubbersById = new Map<string, Participant>();
        for (const p of updatedParticipantsMap.values()) dubbersById.set(p.id, p);

        const itemTrackTargets = ready.map((item) => {
          const dubberNick = dubbersById.get(item.matchedDubberId)?.nickname || '';
          const trackId = resolveTrackRowIdForDubber(item.matchedDubberId, dubberNick, tracks);
          return { item, dubberNick, trackId };
        });

        for (const target of itemTrackTargets) {
          setTrackProgress(
            {
              trackId: target.trackId,
              fileName: target.item.fileName,
              stage: 'queued',
              label: 'В очереди загрузки…',
              percent: 5,
              isFix: target.item.isFix,
              updatedAt: Date.now(),
            },
            true
          );
        }

        // 3. Upload sequentially against an advancing episode snapshot so no uploads overwrite each other
        let workingEpisode: Episode = currentEpisode;
        let successCount = 0;
        let failCount = 0;

        for (const { item, dubberNick, trackId } of itemTrackTargets) {
          const res = await uploadSingleTrackFile({
            file: item.file,
            sourcePath: item.sourcePath,
            trackId,
            dubberId: item.matchedDubberId,
            nicknameHint: dubberNick,
            type: item.isFix ? 'FIXES' : 'DUBBER_FILE',
            precomputedAnalysis: item.precomputedAnalysis,
            episodeSnapshot: workingEpisode,
            deferRefresh: true,
          });

          if (res.success && res.updatedEpisode) {
            workingEpisode = res.updatedEpisode;
            successCount++;
          } else {
            failCount++;
          }
        }

        if (successCount > 0) {
          if (isStandaloneEpisodeClient(workingEpisode)) {
            await emitStandaloneEpisodeUpdate(workingEpisode, 'qa');
          } else {
            onRefresh();
          }
        }

        if (failCount === 0) {
          const aliasNote = learnedAliasesCount > 0 ? ` • запомнено алиасов: ${learnedAliasesCount}` : '';
          toast.success(`Загружено дорожек: ${successCount}${aliasNote}`);
        } else {
          toast.warning(`Загружено: ${successCount}, ошибок: ${failCount}`);
        }
      } finally {
        setIsCommittingBatch(false);
        setBatchItems([]);
      }
    },
    [currentEpisode, onRefresh, participants, setParticipants, setTrackProgress, tracks, uploadSingleTrackFile]
  );

  return {
    uploadProgressByTrack,
    batchScanProgress,
    batchItems,
    setBatchItems,
    isBatchModalOpen,
    setIsBatchModalOpen,
    isCommittingBatch,
    uploadSingleTrackFile,
    retryTrackUpload,
    dismissTrackProgress,
    prepareBatchUpload,
    commitBatchUpload,
    saveGlobalDubberAlias,
  };
}
