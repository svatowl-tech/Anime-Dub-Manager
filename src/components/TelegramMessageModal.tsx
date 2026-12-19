import React, { useState, useEffect, useMemo } from 'react';
import { X, MessageSquare, Copy, Check, Send, ExternalLink, Loader2, Database } from 'lucide-react';
import { toast } from 'sonner';
import { ipcSafe } from '../lib/ipcSafe';
import { safeCopyToClipboard } from '../lib/clipboard';
import { Episode, Participant, Project, TelegramMTProtoDialog } from '../types';

export interface TelegramMessageModalProps {
  isOpen: boolean;
  onClose: () => void;
  message: string;
  onChangeMessage?: (val: string) => void;
  title?: string;
  yandexUrl?: string | null;
  role?: 'DABBER' | 'SOUND_ENGINEER' | string | null;
  episode?: Episode | null;
  project?: Project | null;
  participants?: Participant[];
}

export const TelegramMessageModal: React.FC<TelegramMessageModalProps> = ({
  isOpen,
  onClose,
  message,
  onChangeMessage,
  title = 'Сгенерированное сообщение',
  yandexUrl,
  role,
  episode,
  project,
  participants = [],
}) => {
  const [editableText, setEditableText] = useState(message || '');
  const [isCopied, setIsCopied] = useState(false);
  const [isLinkCopied, setIsLinkCopied] = useState(false);

  const [tgConnected, setTgConnected] = useState<boolean>(false);
  const [tgLoading, setTgLoading] = useState<boolean>(false);
  const [dialogs, setDialogs] = useState<TelegramMTProtoDialog[]>([]);
  const [targetPeer, setTargetPeer] = useState<string>('');
  const [isSending, setIsSending] = useState<boolean>(false);
  const [sendError, setSendError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setEditableText(message || '');
      setIsCopied(false);
      setIsLinkCopied(false);
      setSendError(null);
    }
  }, [isOpen, message]);

  const effectiveProject = project || episode?.project;

  const quickPeers = useMemo(() => {
    const items: Array<{ label: string; peer: string }> = [];
    const seen = new Set<string>();
    const addPeer = (label: string, raw?: string) => {
      const p = String(raw || '').trim();
      if (!p || seen.has(p)) return;
      seen.add(p);
      items.push({ label, peer: p });
    };

    if (effectiveProject?.tgWorkGroupId) {
      addPeer('Рабочая группа проекта', effectiveProject.tgWorkGroupId);
    }
    if (role === 'SOUND_ENGINEER' && effectiveProject?.soundEngineerId) {
      const se = participants.find(p => p.id === effectiveProject.soundEngineerId);
      if (se?.telegram) {
        const tgHandle = se.telegram.startsWith('@') ? se.telegram : `@${se.telegram}`;
        addPeer(`Звукорежиссёр (${se.nickname})`, tgHandle);
      }
    }
    return items;
  }, [effectiveProject, participants, role]);

  useEffect(() => {
    if (!isOpen) return;

    let cancelled = false;
    setTgLoading(true);

    ipcSafe
      .invoke('telegram-mtproto-get-status')
      .then(async (statusRes: any) => {
        if (cancelled) return;
        const connected = statusRes?.status === 'connected' || Boolean(statusRes?.botConnected);
        setTgConnected(connected);

        if (!targetPeer) {
          if (role === 'SOUND_ENGINEER') {
            const se = effectiveProject?.soundEngineerId
              ? participants.find(p => p.id === effectiveProject.soundEngineerId)
              : null;
            if (se?.telegram) {
              setTargetPeer(se.telegram.startsWith('@') ? se.telegram : `@${se.telegram}`);
            } else if (effectiveProject?.tgWorkGroupId) {
              setTargetPeer(effectiveProject.tgWorkGroupId);
            } else if (statusRes?.settings?.defaultChannelId) {
              setTargetPeer(statusRes.settings.defaultChannelId);
            }
          } else if (effectiveProject?.tgWorkGroupId) {
            setTargetPeer(effectiveProject.tgWorkGroupId);
          } else if (statusRes?.settings?.defaultChannelId) {
            setTargetPeer(statusRes.settings.defaultChannelId);
          }
        }

        if (statusRes?.status === 'connected') {
          try {
            const list: any = await ipcSafe.invoke('telegram-mtproto-get-dialogs', { limit: 60 });
            if (!cancelled && Array.isArray(list)) {
              setDialogs(list);
            }
          } catch {
            // Keep manual input functional
          }
        }
      })
      .catch(() => {
        if (!cancelled) setTgConnected(false);
      })
      .finally(() => {
        if (!cancelled) setTgLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, role, effectiveProject, participants]);

  if (!isOpen) return null;

  const resolvedYandexUrl =
    yandexUrl ||
    (role === 'DABBER'
      ? episode?.yandexUrlDubbers
      : role === 'SOUND_ENGINEER'
        ? episode?.yandexUrlSoundEngineer
        : undefined) ||
    episode?.yandexUrl ||
    '';

  const handleTextChange = (nextVal: string) => {
    setEditableText(nextVal);
    if (onChangeMessage) onChangeMessage(nextVal);
  };

  const handleCopyMessage = async () => {
    if (!editableText) return;
    try {
      const ok = await safeCopyToClipboard(editableText);
      if (ok) {
        setIsCopied(true);
        toast.success('Сообщение скопировано в буфер обмена!');
        setTimeout(() => setIsCopied(false), 2000);
      } else {
        toast.error('Не удалось скопировать сообщение');
      }
    } catch (e: any) {
      toast.error('Ошибка копирования: ' + (e?.message || String(e)));
    }
  };

  const handleCopyYandexUrl = async () => {
    if (!resolvedYandexUrl) return;
    const ok = await safeCopyToClipboard(resolvedYandexUrl);
    if (ok) {
      setIsLinkCopied(true);
      toast.success('Ссылка на Яндекс.Диск скопирована!');
      setTimeout(() => setIsLinkCopied(false), 2000);
    }
  };

  const handleSendTelegram = async () => {
    const cleanTarget = targetPeer.trim();
    const cleanText = editableText.trim();
    if (!cleanTarget) {
      setSendError('Выберите получателя/чат или введите @username / ID чата');
      return;
    }
    if (!cleanText) {
      setSendError('Текст сообщения пуст');
      return;
    }

    setIsSending(true);
    setSendError(null);
    try {
      await ipcSafe.invoke('telegram-mtproto-send-post', {
        targetPeer: cleanTarget,
        text: cleanText,
        parseMode: 'plain',
      });
      toast.success('Сообщение успешно отправлено в Telegram!');
    } catch (err: any) {
      const msg = err?.message || String(err);
      setSendError(msg);
      toast.error('Не удалось отправить в Telegram: ' + msg);
    } finally {
      setIsSending(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/80 flex items-center justify-center z-[9999] p-4">
      <div className="bg-neutral-900 border border-neutral-800 rounded-2xl w-full max-w-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh] pointer-events-auto">
        <div className="p-4 border-b border-neutral-800 flex items-center justify-between bg-neutral-950/50 shrink-0">
          <h3 className="text-lg font-bold text-white flex items-center gap-2">
            <MessageSquare className="w-5 h-5 text-blue-400" />
            <span>{title}</span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="text-neutral-500 hover:text-white transition-colors cursor-pointer"
          >
            <X className="w-6 h-6" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-4 flex-1">
          {resolvedYandexUrl && (
            <div className="p-3 bg-neutral-950 border border-yellow-500/30 rounded-xl flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <Database className="w-4 h-4 text-yellow-400 shrink-0" />
                <div className="min-w-0">
                  <div className="text-[11px] text-neutral-400">
                    Яндекс.Диск ({role === 'DABBER' ? 'папка для озвучки' : role === 'SOUND_ENGINEER' ? 'папка для звукаря' : 'экспорт'})
                  </div>
                  <a
                    href={resolvedYandexUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs font-mono text-yellow-300 hover:underline truncate block"
                    title={resolvedYandexUrl}
                  >
                    {resolvedYandexUrl}
                  </a>
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={handleCopyYandexUrl}
                  className="px-2.5 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-xs text-neutral-200 inline-flex items-center gap-1 cursor-pointer"
                  title="Скопировать ссылку"
                >
                  {isLinkCopied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{isLinkCopied ? 'Ссылка скопирована' : 'Копировать ссылку'}</span>
                </button>
                <a
                  href={resolvedYandexUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="p-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-neutral-200"
                  title="Открыть на Яндекс.Диске"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              </div>
            </div>
          )}

          <div>
            <label className="block text-xs text-neutral-400 mb-1.5">
              Текст сообщения (можно отредактировать перед отправкой)
            </label>
            <textarea
              value={editableText}
              onChange={(e) => handleTextChange(e.target.value)}
              className="w-full h-56 bg-neutral-950 border border-neutral-800 rounded-xl p-4 text-neutral-200 font-mono text-sm focus:outline-none focus:border-blue-500 resize-y"
            />
          </div>

          <div className="p-3.5 bg-neutral-950 border border-neutral-800 rounded-xl space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-white flex items-center gap-1.5">
                <Send className="w-3.5 h-3.5 text-sky-400" />
                <span>Отправка в Telegram</span>
              </span>
              {tgLoading ? (
                <span className="text-[11px] text-neutral-400 inline-flex items-center gap-1">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  Проверка подключения...
                </span>
              ) : (
                <span className={`text-[11px] ${tgConnected ? 'text-emerald-400' : 'text-amber-400'}`}>
                  {tgConnected ? 'Telegram подключен' : 'Подключите Telegram в Настройках'}
                </span>
              )}
            </div>

            {quickPeers.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {quickPeers.map((qp) => (
                  <button
                    key={qp.peer}
                    type="button"
                    onClick={() => setTargetPeer(qp.peer)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] border transition-colors cursor-pointer ${
                      targetPeer === qp.peer
                        ? 'bg-sky-600/25 border-sky-500/50 text-sky-200'
                        : 'bg-neutral-900 border-neutral-800 text-neutral-300 hover:border-neutral-700'
                    }`}
                  >
                    {qp.label}: <span className="font-mono">{qp.peer}</span>
                  </button>
                ))}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {dialogs.length > 0 && (
                <select
                  value={dialogs.some(d => (d.username ? `@${d.username}` : d.id) === targetPeer || d.id === targetPeer) ? targetPeer : ''}
                  onChange={(e) => {
                    if (e.target.value) setTargetPeer(e.target.value);
                  }}
                  className="bg-neutral-900 border border-neutral-800 rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:border-sky-500"
                >
                  <option value="">Выбрать из диалогов Telegram...</option>
                  {dialogs.map((d) => {
                    const val = d.username ? `@${d.username}` : d.id;
                    return (
                      <option key={d.id} value={val}>
                        {d.title} {d.username ? `(@${d.username})` : ''}
                      </option>
                    );
                  })}
                </select>
              )}
              <input
                type="text"
                value={targetPeer}
                onChange={(e) => setTargetPeer(e.target.value)}
                placeholder="@username или ID чата/канала"
                className={`bg-neutral-900 border border-neutral-800 rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus:border-sky-500 ${
                  dialogs.length === 0 ? 'sm:col-span-2' : ''
                }`}
              />
            </div>

            {sendError && (
              <div className="text-[11px] text-red-400">{sendError}</div>
            )}
          </div>
        </div>

        <div className="p-4 border-t border-neutral-800 bg-neutral-950/50 flex flex-wrap gap-2.5 shrink-0">
          <button
            type="button"
            disabled={isSending || !targetPeer.trim() || !editableText.trim()}
            onClick={handleSendTelegram}
            className="flex-1 min-w-[160px] px-4 py-2.5 rounded-lg font-medium transition-colors flex items-center justify-center gap-2 bg-sky-600 hover:bg-sky-500 disabled:opacity-40 disabled:cursor-not-allowed text-white whitespace-nowrap shrink-0 cursor-pointer"
          >
            {isSending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            <span>{isSending ? 'Отправка...' : 'Отправить в Telegram'}</span>
          </button>

          <button
            type="button"
            onClick={handleCopyMessage}
            className={`px-4 py-2.5 rounded-lg font-medium transition-colors flex items-center justify-center gap-2 whitespace-nowrap shrink-0 cursor-pointer ${
              isCopied ? 'bg-emerald-600 text-white' : 'bg-blue-600 hover:bg-blue-500 text-white'
            }`}
          >
            {isCopied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
            <span>{isCopied ? 'Скопировано!' : 'Копировать'}</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2.5 bg-neutral-800 hover:bg-neutral-700 text-white rounded-lg font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Закрыть
          </button>
        </div>
      </div>
    </div>
  );
};
