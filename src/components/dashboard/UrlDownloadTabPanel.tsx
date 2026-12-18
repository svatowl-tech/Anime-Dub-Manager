import React, { useEffect, useState, useRef } from 'react';
import {
  Search,
  Loader2,
  Download,
  AlertCircle,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { ipcSafe } from '../../lib/ipcSafe';

type DownloadMode = 'video_audio' | 'video_only' | 'audio_only';
type VideoContainer = 'mp4' | 'mkv' | 'webm';
type AudioFormat = 'wav' | 'flac' | 'mp3' | 'm4a' | 'opus';
type SubMode = 'ass' | 'srt' | 'embed';

interface MediaFormatInfo {
  format_id: string;
  ext: string;
  resolution: string;
  height: number | null;
  fps?: number | null;
  vcodec: string;
  acodec: string;
  filesize: number | null;
  format_note?: string;
}

interface MediaInfo {
  id: string;
  title: string;
  duration: number;
  thumbnail?: string;
  uploader?: string;
  webpage_url?: string;
  formats: MediaFormatInfo[];
  subtitles: Record<string, any>;
  automatic_captions: Record<string, any>;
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

interface UrlDownloadTabPanelProps {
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

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatFileSize(bytes: number | null): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  return `${Math.round(bytes / 1024)} КБ`;
}

const STAGE_LABELS: Record<string, string> = {
  starting: 'Запуск yt-dlp...',
  downloading: 'Загрузка медиапотока...',
  merging: 'Склейка видео и аудио...',
  extracting_audio: 'Извлечение аудиодорожки...',
  processing_subs: 'Конвертация субтитров...',
  postprocessing: 'Финализация файла...',
  completed: 'Готово',
  cancelled: 'Отменено',
  error: 'Ошибка',
};

export const UrlDownloadTabPanel: React.FC<UrlDownloadTabPanelProps> = ({
  selectedProject,
  currentEpisode,
  onRefresh,
  onDownloaded,
}) => {
  const [url, setUrl] = useState('');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [info, setInfo] = useState<MediaInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [mode, setMode] = useState<DownloadMode>('video_audio');
  const [heightPreset, setHeightPreset] = useState('best');
  const [formatId, setFormatId] = useState('');
  const [container, setContainer] = useState<VideoContainer>('mp4');
  const [audioFormat, setAudioFormat] = useState<AudioFormat>('wav');
  const [subLang, setSubLang] = useState('none');
  const [subMode, setSubMode] = useState<SubMode>('ass');
  const [includeAutoSubs, setIncludeAutoSubs] = useState(true);
  const [embedMetadata, setEmbedMetadata] = useState(false);

  const [activeJob, setActiveJob] = useState<DownloadProgressState | null>(null);
  const activeJobIdRef = useRef<string | null>(null);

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

  const handleAnalyze = async () => {
    const trimmed = url.trim();
    if (!trimmed) {
      toast.error('Вставьте ссылку на видео или плейлист');
      return;
    }
    setIsAnalyzing(true);
    setError(null);
    setInfo(null);
    setFormatId('');

    try {
      const res: MediaInfo = await ipcSafe.invoke('ytdlp-get-info', trimmed);
      setInfo(res);

      const langs = Array.from(
        new Set([
          ...Object.keys(res.subtitles || {}),
          ...Object.keys(res.automatic_captions || {}),
        ])
      );
      if (langs.includes('ru')) setSubLang('ru');
      else if (langs.includes('ja')) setSubLang('ja');
      else if (langs.includes('en')) setSubLang('en');
      else setSubLang('none');
    } catch (err: any) {
      setError(err?.message || 'Не удалось проанализировать ссылку');
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleDownload = async () => {
    const trimmed = url.trim();
    if (!trimmed) return;
    if (!selectedProject || !currentEpisode) {
      toast.error('Сначала выберите проект и серию');
      return;
    }

    const jobId = `ytdlp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    activeJobIdRef.current = jobId;
    setError(null);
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
      const baseFilename = `url_${Date.now()}`;

      const res = await ipcSafe.invoke('ytdlp-download', {
        url: trimmed,
        mode,
        formatId: formatId || undefined,
        heightPreset,
        container,
        audioFormat,
        subLang,
        subMode,
        includeAutoSubs,
        embedMetadata,
        targetDir,
        baseFilename,
        jobId,
      });

      if (res?.videoFile || res?.subFile) {
        const updatedEpisode = { ...currentEpisode };
        if (res.videoFile && mode !== 'audio_only') {
          updatedEpisode.rawPath = res.videoFile;
        }
        if (res.subFile) {
          updatedEpisode.subPath = res.subFile;
        }
        await ipcSafe.invoke('save-episode', updatedEpisode);
        toast.success('Загрузка завершена и сохранена в папку серии');
        onRefresh?.();
        onDownloaded?.();
      }
    } catch (err: any) {
      if (String(err?.message || '').toLowerCase().includes('отменена')) {
        toast.info('Загрузка отменена');
      } else {
        setError(err?.message || 'Ошибка скачивания по ссылке');
        toast.error(err?.message || 'Ошибка скачивания');
      }
    } finally {
      activeJobIdRef.current = null;
    }
  };

  const handleCancel = async () => {
    const jobId = activeJobIdRef.current;
    if (!jobId) return;
    try {
      await ipcSafe.invoke('ytdlp-cancel-download', jobId);
    } catch {
      // Ignore race
    }
  };

  const availableFormats = (info?.formats || [])
    .filter((f) => {
      if (mode === 'audio_only') return f.acodec !== 'none' && f.vcodec === 'none';
      return f.vcodec !== 'none';
    })
    .sort((a, b) => (b.height || 0) - (a.height || 0));

  const subLanguages = Array.from(
    new Set([
      ...Object.keys(info?.subtitles || {}),
      ...Object.keys(info?.automatic_captions || {}),
    ])
  ).sort();

  const isDownloading = activeJob?.status === 'running';

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleAnalyze();
          }}
          placeholder="https://... (YouTube, VK, Rutube, прямой HLS/MP4)"
          className="flex-1 min-w-0 px-3 py-2 bg-neutral-950 border border-neutral-800 rounded-lg text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-indigo-500"
        />
        <button
          type="button"
          onClick={() => void handleAnalyze()}
          disabled={isAnalyzing || isDownloading}
          className="px-4 py-2 bg-neutral-800 hover:bg-neutral-700 disabled:opacity-50 text-white text-sm font-medium rounded-lg transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
        >
          {isAnalyzing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
          Анализировать
        </button>
      </div>

      {info && (
        <div className="p-3 bg-neutral-950 border border-neutral-800 rounded-lg">
          <div className="text-sm font-medium text-neutral-100 line-clamp-2">{info.title}</div>
          <div className="text-xs text-neutral-500 mt-1 tabular-nums">
            {info.uploader || 'Источник'} · {formatDuration(info.duration)}
            {info.formats?.length ? ` · ${info.formats.length} форматов` : ''}
          </div>
        </div>
      )}

      {/* Download mode + VidBee format/container/subtitle options */}
      <div className="p-3.5 bg-neutral-950/50 border border-neutral-800 rounded-xl flex flex-col gap-3">
        <div className="flex items-center gap-1.5 border-b border-neutral-800/80 pb-2.5">
          {([
            ['video_audio', 'Видео + аудио'],
            ['video_only', 'Только видео'],
            ['audio_only', 'Только аудио'],
          ] as Array<[DownloadMode, string]>).map(([value, label]) => (
            <button
              key={value}
              type="button"
              disabled={isDownloading}
              onClick={() => {
                setMode(value);
                setFormatId('');
              }}
              className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                mode === value
                  ? 'bg-indigo-600 text-white'
                  : 'bg-neutral-900 text-neutral-400 hover:text-neutral-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          {mode !== 'audio_only' ? (
            <>
              <div>
                <label className="block text-[11px] text-neutral-400 mb-1">Качество</label>
                <select
                  value={formatId || heightPreset}
                  disabled={isDownloading}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (['best', '1080', '720', '480'].includes(val)) {
                      setHeightPreset(val);
                      setFormatId('');
                    } else {
                      setFormatId(val);
                    }
                  }}
                  className="w-full px-2.5 py-1.5 bg-neutral-900 border border-neutral-800 rounded-md text-neutral-200 focus:outline-none focus:border-indigo-500"
                >
                  <option value="best">Лучшее доступное (авто)</option>
                  <option value="1080">До 1080p</option>
                  <option value="720">До 720p</option>
                  <option value="480">До 480p</option>
                  {availableFormats.map((f) => (
                    <option key={f.format_id} value={f.format_id}>
                      {f.height ? `${f.height}p` : f.resolution || f.format_id} · {f.ext}
                      {f.acodec === 'none' && mode === 'video_audio' ? ' (+звук)' : ''}
                      {f.filesize ? ` · ${formatFileSize(f.filesize)}` : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-neutral-400 mb-1">Контейнер</label>
                <select
                  value={container}
                  disabled={isDownloading}
                  onChange={(e) => setContainer(e.target.value as VideoContainer)}
                  className="w-full px-2.5 py-1.5 bg-neutral-900 border border-neutral-800 rounded-md text-neutral-200 focus:outline-none focus:border-indigo-500"
                >
                  <option value="mp4">MP4 (совместимый)</option>
                  <option value="mkv">MKV (оригинальные дорожки)</option>
                  <option value="webm">WebM</option>
                </select>
              </div>
            </>
          ) : (
            <>
              <div>
                <label className="block text-[11px] text-neutral-400 mb-1">Аудиоформат</label>
                <select
                  value={audioFormat}
                  disabled={isDownloading}
                  onChange={(e) => setAudioFormat(e.target.value as AudioFormat)}
                  className="w-full px-2.5 py-1.5 bg-neutral-900 border border-neutral-800 rounded-md text-neutral-200 focus:outline-none focus:border-indigo-500"
                >
                  <option value="wav">WAV (без потерь, для монтажа)</option>
                  <option value="flac">FLAC (lossless)</option>
                  <option value="m4a">M4A (AAC)</option>
                  <option value="mp3">MP3</option>
                  <option value="opus">Opus</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-neutral-400 mb-1">Конкретный поток</label>
                <select
                  value={formatId}
                  disabled={isDownloading}
                  onChange={(e) => setFormatId(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-neutral-900 border border-neutral-800 rounded-md text-neutral-200 focus:outline-none focus:border-indigo-500"
                >
                  <option value="">Лучший аудиопоток (авто)</option>
                  {availableFormats.map((f) => (
                    <option key={f.format_id} value={f.format_id}>
                      {f.ext} · {f.format_note || f.format_id}
                      {f.filesize ? ` · ${formatFileSize(f.filesize)}` : ''}
                    </option>
                  ))}
                </select>
              </div>
            </>
          )}

          <div>
            <label className="block text-[11px] text-neutral-400 mb-1">Субтитры</label>
            <select
              value={subLang}
              disabled={isDownloading}
              onChange={(e) => setSubLang(e.target.value)}
              className="w-full px-2.5 py-1.5 bg-neutral-900 border border-neutral-800 rounded-md text-neutral-200 focus:outline-none focus:border-indigo-500"
            >
              <option value="none">Без субтитров</option>
              <option value="all">Все доступные</option>
              <option value="ru">Русский (ru)</option>
              <option value="ja">Японский (ja)</option>
              <option value="en">Английский (en)</option>
              {subLanguages
                .filter((l) => !['ru', 'ja', 'en'].includes(l))
                .map((l) => (
                  <option key={l} value={l}>
                    {l.toUpperCase()}
                  </option>
                ))}
            </select>
          </div>

          <div>
            <label className="block text-[11px] text-neutral-400 mb-1">Формат субтитров</label>
            <select
              value={subMode}
              disabled={isDownloading || subLang === 'none'}
              onChange={(e) => setSubMode(e.target.value as SubMode)}
              className="w-full px-2.5 py-1.5 bg-neutral-900 border border-neutral-800 rounded-md text-neutral-200 focus:outline-none focus:border-indigo-500 disabled:opacity-50"
            >
              <option value="ass">.ass (для DubStudio)</option>
              <option value="srt">.srt (внешний файл)</option>
              {mode !== 'audio_only' && <option value="embed">Встроить в видео</option>}
            </select>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-xs text-neutral-400 pt-1">
          <label className="inline-flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={includeAutoSubs}
              disabled={isDownloading || subLang === 'none'}
              onChange={(e) => setIncludeAutoSubs(e.target.checked)}
              className="rounded border-neutral-700 bg-neutral-900"
            />
            <span>Включать автосубтитры</span>
          </label>
          <label className="inline-flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={embedMetadata}
              disabled={isDownloading}
              onChange={(e) => setEmbedMetadata(e.target.checked)}
              className="rounded border-neutral-700 bg-neutral-900"
            />
            <span>Встроить метаданные</span>
          </label>
        </div>
      </div>

      {error && (
        <div className="px-3 py-2 bg-red-500/10 border border-red-500/20 rounded-lg text-xs text-red-300 flex items-start gap-2">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {activeJob && (
        <div className="p-3 bg-neutral-950 border border-neutral-800 rounded-lg flex flex-col gap-2">
          <div className="flex items-center justify-between text-xs">
            <span className="text-neutral-200 font-medium">
              {STAGE_LABELS[activeJob.stage || 'starting'] || activeJob.stage}
            </span>
            <div className="flex items-center gap-3 tabular-nums text-neutral-400">
              {activeJob.totalSize && <span>{activeJob.totalSize}</span>}
              {activeJob.speed && <span>{activeJob.speed}</span>}
              {activeJob.eta && <span>ETA {activeJob.eta}</span>}
              <span className="text-indigo-400 font-semibold">{activeJob.percent.toFixed(1)}%</span>
              {isDownloading && (
                <button
                  type="button"
                  onClick={() => void handleCancel()}
                  className="text-neutral-400 hover:text-red-400 transition-colors cursor-pointer"
                  title="Отменить"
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
        </div>
      )}

      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => void handleDownload()}
          disabled={!url.trim() || isDownloading}
          className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-sm font-medium rounded-lg transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
        >
          {isDownloading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
          {isDownloading ? 'Скачивание...' : 'Скачать в серию'}
        </button>
      </div>
    </div>
  );
};
