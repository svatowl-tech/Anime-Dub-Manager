import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Clock,
  FileAudio,
  FileText,
  FileVideo,
  FolderOpen,
  History,
  Image as ImageIcon,
  Loader2,
  MousePointerClick,
  Trash2,
  UploadCloud,
  X
} from 'lucide-react';
import { toast } from 'sonner';
import {
  Episode,
  ParsedTrackCandidate,
  Participant,
  StandaloneSessionRecord,
  StandaloneTabMode
} from '../types';
import { getParticipants } from '../services/dbService';
import { isWeb } from '../lib/ipcSafe';
import {
  classifyFileKind,
  ingestStandaloneFiles,
  IngestStandaloneResult,
  StandaloneUploadProgress
} from '../lib/standalone/standaloneUploadService';
import {
  parseSubtitleActorsFromText,
  parseTrackFilename
} from '../lib/standalone/trackFilenameParser';
import {
  buildStandaloneEpisodeFromIngest,
  deleteStandaloneSession,
  listStandaloneSessions,
  saveStandaloneSession
} from '../lib/standalone/standaloneSessionManager';
import { TrackMappingPreviewTable } from './standalone/TrackMappingPreviewTable';

interface StandaloneMediaSelectorProps {
  mode: StandaloneTabMode;
  title: string;
  onApply: (episode: Episode) => void;
  pendingFiles?: File[] | null;
  onConsumePendingFiles?: () => void;
  onOpenBlank?: () => void;
}

const MODE_CONFIG: Record<
  StandaloneTabMode,
  {
    subtitle: string;
    accept: string;
    hintAudio?: boolean;
    hintVideo?: boolean;
    hintSubs?: boolean;
    hintImages?: boolean;
    reviewTracksBeforeLaunch?: boolean;
  }
> = {
  mixing: {
    subtitle: 'Перетащите аудиодорожки дабберов (и при желании видео/субтитры) — откроется конвейер сведения без создания проекта',
    accept: '.wav,.flac,.mp3,.ogg,.m4a,.aac,.mp4,.mkv,.mov,.avi,.webm,.ass,.srt,.vtt',
    hintAudio: true,
    hintVideo: true,
    hintSubs: true,
    reviewTracksBeforeLaunch: false
  },
  cover: {
    subtitle: 'Перетащите фон (картинку), логотип или видеофайл для извлечения кадра',
    accept: '.png,.jpg,.jpeg,.webp,.mp4,.mkv,.mov,.avi,.webm',
    hintImages: true,
    hintVideo: true,
    reviewTracksBeforeLaunch: false
  },
  timing: {
    subtitle: 'Перетащите видео, субтитры и аудиодорожки — имена дабберов и персонажей распознаются автоматически',
    accept: '.mp4,.mkv,.mov,.avi,.webm,.ass,.srt,.vtt,.wav,.flac,.mp3,.ogg,.m4a,.aac',
    hintVideo: true,
    hintSubs: true,
    hintAudio: true,
    reviewTracksBeforeLaunch: true
  },
  qa: {
    subtitle: 'Перетащите субтитры, дорожки дабберов и видео для быстрой QA-проверки',
    accept: '.ass,.srt,.vtt,.wav,.flac,.mp3,.ogg,.m4a,.aac,.mp4,.mkv,.mov,.webm',
    hintSubs: true,
    hintAudio: true,
    hintVideo: true,
    reviewTracksBeforeLaunch: true
  },
  subtitles: {
    subtitle: 'Перетащите файл субтитров (.ass / .srt) и при необходимости видеофайл',
    accept: '.ass,.srt,.vtt,.ssa,.mp4,.mkv,.mov,.avi,.webm',
    hintSubs: true,
    hintVideo: true,
    reviewTracksBeforeLaunch: false
  },
  'video-editor': {
    subtitle: 'Перетащите видеофайл, субтитры и изображения для быстрой нарезки и пересчета тайминга',
    accept: '.mp4,.mkv,.mov,.avi,.webm,.ass,.srt,.vtt,.png,.jpg,.jpeg,.webp',
    hintVideo: true,
    hintSubs: true,
    hintImages: true,
    reviewTracksBeforeLaunch: false
  }
};

const MODE_LABELS: Record<StandaloneTabMode, string> = {
  mixing: 'Сведение',
  cover: 'Обложка',
  timing: 'Тайминг',
  qa: 'QA-проверка',
  subtitles: 'Субтитры',
  'video-editor': 'Редактор видео'
};

export default function StandaloneMediaSelector({
  mode,
  title,
  onApply,
  pendingFiles,
  onConsumePendingFiles,
  onOpenBlank
}: StandaloneMediaSelectorProps) {
  const cfg = MODE_CONFIG[mode];
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const [isDragOver, setIsDragOver] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<StandaloneUploadProgress | null>(null);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [recentSessions, setRecentSessions] = useState<StandaloneSessionRecord[]>([]);

  // For QA & Timing track mapping preview step
  const [stagedIngest, setStagedIngest] = useState<IngestStandaloneResult | null>(null);
  const [parsedTracks, setParsedTracks] = useState<ParsedTrackCandidate[]>([]);
  const [subtitleCharacters, setSubtitleCharacters] = useState<string[]>([]);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    getParticipants().then(setParticipants).catch(() => {});
    listStandaloneSessions().then(setRecentSessions).catch(() => {});
  }, []);

  const launchEpisode = useCallback(
    async (ingest: IngestStandaloneResult, reviewedTracks?: ParsedTrackCandidate[]) => {
      const episode = buildStandaloneEpisodeFromIngest({
        mode,
        ingest,
        parsedTracks: reviewedTracks,
        participants
      });
      await saveStandaloneSession(episode, mode);
      onApply(episode);
    },
    [mode, onApply, participants]
  );

  const processFiles = useCallback(
    async (files: File[], appendToExisting = false) => {
      const supported = files.filter((f) => classifyFileKind(f.name) !== 'unknown');
      if (supported.length === 0) {
        toast.error('Поддерживаются видео, аудио, субтитры (.ass/.srt) и изображения');
        return;
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;
      setIsUploading(true);
      setUploadProgress({
        fileIndex: 1,
        totalFiles: supported.length,
        fileName: supported[0].name,
        percent: 0,
        loadedBytes: 0,
        totalBytes: supported[0].size
      });

      try {
        const ingest = await ingestStandaloneFiles(supported, {
          sessionId: appendToExisting && stagedIngest ? stagedIngest.sessionId : undefined,
          existingSessionDir: appendToExisting && stagedIngest?.sessionDir
            ? `_standalone_sessions/${stagedIngest.sessionId}`
            : undefined,
          onProgress: setUploadProgress,
          signal: controller.signal
        });

        const mergedIngest: IngestStandaloneResult =
          appendToExisting && stagedIngest
            ? {
                ...stagedIngest,
                files: [
                  ...stagedIngest.files,
                  ...ingest.files.filter((nf) => !stagedIngest.files.some((ef) => ef.path === nf.path))
                ],
                subtitleTextSample: ingest.subtitleTextSample || stagedIngest.subtitleTextSample
              }
            : ingest;

        const subChars = mergedIngest.subtitleTextSample
          ? parseSubtitleActorsFromText(mergedIngest.subtitleTextSample)
          : subtitleCharacters;
        if (subChars.length > 0) setSubtitleCharacters(subChars);

        const audioFiles = mergedIngest.files.filter((f) => f.kind === 'audio');

        if (cfg.reviewTracksBeforeLaunch && audioFiles.length > 0) {
          const candidates = audioFiles.map((af) => {
            const existing = parsedTracks.find((pt) => pt.path === af.path);
            if (existing) return existing;
            return parseTrackFilename(
              { id: af.id, name: af.name, path: af.path, size: af.size },
              { subtitleCharacters: subChars, participants }
            );
          });
          setStagedIngest(mergedIngest);
          setParsedTracks(candidates);
          toast.success(`Распознано дорожек: ${candidates.length}`);
          return;
        }

        await launchEpisode(mergedIngest);
      } catch (err: any) {
        if (err?.name === 'AbortError') {
          toast.info('Загрузка отменена');
        } else {
          toast.error(err?.message || 'Не удалось загрузить файлы');
        }
      } finally {
        setIsUploading(false);
        setUploadProgress(null);
        abortControllerRef.current = null;
      }
    },
    [cfg.reviewTracksBeforeLaunch, launchEpisode, parsedTracks, participants, stagedIngest, subtitleCharacters]
  );

  // Consume externally dropped files (e.g. from conflict modal or global tab drop)
  useEffect(() => {
    if (pendingFiles && pendingFiles.length > 0) {
      const snapshot = [...pendingFiles];
      onConsumePendingFiles?.();
      void processFiles(snapshot, false);
    }
  }, [pendingFiles, onConsumePendingFiles, processFiles]);

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
    const list = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
    if (list.length > 0) {
      void processFiles(list, false);
    }
  };

  const handleResumeSession = (session: StandaloneSessionRecord) => {
    const ep: Episode = {
      ...session.episode,
      standaloneMode: mode
    };
    onApply(ep);
  };

  const handleDeleteSession = async (sessionId: string) => {
    try {
      const updated = await deleteStandaloneSession(sessionId);
      setRecentSessions(updated);
      setConfirmDeleteId(null);
      toast.success('Быстрая сессия удалена');
    } catch (e: any) {
      toast.error(e?.message || 'Ошибка удаления сессии');
    }
  };

  const orderedRecent = useMemo(() => {
    return [...recentSessions].sort((a, b) => {
      if (a.mode === mode && b.mode !== mode) return -1;
      if (b.mode === mode && a.mode !== mode) return 1;
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    });
  }, [recentSessions, mode]);

  if (stagedIngest && parsedTracks.length > 0) {
    return (
      <TrackMappingPreviewTable
        tracks={parsedTracks}
        subtitleCharacters={subtitleCharacters}
        modeLabel={MODE_LABELS[mode]}
        onChangeTracks={setParsedTracks}
        onAddMoreFiles={(files) => void processFiles(files, true)}
        onConfirm={() => void launchEpisode(stagedIngest, parsedTracks)}
        onBack={() => {
          setStagedIngest(null);
          setParsedTracks([]);
        }}
      />
    );
  }

  return (
    <div
      className="h-full min-h-0 overflow-y-auto p-4 sm:p-6 md:p-8 flex flex-col items-center"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          setIsDragOver(false);
        }
      }}
      onDrop={handleDrop}
    >
      <div className="w-full max-w-3xl my-auto space-y-6">
        {/* Title */}
        <div className="text-center space-y-2">
          <h2 className="text-2xl font-bold text-white tracking-tight">{title}</h2>
          <p className="text-sm text-neutral-400 max-w-xl mx-auto">{cfg.subtitle}</p>
        </div>

        {/* Main Dropzone */}
        <div
          onClick={() => !isUploading && fileInputRef.current?.click()}
          className={`relative rounded-2xl border-2 border-dashed p-8 sm:p-10 text-center transition-all cursor-pointer ${
            isDragOver
              ? 'border-blue-500 bg-blue-950/20 scale-[1.01]'
              : 'border-neutral-700 bg-neutral-900/70 hover:border-blue-500/70 hover:bg-neutral-900'
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={cfg.accept}
            className="hidden"
            onChange={(e) => {
              const list = e.target.files ? Array.from(e.target.files) : [];
              if (list.length > 0) void processFiles(list, false);
              e.target.value = '';
            }}
          />

          {isUploading && uploadProgress ? (
            <div className="space-y-4 max-w-md mx-auto" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-center gap-2 text-blue-400 font-semibold text-sm">
                <Loader2 className="w-5 h-5 animate-spin" />
                <span>
                  {isWeb ? 'Загрузка на сервер' : 'Подготовка файлов'} ({uploadProgress.fileIndex}/{uploadProgress.totalFiles})
                </span>
              </div>
              <div className="text-xs font-mono text-neutral-300 truncate">{uploadProgress.fileName}</div>
              <div className="w-full h-2 rounded-full bg-neutral-800 overflow-hidden">
                <div
                  className="h-full bg-blue-500 transition-all duration-150"
                  style={{ width: `${uploadProgress.percent}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-xs text-neutral-400 tabular-nums">
                <span>{uploadProgress.percent}%</span>
                <button
                  type="button"
                  onClick={() => abortControllerRef.current?.abort()}
                  className="text-red-400 hover:text-red-300 font-medium flex items-center gap-1"
                >
                  <X className="w-3.5 h-3.5" />
                  Отменить
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="w-14 h-14 mx-auto rounded-2xl bg-neutral-800 border border-neutral-700 flex items-center justify-center">
                <UploadCloud className={`w-7 h-7 ${isDragOver ? 'text-blue-400' : 'text-neutral-300'}`} />
              </div>
              <div>
                <div className="text-base font-semibold text-white">
                  Перетащите файлы сюда или нажмите для выбора
                </div>
                <div className="text-xs text-neutral-500 mt-1">
                  {isWeb
                    ? 'Файлы загрузятся в изолированную сессию на сервере с кнопкой скачивания результата'
                    : 'Папки обработки сохранятся прямо рядом с исходными файлами без создания проекта'}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {cfg.hintAudio && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-neutral-800/80 border border-neutral-700/70 text-xs text-neutral-300">
                    <FileAudio className="w-3.5 h-3.5 text-blue-400" />
                    Аудиодорожки
                  </span>
                )}
                {cfg.hintVideo && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-neutral-800/80 border border-neutral-700/70 text-xs text-neutral-300">
                    <FileVideo className="w-3.5 h-3.5 text-purple-400" />
                    Видео
                  </span>
                )}
                {cfg.hintSubs && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-neutral-800/80 border border-neutral-700/70 text-xs text-neutral-300">
                    <FileText className="w-3.5 h-3.5 text-emerald-400" />
                    Субтитры (.ass / .srt)
                  </span>
                )}
                {cfg.hintImages && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-neutral-800/80 border border-neutral-700/70 text-xs text-neutral-300">
                    <ImageIcon className="w-3.5 h-3.5 text-pink-400" />
                    Изображения
                  </span>
                )}
              </div>

              <div className="pt-2 flex flex-wrap items-center justify-center gap-3">
                <span className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold shadow-lg transition-colors">
                  <MousePointerClick className="w-4 h-4" />
                  Выбрать файлы
                </span>
                {mode === 'cover' && onOpenBlank && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenBlank();
                    }}
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-200 text-sm font-medium transition-colors"
                  >
                    Открыть пустой редактор
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Recent Standalone Sessions */}
        {orderedRecent.length > 0 && (
          <div className="bg-neutral-900/70 border border-neutral-800 rounded-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-neutral-800 flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-neutral-300 uppercase tracking-wider">
                <History className="w-4 h-4 text-blue-400" />
                <span>Последние быстрые сессии ({orderedRecent.length})</span>
              </div>
            </div>
            <div className="divide-y divide-neutral-800/70 max-h-60 overflow-y-auto">
              {orderedRecent.slice(0, 10).map((session) => (
                <div
                  key={session.id}
                  className="px-4 py-2.5 flex items-center justify-between gap-3 hover:bg-neutral-800/40 transition-colors"
                >
                  <button
                    type="button"
                    onClick={() => handleResumeSession(session)}
                    className="flex-1 min-w-0 text-left flex items-center gap-3"
                  >
                    <FolderOpen className="w-4 h-4 text-neutral-400 shrink-0" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-white truncate">{session.title}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-neutral-800 border border-neutral-700 text-neutral-300 shrink-0">
                          {MODE_LABELS[session.mode] || session.mode}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 text-[11px] text-neutral-500 mt-0.5 truncate tabular-nums">
                        <Clock className="w-3 h-3 shrink-0" />
                        <span>{new Date(session.updatedAt).toLocaleString('ru-RU')}</span>
                        {session.sourceDir && !isWeb && (
                          <span className="truncate font-mono">• {session.sourceDir}</span>
                        )}
                      </div>
                    </div>
                  </button>

                  {confirmDeleteId === session.id ? (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleDeleteSession(session.id)}
                        className="px-2 py-1 rounded bg-red-600 hover:bg-red-500 text-[11px] font-semibold text-white"
                      >
                        Удалить
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="px-2 py-1 rounded bg-neutral-800 text-[11px] text-neutral-300"
                      >
                        Отмена
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(session.id)}
                      className="p-1.5 rounded-lg text-neutral-500 hover:text-red-400 hover:bg-neutral-800 shrink-0 transition-colors"
                      title={
                        session.isServerSession
                          ? 'Удалить сессию и очистить временные файлы на сервере'
                          : 'Удалить из списка недавних сессий'
                      }
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
