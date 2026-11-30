import React, { useEffect, useState, useCallback } from 'react';
import {
  X,
  Download,
  Archive,
  FolderOpen,
  RefreshCw,
  Film,
  FileAudio,
  FileText,
  Image as ImageIcon,
  FileSpreadsheet,
  File
} from 'lucide-react';
import { toast } from 'sonner';
import { Episode, StandaloneOutputFile } from '../../types';
import { isWeb, ipcSafe } from '../../lib/ipcSafe';
import {
  listStandaloneOutputs,
  triggerBrowserFileDownload,
  exportStandaloneResults
} from '../../lib/standalone/standaloneSessionManager';

interface StandaloneOutputsDrawerProps {
  isOpen: boolean;
  episode: Episode | null;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 Б';
  const units = ['Б', 'КБ', 'МБ', 'ГБ'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

const CATEGORY_LABELS: Record<StandaloneOutputFile['category'], string> = {
  final_video: 'Финальное видео',
  cover: 'Обложка',
  subtitles: 'Субтитры',
  report: 'Отчет / Тайминг',
  step_audio: 'Аудио обработки',
  video: 'Видео',
  source: 'Исходник',
  other: 'Файл'
};

export const StandaloneOutputsDrawer: React.FC<StandaloneOutputsDrawerProps> = ({
  isOpen,
  episode,
  onClose
}) => {
  const [files, setFiles] = useState<StandaloneOutputFile[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [showSources, setShowSources] = useState(false);

  const refreshFiles = useCallback(async () => {
    if (!episode) return;
    setIsLoading(true);
    try {
      const result = await listStandaloneOutputs(episode);
      setFiles(result);
    } finally {
      setIsLoading(false);
    }
  }, [episode]);

  useEffect(() => {
    if (isOpen) {
      refreshFiles();
    }
  }, [isOpen, refreshFiles]);

  if (!isOpen || !episode) return null;

  const visibleFiles = showSources ? files : files.filter((f) => f.category !== 'source');
  const exportableCount = visibleFiles.length;

  const handleDownloadSingle = async (file: StandaloneOutputFile) => {
    if (!isWeb && window.electronAPI) {
      try {
        await ipcSafe.invoke('standalone-export-desktop', {
          paths: [file.path],
          defaultDir: episode.standaloneWorkingDir || episode.standaloneSourceDir,
          asZip: false
        });
        toast.success(`Файл «${file.name}» сохранен`);
      } catch (e: any) {
        toast.error(e?.message || 'Ошибка сохранения файла');
      }
      return;
    }
    triggerBrowserFileDownload(file.path);
  };

  const handleExportAll = async (asZip: boolean) => {
    try {
      const res: any = await exportStandaloneResults({
        episode,
        files: visibleFiles,
        asZip
      });
      if (!res?.canceled) {
        toast.success(
          asZip ? 'Архив результатов подготовлен' : `Сохранено файлов: ${res?.copiedCount || exportableCount}`
        );
      }
    } catch (e: any) {
      toast.error(e?.message || 'Ошибка выгрузки результатов');
    }
  };

  const handleOpenFolder = async () => {
    const dir = episode.standaloneWorkingDir || episode.standaloneSourceDir || episode.standaloneDir;
    if (!dir) return;
    try {
      await ipcSafe.invoke('standalone-open-folder', { dirPath: dir });
    } catch (e: any) {
      toast.error(e?.message || 'Не удалось открыть папку');
    }
  };

  const renderIcon = (cat: StandaloneOutputFile['category']) => {
    switch (cat) {
      case 'final_video':
      case 'video':
        return <Film className="w-4 h-4 text-purple-400 shrink-0" />;
      case 'step_audio':
      case 'source':
        return <FileAudio className="w-4 h-4 text-blue-400 shrink-0" />;
      case 'subtitles':
        return <FileText className="w-4 h-4 text-emerald-400 shrink-0" />;
      case 'cover':
        return <ImageIcon className="w-4 h-4 text-pink-400 shrink-0" />;
      case 'report':
        return <FileSpreadsheet className="w-4 h-4 text-amber-400 shrink-0" />;
      default:
        return <File className="w-4 h-4 text-neutral-400 shrink-0" />;
    }
  };

  return (
    <div className="fixed inset-0 z-[90] bg-black/70 backdrop-blur-sm flex justify-end">
      <div className="w-full max-w-lg h-full bg-neutral-900 border-l border-neutral-800 flex flex-col shadow-2xl">
        <div className="px-5 py-4 border-b border-neutral-800 flex items-center justify-between shrink-0">
          <div className="min-w-0">
            <h3 className="text-base font-bold text-white">Результаты обработки</h3>
            <p className="text-xs text-neutral-400 truncate mt-0.5" title={episode.standaloneWorkingDir || episode.standaloneSourceDir}>
              {episode.standaloneWorkingDir || episode.standaloneSourceDir || 'Серверная сессия'}
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={refreshFiles}
              disabled={isLoading}
              className="p-2 rounded-lg text-neutral-400 hover:text-white hover:bg-neutral-800 transition-colors"
              title="Обновить список файлов"
            >
              <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-lg text-neutral-400 hover:text-white hover:bg-neutral-800 transition-colors"
              aria-label="Закрыть"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="px-5 py-3 border-b border-neutral-800/80 flex flex-wrap items-center justify-between gap-2 bg-neutral-950/60 shrink-0">
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => handleExportAll(true)}
              disabled={exportableCount === 0}
              className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-xs font-semibold text-white flex items-center gap-1.5 transition-colors"
            >
              <Archive className="w-3.5 h-3.5" />
              <span>Скачать всё (ZIP)</span>
            </button>
            {!isWeb && window.electronAPI && (
              <>
                <button
                  type="button"
                  onClick={() => handleExportAll(false)}
                  disabled={exportableCount === 0}
                  className="px-3 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 disabled:opacity-40 border border-neutral-700 text-xs font-medium text-neutral-200 flex items-center gap-1.5 transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>В папку...</span>
                </button>
                <button
                  type="button"
                  onClick={handleOpenFolder}
                  className="px-3 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-xs font-medium text-neutral-200 flex items-center gap-1.5 transition-colors"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
                  <span>Открыть папку</span>
                </button>
              </>
            )}
          </div>

          <label className="flex items-center gap-1.5 text-xs text-neutral-400 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={showSources}
              onChange={(e) => setShowSources(e.target.checked)}
              className="rounded border-neutral-700 bg-neutral-900 text-blue-500"
            />
            <span>Исходники</span>
          </label>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-2">
          {isLoading && visibleFiles.length === 0 ? (
            <div className="text-center py-12 text-sm text-neutral-500">Сканирование файлов...</div>
          ) : visibleFiles.length === 0 ? (
            <div className="text-center py-12 space-y-2">
              <p className="text-sm text-neutral-400">Готовых выходных файлов пока нет.</p>
              <p className="text-xs text-neutral-500">
                Запустите обработку на вкладке, затем нажмите «Обновить» или «Выгрузить результаты».
              </p>
            </div>
          ) : (
            visibleFiles.map((file) => (
              <div
                key={file.path}
                className="flex items-center justify-between gap-3 p-3 rounded-xl bg-neutral-950 border border-neutral-800 hover:border-neutral-700 transition-colors"
              >
                <div className="flex items-center gap-3 min-w-0">
                  {renderIcon(file.category)}
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-neutral-100 truncate" title={file.path}>
                      {file.name}
                    </div>
                    <div className="flex items-center gap-2 text-[11px] text-neutral-500 mt-0.5 tabular-nums">
                      <span>{CATEGORY_LABELS[file.category]}</span>
                      <span>•</span>
                      <span>{formatBytes(file.size)}</span>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => handleDownloadSingle(file)}
                  className="px-2.5 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-xs font-medium text-neutral-200 flex items-center gap-1.5 shrink-0 transition-colors"
                  title="Сохранить / скачать файл"
                >
                  <Download className="w-3.5 h-3.5 text-blue-400" />
                  <span>{isWeb ? 'Скачать' : 'Сохранить'}</span>
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
