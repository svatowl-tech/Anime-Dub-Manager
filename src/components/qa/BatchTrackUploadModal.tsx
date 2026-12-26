import React, { useMemo } from 'react';
import { AlertTriangle, Check, CheckCircle2, FileAudio, Sparkles, Tag, Wrench, X } from 'lucide-react';
import { Episode, Participant } from '../../types';
import { buildEpisodeDubberEntries } from '../../lib/qa/batchTrackMatcher';
import { BatchMatchReason, BatchTrackItem } from '../../lib/qa/trackBatchTypes';

interface BatchTrackUploadModalProps {
  isOpen: boolean;
  items: BatchTrackItem[];
  episode: Episode;
  participants: Participant[];
  isCommitting?: boolean;
  onChangeItems: React.Dispatch<React.SetStateAction<BatchTrackItem[]>>;
  onConfirm: (items: BatchTrackItem[]) => void;
  onClose: () => void;
}

const REASON_LABELS: Record<BatchMatchReason, string> = {
  alias: 'Алиас',
  nickname: 'Ник',
  translit: 'Транслит',
  fuzzy_nick: 'Похожий ник',
  character: 'Персонаж',
  timing: 'Тайминг',
  unknown: 'Не определено',
};

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

export const BatchTrackUploadModal: React.FC<BatchTrackUploadModalProps> = ({
  isOpen,
  items,
  episode,
  participants,
  isCommitting = false,
  onChangeItems,
  onConfirm,
  onClose,
}) => {
  const dubberEntries = useMemo(
    () => buildEpisodeDubberEntries(episode, participants),
    [episode, participants]
  );

  const episodeDubbers = useMemo(
    () => dubberEntries.filter((d) => d.inEpisode),
    [dubberEntries]
  );

  const episodeDubberIdSet = useMemo(
    () => new Set(episodeDubbers.map((d) => d.dubberId)),
    [episodeDubbers]
  );

  const stats = useMemo(() => {
    const selectedItems = items.filter((i) => i.selected);
    const readyItems = selectedItems.filter(
      (i) => i.matchedDubberId && episodeDubberIdSet.has(i.matchedDubberId)
    );
    const unmatchedItems = selectedItems.filter((i) => !i.matchedDubberId);
    const missingRoleItems = selectedItems.filter(
      (i) => i.matchedDubberId && !episodeDubberIdSet.has(i.matchedDubberId)
    );
    const fixCount = selectedItems.filter((i) => i.isFix).length;

    // Detect duplicate targets (same dubber + same type)
    const targetCounts = new Map<string, number>();
    for (const item of readyItems) {
      const key = `${item.matchedDubberId}__${item.isFix ? 'FIX' : 'MAIN'}`;
      targetCounts.set(key, (targetCounts.get(key) || 0) + 1);
    }

    return {
      total: items.length,
      selectedCount: selectedItems.length,
      readyCount: readyItems.length,
      unmatchedCount: unmatchedItems.length,
      missingRoleCount: missingRoleItems.length,
      fixCount,
      targetCounts,
    };
  }, [episodeDubberIdSet, items]);

  if (!isOpen) return null;

  const updateItem = (id: string, patch: Partial<BatchTrackItem>) => {
    onChangeItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, ...patch } : item))
    );
  };

  const handleDubberChange = (item: BatchTrackItem, dubberId: string) => {
    const isManualChange = dubberId !== item.autoMatchedDubberId;
    const shouldSuggestRemember =
      Boolean(dubberId) &&
      (item.confidence !== 'high' || isManualChange) &&
      Boolean((item.aliasValue || item.suggestedAliasToken).trim());

    updateItem(item.id, {
      matchedDubberId: dubberId,
      manualOverride: isManualChange,
      rememberAlias: shouldSuggestRemember ? true : item.rememberAlias && Boolean(dubberId),
      aliasValue: item.aliasValue || item.suggestedAliasToken,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-4xl max-h-[85dvh] flex flex-col bg-neutral-900 border border-neutral-700/80 rounded-xl shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-neutral-800 flex items-center justify-between gap-3 shrink-0 bg-neutral-900">
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <FileAudio className="w-4 h-4 text-blue-400 shrink-0" />
              <span>Подтверждение пакетной загрузки</span>
            </h3>
            <p className="text-xs text-neutral-400 mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
              <span>Файлов: {stats.total}</span>
              <span className="text-emerald-400">Готово: {stats.readyCount}</span>
              {stats.unmatchedCount > 0 && (
                <span className="text-amber-400 font-medium">
                  Требуют выбора: {stats.unmatchedCount}
                </span>
              )}
              {stats.fixCount > 0 && (
                <span className="text-amber-300/90">Фиксов: {stats.fixCount}</span>
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-neutral-800 transition-colors shrink-0"
            title="Закрыть"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-neutral-800/80">
          {items.length === 0 ? (
            <div className="p-8 text-center text-sm text-neutral-400">
              Нет файлов для загрузки.
            </div>
          ) : (
            items.map((item) => {
              const dupKey = `${item.matchedDubberId}__${item.isFix ? 'FIX' : 'MAIN'}`;
              const isDuplicate =
                item.selected &&
                Boolean(item.matchedDubberId) &&
                (stats.targetCounts.get(dupKey) || 0) > 1;
              const isMissingRole =
                Boolean(item.matchedDubberId) && !episodeDubberIdSet.has(item.matchedDubberId);
              const needsAttention = !item.matchedDubberId || isMissingRole;
              const showAliasRow =
                Boolean(item.matchedDubberId) &&
                (item.confidence !== 'high' || item.manualOverride || item.rememberAlias);

              const badgeClass =
                item.confidence === 'high'
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                  : item.confidence === 'medium'
                    ? 'bg-blue-500/15 text-blue-300 border-blue-500/30'
                    : 'bg-amber-500/15 text-amber-300 border-amber-500/30';

              return (
                <div
                  key={item.id}
                  className={`px-4 py-3 transition-colors ${
                    !item.selected
                      ? 'opacity-50 bg-neutral-950/40'
                      : needsAttention
                        ? 'bg-amber-950/15'
                        : 'hover:bg-neutral-800/30'
                  }`}
                >
                  <div className="flex flex-col lg:flex-row lg:items-center gap-2.5">
                    {/* Checkbox + file info */}
                    <div className="flex items-start gap-2.5 flex-1 min-w-0">
                      <input
                        type="checkbox"
                        checked={item.selected}
                        onChange={(e) => updateItem(item.id, { selected: e.target.checked })}
                        className="mt-1 rounded border-neutral-600 bg-neutral-800 text-blue-500 focus:ring-blue-500/40 cursor-pointer shrink-0"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span
                            className="text-xs font-medium text-white truncate max-w-full"
                            title={item.fileName}
                          >
                            {item.fileName}
                          </span>
                          {item.size > 0 && (
                            <span className="text-[10px] text-neutral-500 shrink-0 font-mono">
                              {formatFileSize(item.size)}
                            </span>
                          )}
                        </div>
                        <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                          <span
                            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium border ${badgeClass}`}
                            title={item.primaryDetail}
                          >
                            {item.confidence === 'high' ? (
                              <CheckCircle2 className="w-2.5 h-2.5" />
                            ) : item.confidence === 'medium' ? (
                              <Sparkles className="w-2.5 h-2.5" />
                            ) : (
                              <AlertTriangle className="w-2.5 h-2.5" />
                            )}
                            <span>
                              {item.primaryReason === 'timing' && item.timingOverlapPct !== undefined
                                ? `${REASON_LABELS.timing} ${item.timingOverlapPct}%`
                                : REASON_LABELS[item.primaryReason]}
                            </span>
                          </span>
                          <span className="text-[10px] text-neutral-400 truncate max-w-[260px]">
                            {item.primaryDetail}
                          </span>
                          {isDuplicate && (
                            <span className="text-[10px] text-amber-300/90 bg-amber-500/10 border border-amber-500/25 rounded px-1.5 py-0.5">
                              Несколько файлов на дабера
                            </span>
                          )}
                          {isMissingRole && (
                            <span className="text-[10px] text-red-300 bg-red-500/10 border border-red-500/30 rounded px-1.5 py-0.5">
                              Нет роли в этой серии
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Type toggle + dubber select */}
                    <div className="flex items-center gap-2 shrink-0 pl-6 lg:pl-0">
                      <button
                        type="button"
                        onClick={() => updateItem(item.id, { isFix: !item.isFix })}
                        className={`px-2 py-1 rounded-md text-[10px] font-bold border transition-colors whitespace-nowrap flex items-center gap-1 ${
                          item.isFix
                            ? 'bg-amber-900/30 text-amber-300 border-amber-700/60 hover:bg-amber-900/50'
                            : 'bg-neutral-800 text-neutral-300 border-neutral-700 hover:bg-neutral-700'
                        }`}
                        title={
                          item.detectedFixKeyword
                            ? `Автоопределено по слову «${item.detectedFixKeyword}»`
                            : 'Переключить тип: основная дорожка / фикс'
                        }
                      >
                        {item.isFix && <Wrench className="w-2.5 h-2.5" />}
                        <span>{item.isFix ? 'Фикс' : 'Основная'}</span>
                      </button>

                      <select
                        value={item.matchedDubberId}
                        onChange={(e) => handleDubberChange(item, e.target.value)}
                        className={`w-52 rounded-md px-2 py-1 text-xs bg-neutral-800 border focus:outline-none focus:ring-1 ${
                          needsAttention
                            ? 'border-amber-500/60 text-amber-200 focus:ring-amber-400'
                            : 'border-neutral-700 text-white focus:ring-blue-500'
                        }`}
                      >
                        <option value="">— Выберите дабера —</option>
                        {episodeDubbers.length > 0 && (
                          <optgroup label="Участники этой серии">
                            {episodeDubbers.map((d) => (
                              <option key={d.dubberId} value={d.dubberId}>
                                {d.nickname}
                                {d.characters.length > 0
                                  ? ` (${d.characters.slice(0, 2).join(', ')})`
                                  : ''}
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </select>
                    </div>
                  </div>

                  {/* Inline global alias learning bar */}
                  {showAliasRow && (
                    <div className="mt-2 pl-6 flex items-center gap-2 flex-wrap text-[11px] text-neutral-300">
                      <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={item.rememberAlias}
                          onChange={(e) =>
                            updateItem(item.id, { rememberAlias: e.target.checked })
                          }
                          className="rounded border-neutral-600 bg-neutral-800 text-emerald-500 focus:ring-emerald-500/40"
                        />
                        <Tag className="w-3 h-3 text-emerald-400" />
                        <span className="text-neutral-300">Запомнить написание глобально:</span>
                      </label>
                      <input
                        type="text"
                        value={item.aliasValue}
                        disabled={!item.rememberAlias}
                        onChange={(e) => updateItem(item.id, { aliasValue: e.target.value })}
                        placeholder="например, Svat_Owl"
                        className="px-2 py-0.5 text-[11px] rounded bg-neutral-950 border border-neutral-700 text-white placeholder-neutral-500 disabled:opacity-40 focus:outline-none focus:border-emerald-500/60 w-44"
                      />
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-neutral-800 bg-neutral-900 flex items-center justify-between gap-3 shrink-0">
          <div className="text-xs text-neutral-400">
            {stats.unmatchedCount > 0 ? (
              <span>
                Нераспределённые файлы будут пропущены, если не выбрать дабера.
              </span>
            ) : (
              <span className="text-emerald-400/90 flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5" />
                Все выбранные файлы распределены
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              disabled={isCommitting}
              className="px-3 py-1.5 rounded-lg text-xs font-medium bg-neutral-800 hover:bg-neutral-700 text-neutral-300 transition-colors disabled:opacity-50"
            >
              Отмена
            </button>
            <button
              type="button"
              onClick={() => onConfirm(items)}
              disabled={isCommitting || stats.readyCount === 0}
              className="px-3.5 py-1.5 rounded-lg text-xs font-bold bg-blue-600 hover:bg-blue-500 text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5"
            >
              <span>Загрузить ({stats.readyCount})</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
