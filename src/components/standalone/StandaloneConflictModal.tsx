import React from 'react';
import { FolderPlus, Zap, X, FileStack } from 'lucide-react';
import { Episode } from '../../types';

interface StandaloneConflictModalProps {
  isOpen: boolean;
  files: File[];
  activeProjectEpisode: Episode | null;
  onAddToProject: () => void;
  onOpenStandalone: () => void;
  onCancel: () => void;
}

export const StandaloneConflictModal: React.FC<StandaloneConflictModalProps> = ({
  isOpen,
  files,
  activeProjectEpisode,
  onAddToProject,
  onOpenStandalone,
  onCancel
}) => {
  if (!isOpen) return null;

  const projectTitle = activeProjectEpisode?.project?.title || 'Текущий проект';
  const epNum = activeProjectEpisode?.number || 1;

  return (
    <div className="fixed inset-0 z-[100] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-neutral-900 border border-neutral-700 rounded-2xl shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-neutral-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <FileStack className="w-5 h-5 text-blue-400" />
            <h3 className="text-base font-bold text-white">Открыт активный проект</h3>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-neutral-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <p className="text-sm text-neutral-300 leading-relaxed">
            Сейчас открыт проект <span className="font-semibold text-white">«{projectTitle}»</span> (Серия #{epNum}).
            Вы перетащили <span className="font-semibold tabular-nums text-blue-300">{files.length}</span> файл(ов). Куда их направить?
          </p>

          <div className="max-h-28 overflow-y-auto bg-neutral-950 border border-neutral-800 rounded-xl p-2.5 space-y-1">
            {files.slice(0, 6).map((f, idx) => (
              <div key={`${f.name}_${idx}`} className="text-xs font-mono text-neutral-400 truncate">
                • {f.name}
              </div>
            ))}
            {files.length > 6 && (
              <div className="text-xs text-neutral-500">и еще {files.length - 6}...</div>
            )}
          </div>

          <div className="space-y-2 pt-1">
            <button
              type="button"
              onClick={onAddToProject}
              className="w-full px-4 py-2.5 rounded-xl bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-sm font-semibold text-white flex items-center justify-center gap-2 transition-colors"
            >
              <FolderPlus className="w-4 h-4 text-emerald-400" />
              <span>Добавить в текущий проект</span>
            </button>

            <button
              type="button"
              onClick={onOpenStandalone}
              className="w-full px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-sm font-semibold text-white flex items-center justify-center gap-2 transition-colors shadow-lg"
            >
              <Zap className="w-4 h-4" />
              <span>Открыть отдельно (быстрый режим)</span>
            </button>

            <button
              type="button"
              onClick={onCancel}
              className="w-full px-4 py-2 rounded-xl text-xs font-medium text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
            >
              Отмена
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
