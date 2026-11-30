import React, { useRef, useState } from 'react';
import { Download, FolderOpen, Plus, X, Zap } from 'lucide-react';
import { Episode, StandaloneTabMode } from '../../types';
import { ipcSafe, isWeb } from '../../lib/ipcSafe';
import { StandaloneOutputsDrawer } from './StandaloneOutputsDrawer';

interface StandaloneSessionBarProps {
  episode: Episode;
  mode: StandaloneTabMode;
  onAddFiles: (files: File[]) => void;
  onCloseSession: () => void;
}

const MODE_BADGES: Record<StandaloneTabMode, string> = {
  mixing: 'Сведение видео',
  cover: 'Обложка серии',
  timing: 'Тайминг видео',
  qa: 'QA-проверка',
  subtitles: 'Субтитры (ASS)',
  'video-editor': 'Редактор видео'
};

export const StandaloneSessionBar: React.FC<StandaloneSessionBarProps> = ({
  episode,
  mode,
  onAddFiles,
  onCloseSession
}) => {
  const [isOutputsOpen, setIsOutputsOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const trackCount = episode.uploads?.length || 0;
  const folderHint = episode.standaloneWorkingDir || episode.standaloneSourceDir || 'Серверная сессия';

  const handleOpenFolder = async () => {
    const dir = episode.standaloneWorkingDir || episode.standaloneSourceDir;
    if (!dir) return;
    try {
      await ipcSafe.invoke('standalone-open-folder', { dirPath: dir });
    } catch {}
  };

  return (
    <>
      <div className="shrink-0 bg-neutral-900/95 border-b border-neutral-800 px-3 sm:px-4 py-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-600/15 border border-blue-500/30 text-blue-300 text-[11px] font-semibold shrink-0">
            <Zap className="w-3 h-3" />
            Быстрый режим
          </span>
          <span className="text-xs font-semibold text-white truncate max-w-[180px] sm:max-w-[260px]" title={episode.title}>
            {episode.title || MODE_BADGES[mode]}
          </span>
          <div className="hidden md:flex items-center gap-1.5 text-[11px] text-neutral-400 tabular-nums truncate max-w-[340px]" title={folderHint}>
            <span>•</span>
            {episode.rawPath && <span className="px-1.5 py-0.5 rounded bg-neutral-800 text-neutral-300">Видео</span>}
            {episode.subPath && <span className="px-1.5 py-0.5 rounded bg-neutral-800 text-emerald-300">Сабы</span>}
            {trackCount > 0 && <span className="px-1.5 py-0.5 rounded bg-neutral-800 text-blue-300">Дорожек: {trackCount}</span>}
            {!isWeb && folderHint && (
              <span className="truncate font-mono text-neutral-500">{folderHint}</span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".mp4,.mkv,.mov,.avi,.webm,.wav,.flac,.mp3,.ogg,.m4a,.aac,.ass,.srt,.vtt,.png,.jpg,.jpeg,.webp"
            className="hidden"
            onChange={(e) => {
              const list = e.target.files ? Array.from(e.target.files) : [];
              if (list.length > 0) onAddFiles(list);
              e.target.value = '';
            }}
          />

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="px-2.5 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-xs font-medium text-neutral-200 flex items-center gap-1.5 transition-colors"
            title="Добавить еще файлы в текущую быструю сессию"
          >
            <Plus className="w-3.5 h-3.5 text-blue-400" />
            <span className="hidden sm:inline">Добавить файлы</span>
          </button>

          {!isWeb && window.electronAPI && (episode.standaloneWorkingDir || episode.standaloneSourceDir) && (
            <button
              type="button"
              onClick={handleOpenFolder}
              className="px-2.5 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-xs font-medium text-neutral-200 flex items-center gap-1.5 transition-colors"
              title="Открыть рабочую папку на компьютере"
            >
              <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
              <span className="hidden lg:inline">Папка</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setIsOutputsOpen(true)}
            className="px-2.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white flex items-center gap-1.5 transition-colors"
            title="Выгрузить или скачать готовые результаты"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Выгрузить результаты</span>
          </button>

          <button
            type="button"
            onClick={onCloseSession}
            className="p-1.5 rounded-lg bg-neutral-800/80 hover:bg-red-950/60 hover:text-red-300 border border-neutral-700 text-neutral-400 transition-colors"
            title="Закрыть текущую быструю сессию"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <StandaloneOutputsDrawer
        isOpen={isOutputsOpen}
        episode={episode}
        onClose={() => setIsOutputsOpen(false)}
      />
    </>
  );
};
