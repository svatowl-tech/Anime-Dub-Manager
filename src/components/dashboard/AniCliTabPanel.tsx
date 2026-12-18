import React, { useEffect, useState, useRef } from 'react';
import {
  Search,
  Loader2,
  Download,
  Settings2,
  ChevronDown,
  ChevronUp,
  ArrowLeft,
  AlertCircle,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { ipcSafe } from '../../lib/ipcSafe';

type AniCliMode = 'auto' | 'builtin' | 'external';

interface AniCliStatus {
  mode: AniCliMode;
  apiUrl: string;
  aniCliPath: string;
  external: {
    available: boolean;
    path: string | null;
    runner: string | null;
  };
}

interface AniCliShow {
  id: string;
  title: string;
  originalTitle?: string;
  nativeTitle?: string;
  thumbnail?: string;
  subEpisodesCount: number;
  source: 'builtin' | 'external';
}

interface AniCliEpisode {
  number: string;
  translationType: 'sub';
}

interface AniCliStream {
  provider: string;
  url: string;
  quality: string;
  isHls: boolean;
  headers?: Record<string, string>;
  subtitles?: Array<{ lang: string; url: string }>;
  translationType: 'sub';
  source: 'builtin' | 'external';
}

interface DownloadProgressState {
  jobId: string;
  status: string;
  percent: number;
  totalSize?: string;
  speed?: string;
  eta?: string;
  stage?: string;
  error?: string | null;
}

interface AniCliTabPanelProps {
  selectedProject?: any;
  currentEpisode?: any;
  onRefresh?: () => void;
  onDownloaded?: () => void;
}

function sanitizeFolderName(value: string): string {
  return String(value || 'Project')
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, '_')
    .replace(/\.+$/g, '')
    .trim() || 'Project';
}

const STAGE_LABELS: Record<string, string> = {
  starting: 'Подготовка...',
  downloading: 'Скачивание потока...',
  merging: 'Объединение дорожек...',
  extracting_audio: 'Извлечение аудио...',
  processing_subs: 'Обработка субтитров...',
  postprocessing: 'Финализация...',
  completed: 'Готово',
  cancelled: 'Отменено',
  error: 'Ошибка',
};

export const AniCliTabPanel: React.FC<AniCliTabPanelProps> = ({
  selectedProject,
  currentEpisode,
  onRefresh,
  onDownloaded,
}) => {
  const defaultQuery = selectedProject?.originalTitle || selectedProject?.title || '';
  const [query, setQuery] = useState(defaultQuery);
  const [status, setStatus] = useState<AniCliStatus | null>(null);
  const [mode, setMode] = useState<AniCliMode>('auto');
  const [apiUrl, setApiUrl] = useState('https://api.allanime.day/api');
  const [aniCliPath, setAniCliPath] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const [isSavingSettings, setIsSavingSettings] = useState(false);

  const [isSearching, setIsSearching] = useState(false);
  const [shows, setShows] = useState<AniCliShow[]>([]);
  const [warning, setWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [selectedShow, setSelectedShow] = useState<AniCliShow | null>(null);
  const [isLoadingEpisodes, setIsLoadingEpisodes] = useState(false);
  const [episodes, setEpisodes] = useState<AniCliEpisode[]>([]);

  const [selectedEpNum, setSelectedEpNum] = useState<string | null>(null);
  const [isLoadingStreams, setIsLoadingStreams] = useState(false);
  const [streams, setStreams] = useState<AniCliStream[]>([]);

  const [container, setContainer] = useState<'mp4' | 'mkv'>('mp4');
  const [subLang, setSubLang] = useState<'none' | 'en' | 'ja' | 'all'>('none');
  const [activeJob, setActiveJob] = useState<DownloadProgressState | null>(null);
  const activeJobIdRef = useRef<string | null>(null);

  useEffect(() => {
    let mounted = true;
    ipcSafe
      .invoke('anicli-get-status')
      .then((res: AniCliStatus) => {
        if (!mounted || !res) return;
        setStatus(res);
        setMode(res.mode || 'auto');
        if (res.apiUrl) setApiUrl(res.apiUrl);
        setAniCliPath(res.aniCliPath || '');
      })
      .catch(() => {
        // Non-fatal in web preview
      });
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    const onProgress = (_event: any, payload: DownloadProgressState) => {
      if (!payload || payload.jobId !== activeJobIdRef.current) return;
      setActiveJob(payload);
    };
    ipcSafe.on('ytdlp-download-progress', onProgress);
    return () => {
      ipcSafe.removeListener('ytdlp-download-progress', onProgress);
    };
  }, []);

  const handleSaveSettings = async (nextMode: AniCliMode = mode) => {
    setIsSavingSettings(true);
    try {
      const updated: AniCliStatus = await ipcSafe.invoke('anicli-save-settings', {
        mode: nextMode,
        apiUrl,
        aniCliPath,
      });
      setStatus(updated);
      setMode(updated.mode);
      toast.success('Настройки ani-cli сохранены');
    } catch (err: any) {
      toast.error(err?.message || 'Не удалось сохранить настройки ani-cli');
    } finally {
      setIsSavingSettings(false);
    }
  };

  const handleSearch = async () => {
    const trimmed = query.trim();
    if (!trimmed) {
      toast.error('Введите название аниме для поиска');
      return;
    }
    setIsSearching(true);
    setError(null);
    setWarning(null);
    setSelectedShow(null);
    setEpisodes([]);
    setSelectedEpNum(null);
    setStreams([]);

    try {
      const res = await ipcSafe.invoke('anicli-search', {
        query: trimmed,
        mode,
        apiUrl,
        aniCliPath,
      });
      setShows(Array.isArray(res?.items) ? res.items : []);
      setWarning(res?.warning || null);
    } catch (err: any) {
      setError(err?.message || 'Ошибка поиска через ani-cli');
      setShows([]);
    } finally {
      setIsSearching(false);
    }
  };

  const handleSelectShow = async (show: AniCliShow) => {
    setSelectedShow(show);
    setIsLoadingEpisodes(true);
    setError(null);
    setEpisodes([]);
    setSelectedEpNum(null);
    setStreams([]);

    try {
      const res = await ipcSafe.invoke('anicli-get-episodes', {
        showId: show.id,
        mode,
        apiUrl,
      });
      const list: AniCliEpisode[] = Array.isArray(res?.episodes) ? res.episodes : [];
      setEpisodes(list);

      const currentEpStr = currentEpisode?.number !== undefined ? String(currentEpisode.number) : '';
      const matched = list.find((ep) => ep.number === currentEpStr);
      if (matched) {
        void handleSelectEpisode(show, matched.number);
      }
    } catch (err: any) {
      setError(err?.message || 'Не удалось загрузить список серий');
    } finally {
      setIsLoadingEpisodes(false);
    }
  };

  const handleSelectEpisode = async (show: AniCliShow, epNumber: string) => {
    setSelectedEpNum(epNumber);
    setIsLoadingStreams(true);
    setError(null);
    setStreams([]);

    try {
      const res = await ipcSafe.invoke('anicli-get-streams', {
        showId: show.id,
        episodeNumber: epNumber,
        title: show.originalTitle || show.title,
        mode,
        apiUrl,
        aniCliPath,
      });
      setStreams(Array.isArray(res?.streams) ? res.streams : []);
      if (res?.warning) setWarning(res.warning);
    } catch (err: any) {
      setError(err?.message || 'Не удалось получить ссылки на поток');
    } finally {
      setIsLoadingStreams(false);
    }
  };

  const handleDownloadStream = async (stream: AniCliStream) => {
    if (!selectedProject || !currentEpisode) {
      toast.error('Сначала выберите проект и серию в рабочей области');
      return;
    }

    const jobId = `anicli-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    activeJobIdRef.current = jobId;
    setActiveJob({
      jobId,
      status: 'running',
      percent: 0,
      stage: 'starting',
    });

    try {
      const projectTitle = sanitizeFolderName(selectedProject.title || 'Project');
      const episodeFolder = sanitizeFolderName(`Episode_${currentEpisode.number}`);
      const targetDir = `${projectTitle}/${episodeFolder}`;
      const baseFilename = `anicli_ep${currentEpisode.number}_${Date.now()}`;

      const res = await ipcSafe.invoke('anicli-download-episode', {
        url: stream.url,
        headers: stream.headers,
        subtitles: stream.subtitles,
        targetDir,
        baseFilename,
        mode: 'video_audio',
        container,
        subLang,
        subMode: 'ass',
        jobId,
      });

      if (res?.videoFile || res?.subFile) {
        const updatedEpisode = { ...currentEpisode };
        if (res.videoFile) updatedEpisode.rawPath = res.videoFile;
        if (res.subFile) updatedEpisode.subPath = res.subFile;
        await ipcSafe.invoke('save-episode', updatedEpisode);
        toast.success('Видеопоток (sub) скачан и прикреплён к серии');
        onRefresh?.();
        onDownloaded?.();
      }
    } catch (err: any) {
      if (String(err?.message || '').toLowerCase().includes('отменена')) {
        toast.info('Загрузка отменена');
      } else {
        toast.error(err?.message || 'Ошибка при скачивании потока');
      }
    } finally {
      activeJobIdRef.current = null;
    }
  };

  const handleCancelDownload = async () => {
    const jobId = activeJobIdRef.current;
    if (!jobId) return;
    try {
      await ipcSafe.invoke('ytdlp-cancel-download', jobId);
    } catch {
      // Ignore cancellation race
    }
  };

  const isDownloading = activeJob?.status === 'running';

  return (
    <div className="flex flex-col gap-3">
      {/* Search + Mode bar */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleSearch();
            }}
            placeholder="Название аниме (английское или ромадзи)..."
            className="flex-1 min-w-0 px-3 py-2 bg-neutral-950 border border-neutral-800 rounded-lg text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-indigo-500"
          />
          <button
            type="button"
            onClick={() => void handleSearch()}
            disabled={isSearching}
            className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-sm font-medium rounded-lg transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {isSearching ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
            Поиск
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-400">
          <div className="flex items-center gap-2">
            <span>Режим:</span>
            <select
              value={mode}
              onChange={(e) => {
                const next = e.target.value as AniCliMode;
                setMode(next);
                void handleSaveSettings(next);
              }}
              className="px-2 py-1 bg-neutral-950 border border-neutral-800 rounded-md text-xs text-neutral-200 focus:outline-none focus:border-indigo-500 cursor-pointer"
            >
              <option value="auto">Авто (встроенный → внешний)</option>
              <option value="builtin">Встроенный (Node.js)</option>
              <option value="external">Внешний ani-cli</option>
            </select>
            <span className="text-neutral-600">·</span>
            <span className="text-neutral-300">Только оригинал (sub)</span>
            {status && (
              <>
                <span className="text-neutral-600">·</span>
                <span className={status.external.available ? 'text-emerald-400' : 'text-neutral-500'}>
                  {status.external.available ? 'CLI найден' : 'CLI не найден'}
                </span>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={() => setShowSettings((prev) => !prev)}
            className="inline-flex items-center gap-1 text-xs text-neutral-400 hover:text-neutral-200 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <Settings2 className="w-3.5 h-3.5" />
            Параметры
            {showSettings ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>
        </div>

        {showSettings && (
          <div className="p-3 bg-neutral-950 border border-neutral-800 rounded-lg flex flex-col gap-2.5 text-xs">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] text-neutral-400 mb-1">API URL (AllAnime)</label>
                <input
                  type="text"
                  value={apiUrl}
                  onChange={(e) => setApiUrl(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-neutral-900 border border-neutral-800 rounded-md text-xs text-white focus:outline-none focus:border-indigo-500"
                />
              </div>
              <div>
                <label className="block text-[11px] text-neutral-400 mb-1">Путь к бинарнику ani-cli (необязательно)</label>
                <input
                  type="text"
                  value={aniCliPath}
                  onChange={(e) => setAniCliPath(e.target.value)}
                  placeholder="Автопоиск в PATH (Windows Git Bash / POSIX)"
                  className="w-full px-2.5 py-1.5 bg-neutral-900 border border-neutral-800 rounded-md text-xs text-white placeholder-neutral-600 focus:outline-none focus:border-indigo-500"
                />
              </div>
            </div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-3 text-[11px] text-neutral-400">
                <label className="flex items-center gap-1.5">
                  <span>Контейнер:</span>
                  <select
                    value={container}
                    onChange={(e) => setContainer(e.target.value as 'mp4' | 'mkv')}
                    className="px-2 py-0.5 bg-neutral-900 border border-neutral-800 rounded text-neutral-200"
                  >
                    <option value="mp4">MP4</option>
                    <option value="mkv">MKV</option>
                  </select>
                </label>
                <label className="flex items-center gap-1.5">
                  <span>Субтитры:</span>
                  <select
                    value={subLang}
                    onChange={(e) => setSubLang(e.target.value as 'none' | 'en' | 'ja' | 'all')}
                    className="px-2 py-0.5 bg-neutral-900 border border-neutral-800 rounded text-neutral-200"
                  >
                    <option value="none">Не качать</option>
                    <option value="en">EN → .ass</option>
                    <option value="ja">JA → .ass</option>
                    <option value="all">Все → .ass</option>
                  </select>
                </label>
              </div>
              <button
                type="button"
                onClick={() => void handleSaveSettings()}
                disabled={isSavingSettings}
                className="px-3 py-1 bg-neutral-800 hover:bg-neutral-700 text-neutral-100 rounded-md text-xs font-medium cursor-pointer disabled:opacity-50"
              >
                {isSavingSettings ? 'Сохранение...' : 'Сохранить'}
              </button>
            </div>
          </div>
        )}
      </div>

      {warning && (
        <div className="px-3 py-2 bg-amber-500/10 border border-amber-500/20 rounded-lg text-xs text-amber-300 flex items-start gap-2">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{warning}</span>
        </div>
      )}

      {error && (
        <div className="px-3 py-2 bg-red-500/10 border border-red-500/20 rounded-lg text-xs text-red-300 flex items-start gap-2">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {/* Active download progress */}
      {activeJob && (
        <div className="p-3 bg-neutral-950 border border-neutral-800 rounded-lg flex flex-col gap-2">
          <div className="flex items-center justify-between text-xs">
            <span className="text-neutral-200 font-medium">
              {STAGE_LABELS[activeJob.stage || 'starting'] || activeJob.stage}
            </span>
            <div className="flex items-center gap-3 tabular-nums text-neutral-400">
              {activeJob.speed && <span>{activeJob.speed}</span>}
              {activeJob.eta && <span>ETA {activeJob.eta}</span>}
              <span className="text-indigo-400 font-semibold">{activeJob.percent.toFixed(1)}%</span>
              {isDownloading && (
                <button
                  type="button"
                  onClick={() => void handleCancelDownload()}
                  className="text-neutral-400 hover:text-red-400 transition-colors cursor-pointer"
                  title="Отменить загрузку"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
          <div className="w-full h-1.5 bg-neutral-800 rounded-full overflow-hidden">
            <div
              className="h-full bg-indigo-500 transition-all duration-200"
              style={{ width: `${Math.min(100, Math.max(0, activeJob.percent))}%` }}
            />
          </div>
          {activeJob.error && (
            <div className="text-[11px] text-red-400">{activeJob.error}</div>
          )}
        </div>
      )}

      {/* Main results area */}
      <div className="border border-neutral-800 rounded-xl bg-neutral-950/30 min-h-[240px] flex flex-col">
        {!selectedShow ? (
          isSearching ? (
            <div className="flex-1 flex flex-col items-center justify-center py-10 gap-2 text-xs text-neutral-400">
              <Loader2 className="w-6 h-6 animate-spin text-indigo-400" />
              <span>Поиск релизов sub через ani-cli...</span>
            </div>
          ) : shows.length > 0 ? (
            <div className="divide-y divide-neutral-800/75">
              {shows.map((show) => (
                <button
                  key={show.id}
                  type="button"
                  onClick={() => void handleSelectShow(show)}
                  className="w-full text-left p-3 hover:bg-neutral-900/60 transition-colors flex items-center justify-between gap-3 cursor-pointer"
                >
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-neutral-100 truncate">{show.title}</div>
                    <div className="text-xs text-neutral-500 mt-0.5 tabular-nums flex items-center gap-1.5 flex-wrap">
                      <span>{show.source === 'external' ? 'внешний ani-cli' : 'AllAnime'}</span>
                      <span>·</span>
                      <span>{show.subEpisodesCount > 0 ? `${show.subEpisodesCount} серий sub` : 'прямой запрос'}</span>
                      {show.nativeTitle && (
                        <>
                          <span>·</span>
                          <span className="truncate max-w-[180px]">{show.nativeTitle}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <span className="text-xs text-indigo-400 shrink-0 whitespace-nowrap">Выбрать →</span>
                </button>
              ))}
            </div>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center py-12 text-center text-xs text-neutral-500 px-4">
              <span>Введите название тайтла и нажмите «Поиск».</span>
              <span className="text-neutral-600 mt-1">Отображаются только оригинальные серии с японской дорожкой (sub).</span>
            </div>
          )
        ) : (
          <div className="p-3 flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-neutral-800">
              <button
                type="button"
                onClick={() => {
                  setSelectedShow(null);
                  setEpisodes([]);
                  setSelectedEpNum(null);
                  setStreams([]);
                }}
                className="inline-flex items-center gap-1 text-xs text-neutral-400 hover:text-white cursor-pointer whitespace-nowrap shrink-0"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                К результатам
              </button>
              <span className="text-xs font-medium text-neutral-200 truncate">{selectedShow.title}</span>
            </div>

            {isLoadingEpisodes ? (
              <div className="py-8 flex items-center justify-center gap-2 text-xs text-neutral-400">
                <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
                Загрузка списка серий sub...
              </div>
            ) : (
              <div>
                <div className="text-[11px] text-neutral-400 mb-2 tabular-nums">
                  Серии (sub): {episodes.length}
                  {currentEpisode?.number !== undefined ? ` · Текущая: #${currentEpisode.number}` : ''}
                </div>
                <div className="grid grid-cols-6 sm:grid-cols-10 gap-1.5 max-h-36 overflow-y-auto pr-1">
                  {episodes.map((ep) => {
                    const isSelected = selectedEpNum === ep.number;
                    const isCurrent = String(currentEpisode?.number ?? '') === ep.number;
                    return (
                      <button
                        key={ep.number}
                        type="button"
                        onClick={() => void handleSelectEpisode(selectedShow, ep.number)}
                        className={`px-2 py-1.5 rounded-md text-xs font-medium tabular-nums transition-colors cursor-pointer border ${
                          isSelected
                            ? 'bg-indigo-600 border-indigo-500 text-white'
                            : isCurrent
                              ? 'bg-neutral-800 border-indigo-500/60 text-indigo-300 hover:bg-neutral-700'
                              : 'bg-neutral-900 border-neutral-800 text-neutral-300 hover:bg-neutral-800'
                        }`}
                      >
                        {ep.number}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {selectedEpNum && (
              <div className="pt-2 border-t border-neutral-800">
                <div className="text-[11px] text-neutral-400 mb-2 tabular-nums">
                  Зеркала для серии #{selectedEpNum} (sub)
                </div>
                {isLoadingStreams ? (
                  <div className="py-5 flex items-center justify-center gap-2 text-xs text-neutral-400">
                    <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
                    Поиск доступных потоков...
                  </div>
                ) : streams.length > 0 ? (
                  <div className="divide-y divide-neutral-800/70">
                    {streams.map((stream, idx) => (
                      <div key={`${stream.url}-${idx}`} className="py-2.5 flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-neutral-100 truncate">{stream.provider}</div>
                          <div className="text-[11px] text-neutral-500 tabular-nums mt-0.5">
                            {stream.quality} · {stream.isHls ? 'HLS' : 'MP4'} · {stream.source === 'external' ? 'внешний CLI' : 'встроенный'}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={isDownloading}
                          onClick={() => void handleDownloadStream(stream)}
                          className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-medium rounded-md flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" />
                          Скачать в серию
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="py-4 text-center text-xs text-neutral-500">
                    Нет доступных зеркал sub для этой серии.
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
