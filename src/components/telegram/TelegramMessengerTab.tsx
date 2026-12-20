import React, { useState, useEffect, useRef } from 'react';
import {
  Send,
  Paperclip,
  Pin,
  BellOff,
  Search,
  X,
  FileText,
  RefreshCw,
  Hash,
  AlertTriangle
} from 'lucide-react';
import { toast } from 'sonner';
import { ipcSafe } from '../../lib/ipcSafe';
import { TelegramMTProtoDialog } from '../../types';
import { TelegramChatMessage, TelegramForumTopic } from './types';

interface TelegramMessengerTabProps {
  dialogs: TelegramMTProtoDialog[];
  selectedChatId: string;
  isConnected?: boolean;
  hasBot?: boolean;
  onOpenAuth?: () => void;
  onSelectChat: (chatId: string) => void;
}

export const TelegramMessengerTab: React.FC<TelegramMessengerTabProps> = ({
  dialogs,
  selectedChatId,
  isConnected = true,
  hasBot = false,
  onOpenAuth,
  onSelectChat
}) => {
  const [messages, setMessages] = useState<Record<string, TelegramChatMessage[]>>({});
  const [isLoadingMessages, setIsLoadingMessages] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string>('');
  const [inputMessage, setInputMessage] = useState<string>('');
  const [isSilent, setIsSilent] = useState<boolean>(false);
  const [isPin, setIsPin] = useState<boolean>(false);
  const [mediaPath, setMediaPath] = useState<string>('');
  const [isSending, setIsSending] = useState<boolean>(false);
  const [chatSearch, setChatSearch] = useState<string>('');
  const [customPeerInput, setCustomPeerInput] = useState<string>('');

  const [topics, setTopics] = useState<TelegramForumTopic[]>([]);
  const [selectedTopicId, setSelectedTopicId] = useState<string>('');

  const messagesEndRef = useRef<HTMLDivElement>(null);

  const currentDialog =
    dialogs.find((d) => d.id === selectedChatId) ||
    (selectedChatId
      ? {
          id: selectedChatId,
          title: selectedChatId,
          username: selectedChatId.replace(/^@/, ''),
          isChannel: false,
          isGroup: true,
          isUser: false,
          unreadCount: 0,
          type: 'chat' as const
        }
      : dialogs[0] || null);

  const activePeer =
    customPeerInput.trim() ||
    currentDialog?.id ||
    (currentDialog?.username ? `@${currentDialog.username}` : '');

  const currentChatKey = `${activePeer || 'default'}_${selectedTopicId || 'all'}`;
  const chatMessages = messages[currentChatKey] || [
    {
      id: 'welcome-1',
      senderName: 'Telegram Studio Center',
      text: isConnected
        ? 'Выберите диалог слева (и при необходимости тему форума сверху) для чтения и отправки сообщений напрямую в Telegram.'
        : hasBot
        ? 'Подключен резервный Bot API. Вы можете отправлять сообщения и файлы в каналы и чаты, указав @username или ID.'
        : 'Подключение к Telegram отсутствует. Войдите через QR-код, телефон или StringSession, чтобы загрузить ваши чаты и сообщения.',
      time: new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }),
      isMe: false,
      isPinned: true
    }
  ];

  // Load Forum Topics when dialog or customPeerInput changes
  useEffect(() => {
    const peer = activePeer.trim();
    const isIncompleteUrl =
      /^https?:\/\/(?:www\.)?(?:(?:t|telegram)\.me\/?(?:c\/?|s\/?)?)?$/i.test(peer) ||
      /^https?:\/\/$/i.test(peer);
    if (!peer || peer.length < 2 || isIncompleteUrl || !isConnected) {
      setTopics([]);
      setSelectedTopicId('');
      return;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      ipcSafe
        .invoke('telegram-mtproto-get-forum-topics', { chatId: peer, limit: 100 })
        .then((res) => {
          if (!cancelled && res && Array.isArray(res.topics)) {
            setTopics(res.topics);
            setSelectedTopicId('');
          }
        })
        .catch(() => {
          if (!cancelled) setTopics([]);
        });
    }, 400);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activePeer, isConnected]);

  useEffect(() => {
    if (activePeer && isConnected) {
      loadMessagesForPeer(activePeer, selectedTopicId);
    } else {
      setLoadError('');
    }
  }, [activePeer, selectedTopicId, isConnected]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chatMessages.length, currentChatKey]);

  const loadMessagesForPeer = async (peer: string, topicIdStr = '') => {
    if (!isConnected || !peer) return;
    const key = `${peer}_${topicIdStr || 'all'}`;
    setIsLoadingMessages(true);
    setLoadError('');
    try {
      const res = await ipcSafe.invoke('telegram-mtproto-get-messages', {
        chatId: peer,
        topicId: topicIdStr ? Number(topicIdStr) : undefined,
        limit: 50
      });

      const list = Array.isArray(res) ? res : Array.isArray(res?.messages) ? res.messages : null;
      if (list) {
        setMessages((prev) => ({
          ...prev,
          [key]: list
        }));
      }
    } catch (e: any) {
      const msg = e?.message || 'Не удалось загрузить историю сообщений';
      setLoadError(msg);
      console.warn('Could not load chat messages:', e);
    } finally {
      setIsLoadingMessages(false);
    }
  };

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isConnected && !hasBot) {
      toast.error('Подключение к Telegram отсутствует. Пожалуйста, выполните вход.', {
        action: onOpenAuth
          ? {
              label: 'Войти',
              onClick: () => onOpenAuth()
            }
          : undefined
      });
      if (onOpenAuth) onOpenAuth();
      return;
    }

    if (!inputMessage.trim() && !mediaPath) return;

    const textToSend = inputMessage.trim();
    if (!activePeer) {
      toast.error('Выберите чат или укажите @username получателя');
      return;
    }

    setIsSending(true);
    try {
      const res = await ipcSafe.invoke('telegram-mtproto-send-post', {
        targetPeer: activePeer,
        topicId: selectedTopicId ? Number(selectedTopicId) : undefined,
        text: textToSend,
        mediaPath: mediaPath || undefined,
        silent: isSilent,
        pin: isPin,
        parseMode: 'plain'
      });

      const newMsg: TelegramChatMessage = {
        id: String(res?.messageId || Date.now()),
        senderName: res?.via === 'bot' ? 'Бот (резерв)' : 'Вы',
        text: textToSend || (mediaPath ? `📎 Файл: ${mediaPath.split(/[\\/]/).pop()}` : ''),
        time: new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }),
        isMe: true,
        mediaPath: mediaPath || undefined,
        isPinned: isPin,
        topicId: selectedTopicId ? Number(selectedTopicId) : undefined
      };

      setMessages((prev) => ({
        ...prev,
        [currentChatKey]: [...(prev[currentChatKey] || []), newMsg]
      }));

      setInputMessage('');
      setMediaPath('');
      toast.success(
        res?.via === 'bot'
          ? 'Сообщение отправлено через резервного бота'
          : 'Сообщение отправлено'
      );
    } catch (err: any) {
      toast.error(err.message || 'Ошибка отправки сообщения');
    } finally {
      setIsSending(false);
    }
  };

  const handleAttachFile = async () => {
    try {
      const res = await ipcSafe.invoke('select-file', {
        title: 'Прикрепить файл к сообщению',
        filters: [
          {
            name: 'Файлы',
            extensions: [
              'jpg',
              'jpeg',
              'png',
              'webp',
              'mp4',
              'mp3',
              'wav',
              'flac',
              'ogg',
              'txt',
              'zip',
              'rar'
            ]
          }
        ]
      });
      if (res?.canceled) return;
      const picked =
        typeof res === 'string'
          ? res
          : res?.path || res?.filePath || res?.filePaths?.[0] || '';
      if (picked) {
        setMediaPath(picked);
      }
    } catch (e) {
      console.warn('File attach canceled:', e);
    }
  };

  const filteredDialogs = dialogs.filter((d) => {
    if (!chatSearch.trim()) return true;
    const q = chatSearch.toLowerCase();
    return (
      d.title.toLowerCase().includes(q) ||
      (d.username && d.username.toLowerCase().includes(q)) ||
      d.id.includes(q)
    );
  });

  return (
    <div className="flex-1 flex h-full bg-neutral-950 overflow-hidden">
      {/* Sidebar: Dialogs */}
      <div className="w-72 bg-neutral-900 border-r border-neutral-800 flex flex-col flex-shrink-0">
        <div className="p-3 border-b border-neutral-800 space-y-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-2.5 top-2.5" />
            <input
              type="text"
              value={chatSearch}
              onChange={(e) => setChatSearch(e.target.value)}
              placeholder="Поиск диалогов..."
              className="w-full bg-neutral-950 border border-neutral-800 rounded-xl pl-8 pr-3 py-1.5 text-xs text-white placeholder-neutral-500 focus:border-sky-500 outline-none"
            />
          </div>

          <div className="relative flex items-center gap-1">
            <Hash className="w-3.5 h-3.5 text-neutral-500 absolute left-2.5 top-2" />
            <input
              type="text"
              value={customPeerInput}
              onChange={(e) => setCustomPeerInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && customPeerInput.trim()) {
                  e.preventDefault();
                  onSelectChat(customPeerInput.trim());
                }
              }}
              placeholder="Или введите @username / ID..."
              className="w-full bg-neutral-950 border border-neutral-800 rounded-xl pl-8 pr-2 py-1 text-[11px] text-white placeholder-neutral-500 focus:border-sky-500 outline-none font-mono"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-neutral-800/40">
          {filteredDialogs.length === 0 ? (
            <div className="p-4 text-center text-xs text-neutral-500 space-y-2">
              <div>Чаты в списке не найдены</div>
              {chatSearch.trim() && (
                <button
                  type="button"
                  onClick={() => {
                    setCustomPeerInput(chatSearch.trim());
                    onSelectChat(chatSearch.trim());
                  }}
                  className="px-2.5 py-1 bg-sky-600/20 text-sky-300 border border-sky-500/30 rounded-lg text-[11px] hover:bg-sky-600/30 cursor-pointer"
                >
                  Открыть «{chatSearch.trim()}»
                </button>
              )}
            </div>
          ) : (
            filteredDialogs.map((d) => {
              const isSelected = currentDialog && currentDialog.id === d.id && !customPeerInput.trim();
              return (
                <button
                  key={d.id}
                  onClick={() => {
                    setCustomPeerInput('');
                    onSelectChat(d.id);
                  }}
                  className={`w-full p-3 text-left flex items-center gap-2.5 transition cursor-pointer ${
                    isSelected ? 'bg-sky-600/15' : 'hover:bg-neutral-800/70'
                  }`}
                >
                  <div
                    className={`w-8 h-8 rounded-full flex items-center justify-center font-bold text-xs flex-shrink-0 ${
                      d.type === 'channel'
                        ? 'bg-sky-500/20 text-sky-400'
                        : d.type === 'group'
                        ? 'bg-amber-500/20 text-amber-400'
                        : 'bg-neutral-800 text-neutral-300'
                    }`}
                  >
                    {(d.title || 'T').charAt(0)}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-xs font-semibold text-white truncate">{d.title}</span>
                      {d.unreadCount > 0 && (
                        <span className="text-[10px] text-sky-400 font-mono tabular-nums font-bold">
                          +{d.unreadCount}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-neutral-400 truncate">
                      {d.lastMessage || (d.username ? `@${d.username}` : `ID: ${d.id}`)}
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Main Chat Area */}
      <div className="flex-1 flex flex-col h-full overflow-hidden bg-neutral-950">
        {/* Chat Header */}
        <div className="bg-neutral-900 border-b border-neutral-800 px-4 py-3 flex items-center justify-between gap-3 flex-wrap flex-shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-full bg-sky-500/20 border border-sky-500/30 flex items-center justify-center text-sky-400 font-bold text-xs">
              {currentDialog ? (currentDialog.title || 'T').charAt(0) : 'TG'}
            </div>
            <div>
              <h3 className="text-xs font-bold text-white truncate">
                {customPeerInput.trim() || (currentDialog ? currentDialog.title : 'Выберите чат')}
              </h3>
              <p className="text-[11px] text-neutral-400">
                {customPeerInput.trim()
                  ? customPeerInput.trim()
                  : currentDialog?.username
                  ? `@${currentDialog.username} · ID: ${currentDialog.id}`
                  : currentDialog?.id || 'Telegram MTProto'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {topics.length > 0 && (
              <select
                value={selectedTopicId}
                onChange={(e) => setSelectedTopicId(e.target.value)}
                className="bg-neutral-950 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs text-amber-300 outline-none focus:border-amber-500"
              >
                <option value="">Все темы ({topics.length})</option>
                {topics.map((t) => (
                  <option key={t.id} value={String(t.id)}>
                    # {t.title}
                  </option>
                ))}
              </select>
            )}

            {activePeer && isConnected && (
              <button
                onClick={() => loadMessagesForPeer(activePeer, selectedTopicId)}
                disabled={isLoadingMessages}
                className="p-1.5 px-2.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-neutral-300 hover:text-white text-xs flex items-center gap-1.5 cursor-pointer"
                title="Обновить историю сообщений"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoadingMessages ? 'animate-spin' : ''}`} />
                <span className="text-[11px]">Обновить</span>
              </button>
            )}
          </div>
        </div>

        {/* Inline Message Load Error */}
        {loadError && (
          <div className="mx-4 mt-3 p-3 bg-red-950/40 border border-red-800/60 rounded-xl flex items-center justify-between gap-2 text-xs text-red-200">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
              <span>{loadError}</span>
            </div>
            <button
              type="button"
              onClick={() => activePeer && loadMessagesForPeer(activePeer, selectedTopicId)}
              className="px-2.5 py-1 bg-neutral-800 hover:bg-neutral-700 text-white rounded-lg text-[11px] font-semibold cursor-pointer shrink-0"
            >
              Повторить
            </button>
          </div>
        )}

        {/* Messages List */}
        <div className="flex-1 overflow-y-auto p-4 space-y-3 select-text">
          {isLoadingMessages && chatMessages.length <= 1 ? (
            <div className="flex items-center justify-center h-32 text-xs text-neutral-400 gap-2">
              <RefreshCw className="w-4 h-4 animate-spin text-sky-400" />
              <span>Загрузка сообщений из Telegram...</span>
            </div>
          ) : (
            chatMessages.map((m) => (
              <div
                key={m.id}
                className={`flex flex-col ${m.isMe ? 'items-end' : 'items-start'}`}
              >
                <div
                  className={`max-w-lg rounded-2xl p-3.5 shadow-md relative text-xs space-y-1.5 ${
                    m.isMe
                      ? 'bg-sky-600 text-white rounded-br-none'
                      : 'bg-neutral-900 text-neutral-200 border border-neutral-800 rounded-bl-none'
                  }`}
                >
                  {!m.isMe && m.senderName && (
                    <div className="text-[11px] font-bold text-sky-400">{m.senderName}</div>
                  )}
                  {m.isPinned && (
                    <div className="flex items-center gap-1 text-[10px] text-amber-300 font-semibold mb-1">
                      <Pin className="w-3 h-3" /> Закрепленное сообщение
                    </div>
                  )}
                  <div className="leading-relaxed break-words whitespace-pre-wrap">{m.text}</div>
                  {m.mediaPath && (
                    <div className="mt-2 text-[11px] bg-black/20 p-2 rounded-lg flex items-center gap-1.5">
                      <FileText className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{m.mediaPath.split(/[\\/]/).pop()}</span>
                    </div>
                  )}
                  <div
                    className={`text-[10px] text-right mt-1 font-mono tabular-nums ${
                      m.isMe ? 'text-sky-200' : 'text-neutral-500'
                    }`}
                  >
                    {m.time}
                  </div>
                </div>
              </div>
            ))
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Input Bar */}
        <form
          onSubmit={handleSendMessage}
          className="bg-neutral-900 border-t border-neutral-800 p-3 space-y-2 flex-shrink-0"
        >
          {mediaPath && (
            <div className="bg-neutral-950 border border-neutral-800 rounded-xl px-3 py-1.5 flex items-center justify-between text-xs text-sky-300">
              <span className="truncate">Прикреплен: {mediaPath.split(/[\\/]/).pop()}</span>
              <button
                type="button"
                onClick={() => setMediaPath('')}
                className="text-neutral-400 hover:text-red-400 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleAttachFile}
              className="p-2 text-neutral-400 hover:text-white rounded-xl hover:bg-neutral-800 transition cursor-pointer"
              title="Прикрепить файл"
            >
              <Paperclip className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => setIsPin(!isPin)}
              className={`p-2 rounded-xl transition cursor-pointer ${
                isPin
                  ? 'bg-amber-500/20 text-amber-300'
                  : 'text-neutral-400 hover:text-white hover:bg-neutral-800'
              }`}
              title="Закрепить сообщение в чате"
            >
              <Pin className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => setIsSilent(!isSilent)}
              className={`p-2 rounded-xl transition cursor-pointer ${
                isSilent
                  ? 'bg-purple-500/20 text-purple-300'
                  : 'text-neutral-400 hover:text-white hover:bg-neutral-800'
              }`}
              title="Отправить без звука"
            >
              <BellOff className="w-4 h-4" />
            </button>

            <input
              type="text"
              value={inputMessage}
              onChange={(e) => setInputMessage(e.target.value)}
              placeholder={
                selectedTopicId
                  ? `Написать в тему #${selectedTopicId}...`
                  : 'Напишите сообщение в Telegram...'
              }
              className="flex-1 bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2 text-xs text-white focus:border-sky-500 outline-none"
            />

            <button
              type="submit"
              disabled={isSending || (!inputMessage.trim() && !mediaPath)}
              className="p-2 bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white rounded-xl transition cursor-pointer shadow-md"
            >
              <Send className="w-4 h-4" />
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
