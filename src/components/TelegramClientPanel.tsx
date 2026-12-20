import React, { useState, useEffect, useRef } from 'react';
import {
  Send,
  Settings,
  MessageSquare,
  X,
  Zap,
  Users,
  FileText,
  RefreshCw,
  Music,
  FileCheck,
  Hash
} from 'lucide-react';
import { toast } from 'sonner';
import { ipcSafe } from '../lib/ipcSafe';
import {
  TelegramMTProtoStatus,
  TelegramMTProtoDialog,
  Episode,
  Participant,
  Project
} from '../types';
import { TelegramTabType } from './telegram/types';
import { TelegramAuthView } from './telegram/TelegramAuthView';
import { TelegramTracksTab } from './telegram/TelegramTracksTab';
import { TelegramPostVerifyTab } from './telegram/TelegramPostVerifyTab';
import { TelegramComposerTab } from './telegram/TelegramComposerTab';
import { TelegramAutomationsTab } from './telegram/TelegramAutomationsTab';
import { TelegramMessengerTab } from './telegram/TelegramMessengerTab';
import { TelegramDialogsTab } from './telegram/TelegramDialogsTab';
import { TelegramSettingsTab } from './telegram/TelegramSettingsTab';
import { ProjectChatModal } from './telegram/ProjectChatModal';

interface TelegramClientPanelProps {
  currentEpisode?: Episode | null;
  currentProject?: Project | null;
  allProjects?: Project[];
  participants?: Participant[];
  onRefreshProjects?: () => void;
  onClose?: () => void;
}

export const TelegramClientPanel: React.FC<TelegramClientPanelProps> = ({
  currentEpisode,
  currentProject,
  allProjects,
  participants: externalParticipants,
  onRefreshProjects,
  onClose
}) => {
  const [activeTab, setActiveTab] = useState<TelegramTabType>('tracks');
  const [status, setStatus] = useState<TelegramMTProtoStatus | null>(null);
  const [isLoadingStatus, setIsLoadingStatus] = useState<boolean>(true);
  const [participants, setParticipants] = useState<Participant[]>(externalParticipants || []);

  // Dialogs
  const [dialogs, setDialogs] = useState<TelegramMTProtoDialog[]>([]);
  const [isLoadingDialogs, setIsLoadingDialogs] = useState<boolean>(false);
  const [selectedChatId, setSelectedChatId] = useState<string>('');

  // Selected Project for context
  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    currentProject?.id || (allProjects && allProjects.length > 0 ? allProjects[0].id : '')
  );

  useEffect(() => {
    if (externalParticipants && externalParticipants.length > 0) {
      setParticipants(externalParticipants);
      return;
    }
    ipcSafe
      .invoke('get-participants')
      .then((res) => {
        if (Array.isArray(res)) {
          setParticipants(res);
        }
      })
      .catch(() => {});
  }, [externalParticipants]);

  useEffect(() => {
    if (currentProject?.id && currentProject.id !== selectedProjectId) {
      setSelectedProjectId(currentProject.id);
    } else if (!selectedProjectId && allProjects && allProjects.length > 0) {
      setSelectedProjectId(allProjects[0].id);
    }
  }, [currentProject?.id, allProjects]);

  const activeProject =
    (allProjects || []).find((p) => p.id === selectedProjectId) || currentProject || null;

  const [isProjectModalOpen, setIsProjectModalOpen] = useState<boolean>(false);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState<boolean>(false);
  const statusRef = useRef<TelegramMTProtoStatus | null>(null);
  const loadingStatusRef = useRef<boolean>(false);
  const loadingDialogsRef = useRef<boolean>(false);
  const lastRevokedToastAtRef = useRef<number>(0);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  useEffect(() => {
    loadStatus();

    const handleAuthInvalidated = () => {
      const wasConnected = statusRef.current?.status === 'connected';
      const now = Date.now();
      setStatus((prev) =>
        prev
          ? { ...prev, status: 'disconnected', me: null }
          : { status: 'disconnected', me: null, settings: {} as any }
      );
      setDialogs([]);
      setIsLoadingDialogs(false);
      if (wasConnected && now - lastRevokedToastAtRef.current > 3000) {
        lastRevokedToastAtRef.current = now;
        toast.error('Сессия Telegram устарела или завершена. Пожалуйста, выполните повторный вход.');
        setIsAuthModalOpen(true);
      }
    };

    window.addEventListener('telegram-auth-invalidated', handleAuthInvalidated);
    return () => {
      window.removeEventListener('telegram-auth-invalidated', handleAuthInvalidated);
    };
  }, []);

  const loadStatus = async () => {
    if (loadingStatusRef.current) return;
    loadingStatusRef.current = true;
    setIsLoadingStatus(true);
    try {
      const res = await ipcSafe.invoke('telegram-mtproto-get-status');
      if (res && res.status) {
        statusRef.current = res;
        setStatus(res);
        if (res.status === 'connected') {
          await loadDialogs();
        } else {
          setDialogs([]);
        }
      }
    } catch (e: any) {
      console.warn('Could not load Telegram status:', e);
    } finally {
      loadingStatusRef.current = false;
      setIsLoadingStatus(false);
    }
  };

  const loadDialogs = async () => {
    if (loadingDialogsRef.current) return;
    loadingDialogsRef.current = true;
    setIsLoadingDialogs(true);
    try {
      const res = await ipcSafe.invoke('telegram-mtproto-get-dialogs', { limit: 100 });
      if (Array.isArray(res)) {
        setDialogs(res);
        if (res.length > 0 && !selectedChatId) {
          setSelectedChatId(res[0].id);
        }
      } else {
        setDialogs([]);
      }
    } catch (e: any) {
      console.warn('Dialogs fetch error:', e);
      const errStr = String(e?.message || e || '');
      if (
        errStr.includes('AUTH_KEY_UNREGISTERED') ||
        errStr.includes('AUTH_KEY_INVALID') ||
        errStr.includes('AUTH_KEY_DUPLICATED') ||
        errStr.includes('SESSION_REVOKED') ||
        errStr.includes('SESSION_EXPIRED') ||
        errStr.includes('Сессия Telegram устарела')
      ) {
        setStatus((prev) =>
          prev
            ? { ...prev, status: 'disconnected', me: null }
            : { status: 'disconnected', me: null, settings: {} as any }
        );
        setDialogs([]);
        setIsAuthModalOpen(true);
      } else {
        toast.error(`Не удалось загрузить диалоги: ${errStr}`);
      }
    } finally {
      loadingDialogsRef.current = false;
      setIsLoadingDialogs(false);
    }
  };

  const isConnected = status?.status === 'connected';
  const hasBot = Boolean(status?.botConnected || status?.botMe || status?.settings?.botToken);
  const activeTransportLabel = status?.settings?.proxy?.enabled
    ? `${status.settings.proxy.type.toUpperCase()}`
    : (status?.transport || '').toUpperCase();

  return (
    <div className="flex-1 flex flex-col h-full bg-neutral-950 text-white overflow-hidden select-none rounded-2xl border border-neutral-800/80">
      {/* Top Header & Tab Navigation Bar */}
      <div className="bg-neutral-900 border-b border-neutral-800 px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap flex-shrink-0">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-xl bg-sky-500/10 border border-sky-500/30 flex items-center justify-center text-sky-400">
            <Send className="w-4 h-4" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-xs font-bold text-white uppercase tracking-wider">
                Telegram Studio Center
              </h2>
              <button
                onClick={() => (!isConnected ? setIsAuthModalOpen(true) : loadStatus())}
                className={`px-2 py-0.5 rounded-full text-[10px] font-bold transition flex items-center gap-1 cursor-pointer ${
                  isConnected
                    ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 hover:bg-emerald-500/25'
                    : hasBot
                    ? 'bg-purple-500/15 text-purple-300 border border-purple-500/30 hover:bg-purple-500/25'
                    : 'bg-amber-500/15 text-amber-400 border border-amber-500/30 hover:bg-amber-500/25'
                }`}
                title={
                  !isConnected
                    ? 'Нажмите для входа в личный аккаунт MTProto'
                    : `Аккаунт: @${status?.me?.username || status?.me?.firstName || 'подключен'}`
                }
              >
                {isLoadingStatus && <RefreshCw className="w-2.5 h-2.5 animate-spin" />}
                {isConnected
                  ? `@${status?.me?.username || status?.me?.firstName || 'Online'}${activeTransportLabel ? ` · ${activeTransportLabel}` : ''}`
                  : hasBot
                  ? `Резерв: ${status?.botMe?.username ? `@${status.botMe.username}` : 'Bot API'}`
                  : 'Войти в Telegram'}
              </button>

              {activeProject && (
                <button
                  type="button"
                  onClick={() => setIsProjectModalOpen(true)}
                  className="px-2 py-0.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-neutral-300 hover:text-white text-[10px] font-medium border border-neutral-700 transition flex items-center gap-1 cursor-pointer"
                  title="Привязать Telegram-канал и рабочую группу к этому проекту"
                >
                  <Hash className="w-2.5 h-2.5 text-sky-400" />
                  <span>Чаты проекта</span>
                </button>
              )}
            </div>
            <div className="flex items-center gap-2 mt-0.5">
              {allProjects && allProjects.length > 1 ? (
                <select
                  value={selectedProjectId}
                  onChange={(e) => setSelectedProjectId(e.target.value)}
                  className="bg-transparent text-[11px] text-neutral-400 hover:text-neutral-200 outline-none cursor-pointer"
                >
                  {allProjects.map((p) => (
                    <option key={p.id} value={p.id} className="bg-neutral-900 text-white">
                      Проект: {p.title}
                    </option>
                  ))}
                </select>
              ) : (
                <p className="text-[11px] text-neutral-400">
                  {activeProject
                    ? `Проект: ${activeProject.title}`
                    : 'Управление публикациями и чатами озвучки'}
                </p>
              )}
            </div>
          </div>
        </div>

        {/* Tab Buttons */}
        <div className="flex items-center bg-neutral-950 p-1 rounded-xl border border-neutral-800 flex-wrap gap-1">
          <button
            onClick={() => setActiveTab('tracks')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
              activeTab === 'tracks'
                ? 'bg-violet-600 text-white shadow-sm'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            <Music className="w-3.5 h-3.5" />
            <span>Дорожки озвучки</span>
          </button>

          <button
            onClick={() => setActiveTab('verify')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
              activeTab === 'verify'
                ? 'bg-emerald-600 text-white shadow-sm'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            <FileCheck className="w-3.5 h-3.5" />
            <span>Проверка постинга</span>
          </button>

          <button
            onClick={() => setActiveTab('composer')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
              activeTab === 'composer'
                ? 'bg-sky-600 text-white shadow-sm'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            <FileText className="w-3.5 h-3.5" />
            <span>Анонсы / Посты</span>
          </button>

          <button
            onClick={() => setActiveTab('automations')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
              activeTab === 'automations'
                ? 'bg-sky-600 text-white shadow-sm'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            <Zap className="w-3.5 h-3.5" />
            <span>Автоматизации</span>
          </button>

          <button
            onClick={() => setActiveTab('messenger')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
              activeTab === 'messenger'
                ? 'bg-sky-600 text-white shadow-sm'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            <MessageSquare className="w-3.5 h-3.5" />
            <span>Мессенджер</span>
          </button>

          <button
            onClick={() => setActiveTab('dialogs')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
              activeTab === 'dialogs'
                ? 'bg-sky-600 text-white shadow-sm'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            <Users className="w-3.5 h-3.5" />
            <span>Каналы ({dialogs.length})</span>
          </button>

          <button
            onClick={() => setActiveTab('settings')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
              activeTab === 'settings'
                ? 'bg-sky-600 text-white shadow-sm'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            <Settings className="w-3.5 h-3.5" />
            <span>Настройки</span>
          </button>
        </div>

        {onClose && (
          <button
            onClick={onClose}
            className="p-1.5 text-neutral-400 hover:text-white rounded-lg hover:bg-neutral-800 transition cursor-pointer"
            title="Закрыть панель"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Offline Alert Strip when MTProto is disconnected */}
      {!isConnected && !isLoadingStatus && (
        <div className="bg-amber-950/40 border-b border-amber-900/50 px-4 py-2 flex items-center justify-between text-xs text-amber-200 flex-shrink-0 flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
            <span>
              Личный аккаунт MTProto не подключен.{' '}
              {hasBot
                ? 'Отправка постов и медиафайлов работает через резервного бота.'
                : 'Войдите в аккаунт или настройте прокси/WSS для подключения.'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setIsAuthModalOpen(true)}
              className="px-2.5 py-1 bg-sky-600 hover:bg-sky-500 text-white font-semibold rounded-lg text-xs transition cursor-pointer"
            >
              Подключить Telegram
            </button>
            <button
              onClick={() => setActiveTab('settings')}
              className="px-2.5 py-1 bg-neutral-800 hover:bg-neutral-700 text-neutral-300 font-semibold rounded-lg text-xs transition cursor-pointer"
            >
              Сеть и настройки
            </button>
          </div>
        </div>
      )}

      {/* Main Tab Content */}
      <div className="flex-1 overflow-hidden relative flex flex-col">
        {activeTab === 'tracks' && (
          <TelegramTracksTab
            currentProject={activeProject}
            currentEpisode={currentEpisode}
            allProjects={allProjects}
            participants={participants}
            dialogs={dialogs}
            defaultChatId={status?.settings?.defaultChannelId || ''}
            isConnected={isConnected}
            onOpenAuth={() => setIsAuthModalOpen(true)}
            onRefreshProjects={onRefreshProjects}
          />
        )}

        {activeTab === 'verify' && (
          <TelegramPostVerifyTab
            currentProject={activeProject}
            currentEpisode={currentEpisode}
            dialogs={dialogs}
            defaultChannelId={status?.settings?.defaultChannelId || ''}
            isConnected={isConnected}
            onOpenAuth={() => setIsAuthModalOpen(true)}
            onRefreshProjects={onRefreshProjects}
          />
        )}

        {activeTab === 'composer' && (
          <TelegramComposerTab
            currentProject={activeProject}
            currentEpisode={currentEpisode}
            dialogs={dialogs}
            defaultChannelId={status?.settings?.defaultChannelId || ''}
            headerTemplate={status?.settings?.headerTemplate || ''}
            footerTemplate={status?.settings?.footerTemplate || ''}
            isConnected={isConnected}
            hasBot={hasBot}
            onOpenAuth={() => setIsAuthModalOpen(true)}
          />
        )}

        {activeTab === 'automations' && (
          <TelegramAutomationsTab
            currentProject={activeProject}
            currentEpisode={currentEpisode}
            allProjects={allProjects}
            participants={participants}
            dialogs={dialogs}
            defaultChannelId={status?.settings?.defaultChannelId || ''}
            isConnected={isConnected}
            hasBot={hasBot}
            onOpenAuth={() => setIsAuthModalOpen(true)}
          />
        )}

        {activeTab === 'messenger' && (
          <TelegramMessengerTab
            dialogs={dialogs}
            selectedChatId={selectedChatId}
            isConnected={isConnected}
            hasBot={hasBot}
            onOpenAuth={() => setIsAuthModalOpen(true)}
            onSelectChat={(id) => setSelectedChatId(id)}
          />
        )}

        {activeTab === 'dialogs' && (
          <TelegramDialogsTab
            dialogs={dialogs}
            isLoading={isLoadingDialogs}
            onRefresh={loadDialogs}
            onSelectChat={(id) => {
              setSelectedChatId(id);
              setActiveTab('messenger');
            }}
          />
        )}

        {activeTab === 'settings' && (
          <TelegramSettingsTab
            status={status}
            onRefreshStatus={loadStatus}
            onOpenAuth={() => setIsAuthModalOpen(true)}
          />
        )}
      </div>

      {/* Auth Modal (QR / Phone / StringSession / Bot) */}
      {isAuthModalOpen && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-neutral-900 border border-neutral-800 rounded-3xl max-w-xl w-full max-h-[92vh] overflow-y-auto relative p-5 sm:p-6 shadow-2xl">
            <button
              onClick={() => setIsAuthModalOpen(false)}
              className="absolute right-4 top-4 p-2 text-neutral-400 hover:text-white rounded-full hover:bg-neutral-800 transition cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
            <div className="mb-3 pr-8">
              <h3 className="text-base font-bold text-white">Авторизация в Telegram</h3>
              <p className="text-xs text-neutral-400">
                Войдите в личный аккаунт куратора по QR-коду, номеру или StringSession — либо подключите резервного бота
              </p>
            </div>
            <TelegramAuthView
              status={status?.status}
              settings={status?.settings}
              onSuccess={async () => {
                await loadStatus();
                setIsAuthModalOpen(false);
              }}
              onOpenSettings={() => {
                setIsAuthModalOpen(false);
                setActiveTab('settings');
              }}
              savedPhone={status?.settings?.phoneNumber}
              savedApiId={status?.settings?.apiId ? String(status.settings.apiId) : ''}
              savedApiHash={status?.settings?.apiHash || ''}
              savedBotToken={status?.settings?.botToken || ''}
            />
          </div>
        </div>
      )}

      {/* Project Chat Config Modal */}
      {isProjectModalOpen && activeProject && (
        <ProjectChatModal
          project={activeProject}
          isOpen={isProjectModalOpen}
          onClose={() => setIsProjectModalOpen(false)}
          onSaved={onRefreshProjects}
        />
      )}
    </div>
  );
};
