import React, { useState, useEffect, useCallback } from 'react';
import { History, RotateCcw, Plus, HardDrive, Folder, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { ipcSafe } from '../../lib/ipcSafe';
import { SnapshotRecord } from '../../types';
import { ConfirmModal } from '../ui/ConfirmModal';

interface ShutdownSnapshotsSectionProps {
  onRestored?: () => Promise<void> | void;
}

const TRIGGER_LABELS: Record<string, string> = {
  shutdown: 'Перед выключением',
  manual: 'Вручную',
  'pre-restore': 'До отката',
};

const formatSnapshotDate = (iso: string) => {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
};

export const ShutdownSnapshotsSection: React.FC<ShutdownSnapshotsSectionProps> = ({ onRestored }) => {
  const [snapshots, setSnapshots] = useState<SnapshotRecord[]>([]);
  const [roots, setRoots] = useState<{ userDataRoot?: string; baseDirRoot?: string | null }>({});
  const [isLoading, setIsLoading] = useState(true);
  const [isCreating, setIsCreating] = useState(false);
  const [restoringDir, setRestoringDir] = useState<string | null>(null);
  const [confirmSnapshot, setConfirmSnapshot] = useState<SnapshotRecord | null>(null);

  const loadSnapshots = useCallback(async () => {
    setIsLoading(true);
    try {
      const res: any = await ipcSafe.invoke('snapshots-list');
      setSnapshots(Array.isArray(res?.snapshots) ? res.snapshots : []);
      setRoots(res?.roots || {});
    } catch (err: any) {
      console.error('Failed to list snapshots:', err);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSnapshots();
  }, [loadSnapshots]);

  const handleCreateManualSnapshot = async () => {
    setIsCreating(true);
    try {
      const res: any = await ipcSafe.invoke('snapshots-create', { trigger: 'manual', force: true });
      if (res?.success) {
        toast.success('Снимок всех JSON-данных создан в обоих расположениях');
        await loadSnapshots();
      } else {
        toast.error(res?.reason || 'Не удалось создать снимок');
      }
    } catch (err: any) {
      toast.error('Ошибка создания снимка: ' + (err?.message || String(err)));
    } finally {
      setIsCreating(false);
    }
  };

  const executeRestore = async (snap: SnapshotRecord) => {
    setConfirmSnapshot(null);
    setRestoringDir(snap.snapshotDir);
    try {
      const res: any = await ipcSafe.invoke('snapshots-restore', { snapshotDir: snap.snapshotDir });
      if (res?.success) {
        toast.success('База проектов, статусы, архив и алиасы восстановлены из снимка');
        await loadSnapshots();
        if (onRestored) await onRestored();
        window.dispatchEvent(new CustomEvent('projects-data-updated'));
      } else {
        toast.error(res?.error || 'Не удалось восстановить снимок');
      }
    } catch (err: any) {
      toast.error('Ошибка восстановления: ' + (err?.message || String(err)));
    } finally {
      setRestoringDir(null);
    }
  };

  return (
    <section>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div className="flex items-center gap-2">
          <History className="w-5 h-5 text-amber-400" />
          <h2 className="text-lg font-bold text-white">Снимки бэкапа базы (перед выключением)</h2>
        </div>
        <button
          type="button"
          disabled={isCreating}
          onClick={handleCreateManualSnapshot}
          className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-amber-600/20 hover:bg-amber-600/30 border border-amber-500/30 text-amber-200 text-xs font-semibold transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
        >
          {isCreating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
          <span>{isCreating ? 'Создание...' : 'Создать снимок сейчас'}</span>
        </button>
      </div>

      <div className="bg-neutral-950 border border-neutral-800 rounded-xl p-5 space-y-4">
        <div className="text-xs text-neutral-400 space-y-1">
          <p>
            Перед каждым закрытием приложения или сервера все JSON-файлы (проекты, статусы, архив, алиасы, шаблоны, ссылки и серии) автоматически сохраняются в двух независимых местах:
          </p>
          <div className="flex flex-col sm:flex-row sm:flex-wrap gap-x-6 gap-y-1 text-[11px] font-mono text-neutral-300 pt-1">
            {roots.userDataRoot && (
              <span className="inline-flex items-center gap-1.5 truncate max-w-full" title={roots.userDataRoot}>
                <HardDrive className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                <span>ПК/Сервер: {roots.userDataRoot}</span>
              </span>
            )}
            {roots.baseDirRoot && (
              <span className="inline-flex items-center gap-1.5 truncate max-w-full" title={roots.baseDirRoot}>
                <Folder className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span>Рабочая папка: {roots.baseDirRoot}</span>
              </span>
            )}
          </div>
        </div>

        {isLoading ? (
          <div className="py-6 flex items-center justify-center gap-2 text-xs text-neutral-400">
            <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
            <span>Загрузка списка снимков...</span>
          </div>
        ) : snapshots.length === 0 ? (
          <div className="py-6 text-center text-xs text-neutral-500 border border-dashed border-neutral-800 rounded-lg">
            Снимков пока нет. Нажмите «Создать снимок сейчас» или перезапустите приложение.
          </div>
        ) : (
          <div className="divide-y divide-neutral-800/80 border border-neutral-800 rounded-lg overflow-hidden max-h-80 overflow-y-auto">
            {snapshots.map((snap) => {
              const isRestoring = restoringDir === snap.snapshotDir;
              const trigLabel = TRIGGER_LABELS[snap.trigger] || snap.trigger;
              const locLabel = snap.location === 'baseDir' ? 'Рабочая папка' : 'ПК / Сервер';
              return (
                <div
                  key={`${snap.location}:${snap.snapshotDir}`}
                  className="px-4 py-3 bg-neutral-950 hover:bg-neutral-900/70 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs">
                      <span className="font-mono font-semibold text-white tabular-nums">
                        {formatSnapshotDate(snap.createdAt)}
                      </span>
                      <span aria-hidden="true" className="text-neutral-600">·</span>
                      <span className={snap.trigger === 'shutdown' ? 'text-amber-300 font-medium' : 'text-sky-300 font-medium'}>
                        {trigLabel}
                      </span>
                      <span aria-hidden="true" className="text-neutral-600">·</span>
                      <span className="text-neutral-400">{locLabel}</span>
                    </div>
                    <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-neutral-400 font-mono tabular-nums">
                      <span>Проектов: <strong className="text-neutral-200">{snap.counts?.projects ?? 0}</strong></span>
                      <span>Архив: <strong className="text-neutral-200">{snap.counts?.archivedProjects ?? 0}</strong></span>
                      <span>Серий: <strong className="text-neutral-200">{snap.counts?.episodes ?? 0}</strong></span>
                      <span>Алиасов: <strong className="text-neutral-200">{snap.counts?.aliasesCount ?? 0}</strong></span>
                      <span>Участников: <strong className="text-neutral-200">{snap.counts?.participants ?? 0}</strong></span>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={Boolean(restoringDir)}
                    onClick={() => setConfirmSnapshot(snap)}
                    className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-xs font-medium text-white transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {isRestoring ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                    ) : (
                      <RotateCcw className="w-3.5 h-3.5 text-amber-400" />
                    )}
                    <span>{isRestoring ? 'Откат...' : 'Восстановить'}</span>
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <ConfirmModal
        isOpen={Boolean(confirmSnapshot)}
        title="Восстановить базу из снимка?"
        message={
          confirmSnapshot
            ? `Будут восстановлены все JSON-файлы базы из снимка от ${formatSnapshotDate(confirmSnapshot.createdAt)} (проекты: ${confirmSnapshot.counts?.projects ?? 0}, в архиве: ${confirmSnapshot.counts?.archivedProjects ?? 0}, серий: ${confirmSnapshot.counts?.episodes ?? 0}). Перед откатом автоматически создастся страховочная копия текущего состояния.`
            : ''
        }
        variant="warning"
        onConfirm={() => confirmSnapshot && void executeRestore(confirmSnapshot)}
        onCancel={() => setConfirmSnapshot(null)}
      />
    </section>
  );
};
