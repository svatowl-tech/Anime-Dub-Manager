import React from 'react';
import {
  Smartphone,
  Lock,
  Key,
  Send,
  ShieldCheck,
  RefreshCw,
  Terminal,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  CheckCircle2,
  QrCode,
  Sparkles,
  Camera,
  XCircle,
  Bot,
  FileKey,
  AlertTriangle,
  Wifi,
  Globe
} from 'lucide-react';
import {
  TelegramAuthViewProps,
  DEFAULT_TG_API_ID,
  DEFAULT_TG_API_HASH,
  useTelegramAuthController
} from './useTelegramAuthController';
import { TelegramProxyType, TelegramTransportMode } from '../../types';

export { DEFAULT_TG_API_ID, DEFAULT_TG_API_HASH, useTelegramAuthController };
export type { TelegramAuthViewProps };

export const TelegramAuthView: React.FC<TelegramAuthViewProps> = (props) => {
  const {
    authMode,
    setAuthMode,
    apiId,
    setApiId,
    apiHash,
    setApiHash,
    isUsingDefaultApi,
    showAdvancedApiSettings,
    setShowAdvancedApiSettings,
    transportMode,
    setTransportMode,
    proxy,
    setProxy,
    showNetworkSettings,
    setShowNetworkSettings,
    isTestingNetwork,
    networkResult,
    handleTestNetwork,
    handleApplyRecommendedTransport,
    phoneNumber,
    setPhoneNumber,
    phoneCode,
    setPhoneCode,
    password2FA,
    setPassword2FA,
    passwordHint,
    isCodeSent,
    setIsCodeSent,
    is2FARequired,
    setIs2FARequired,
    deliveryMethod,
    resendTimer,
    isQrActive,
    qrDataUrl,
    qrExpiresIn,
    isQr2FARequired,
    qr2FAPassword,
    setQr2FAPassword,
    sessionStringInput,
    setSessionStringInput,
    botToken,
    setBotToken,
    authError,
    setAuthError,
    isLoading,
    showLogs,
    setShowLogs,
    logs,
    handleStartQrAuth,
    handleRefreshQr,
    handleCancelQr,
    handleSubmitQr2FA,
    handleSendCode,
    handleSignInPhone,
    handleResendCode,
    handleImportSessionString,
    handleConnectBot
  } = useTelegramAuthController(props);

  return (
    <div className="max-w-2xl mx-auto p-1 sm:p-2 space-y-4">
      {/* Header Info */}
      <div className="bg-neutral-950/70 border border-neutral-800 rounded-2xl p-4 space-y-3">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-sky-500/10 border border-sky-500/30 flex items-center justify-center text-sky-400 flex-shrink-0">
            <Send className="w-5 h-5" />
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-sm font-bold text-white">
              Личный аккаунт куратора (MTProto) и резервный бот
            </h3>
            <p className="text-xs text-neutral-400 mt-0.5 leading-relaxed">
              Личный аккаунт работает со всеми чатами, темами, дорожками и публикациями. Бот используется автоматически как запасной канал отправки.
            </p>
          </div>
        </div>

        {/* Honest warning when using built-in default API credentials */}
        {isUsingDefaultApi && (authMode === 'qr' || authMode === 'phone') && (
          <div className="p-3 bg-amber-950/40 border border-amber-700/50 rounded-xl text-[11px] text-amber-200 flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-1 flex-1">
              <div className="font-semibold text-amber-100">
                Используется публичный ключ API 2040 — Telegram может блокировать вход
              </div>
              <p className="text-amber-200/80 leading-relaxed">
                Если QR-код не принимается или код на телефон не приходит, создайте личную пару{' '}
                <strong>API ID / API Hash</strong> за минуту на{' '}
                <a
                  href="https://my.telegram.org"
                  target="_blank"
                  rel="noreferrer"
                  className="text-sky-300 hover:underline inline-flex items-center gap-0.5 font-semibold"
                >
                  my.telegram.org <ExternalLink className="w-2.5 h-2.5" />
                </a>{' '}
                (раздел «API development tools») и укажите их ниже.
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Inline Actionable Error Banner */}
      {authError && (
        <div className="p-3.5 bg-red-950/40 border border-red-700/60 rounded-2xl text-xs text-red-200 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold text-red-100">{authError.message}</div>
                {authError.code && authError.code !== 'UNKNOWN' && (
                  <div className="text-[10px] font-mono text-red-300/70 mt-0.5">
                    Код ответа: {authError.code}
                  </div>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setAuthError(null)}
              className="text-red-300/70 hover:text-white cursor-pointer"
              title="Скрыть ошибку"
            >
              <XCircle className="w-4 h-4" />
            </button>
          </div>
          <div className="flex flex-wrap gap-2 pt-1">
            {authError.actionHint === 'api_keys' && (
              <button
                type="button"
                onClick={() => setShowAdvancedApiSettings(true)}
                className="px-2.5 py-1 bg-sky-600 hover:bg-sky-500 text-white rounded-lg text-[11px] font-semibold cursor-pointer"
              >
                Ввести личные API ID / Hash
              </button>
            )}
            {authError.actionHint === 'network' && (
              <>
                <button
                  type="button"
                  onClick={() => handleApplyRecommendedTransport('wss')}
                  className="px-2.5 py-1 bg-sky-600 hover:bg-sky-500 text-white rounded-lg text-[11px] font-semibold cursor-pointer"
                >
                  Переключиться на WSS
                </button>
                <button
                  type="button"
                  onClick={() => setShowNetworkSettings(true)}
                  className="px-2.5 py-1 bg-neutral-800 hover:bg-neutral-700 text-neutral-200 rounded-lg text-[11px] font-semibold cursor-pointer"
                >
                  Настроить прокси
                </button>
              </>
            )}
            {authError.actionHint === 'qr' && (
              <button
                type="button"
                onClick={() => setAuthMode('qr')}
                className="px-2.5 py-1 bg-sky-600 hover:bg-sky-500 text-white rounded-lg text-[11px] font-semibold cursor-pointer"
              >
                Попробовать вход по QR
              </button>
            )}
            {authError.actionHint === 'bot_token' && (
              <button
                type="button"
                onClick={() => setAuthMode('bot')}
                className="px-2.5 py-1 bg-purple-600 hover:bg-purple-500 text-white rounded-lg text-[11px] font-semibold cursor-pointer"
              >
                Проверить токен бота
              </button>
            )}
            <button
              type="button"
              onClick={handleTestNetwork}
              disabled={isTestingNetwork}
              className="px-2.5 py-1 bg-neutral-800 hover:bg-neutral-700 text-neutral-200 rounded-lg text-[11px] font-semibold cursor-pointer inline-flex items-center gap-1"
            >
              <Wifi className="w-3 h-3 text-sky-400" />
              <span>{isTestingNetwork ? 'Проверка...' : 'Проверить сеть'}</span>
            </button>
          </div>
        </div>
      )}

      {/* 4-Mode Selector Tabs */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 bg-neutral-950 p-1.5 rounded-2xl border border-neutral-800">
        <button
          type="button"
          onClick={() => {
            setAuthMode('qr');
            setIsCodeSent(false);
            setAuthError(null);
          }}
          className={`py-2 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer whitespace-nowrap ${
            authMode === 'qr'
              ? 'bg-sky-600 text-white shadow-md'
              : 'text-neutral-400 hover:text-white hover:bg-neutral-900'
          }`}
        >
          <QrCode className="w-3.5 h-3.5 shrink-0" />
          <span>QR-код</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setAuthMode('phone');
            setAuthError(null);
            handleCancelQr();
          }}
          className={`py-2 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer whitespace-nowrap ${
            authMode === 'phone'
              ? 'bg-sky-600 text-white shadow-md'
              : 'text-neutral-400 hover:text-white hover:bg-neutral-900'
          }`}
        >
          <Smartphone className="w-3.5 h-3.5 shrink-0" />
          <span>По номеру</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setAuthMode('session');
            setAuthError(null);
            handleCancelQr();
          }}
          className={`py-2 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer whitespace-nowrap ${
            authMode === 'session'
              ? 'bg-emerald-600 text-white shadow-md'
              : 'text-neutral-400 hover:text-white hover:bg-neutral-900'
          }`}
        >
          <FileKey className="w-3.5 h-3.5 shrink-0" />
          <span>StringSession</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setAuthMode('bot');
            setAuthError(null);
            handleCancelQr();
          }}
          className={`py-2 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer whitespace-nowrap ${
            authMode === 'bot'
              ? 'bg-purple-600 text-white shadow-md'
              : 'text-neutral-400 hover:text-white hover:bg-neutral-900'
          }`}
        >
          <Bot className="w-3.5 h-3.5 shrink-0" />
          <span>Bot Token</span>
        </button>
      </div>

      {/* Main Auth Form Container */}
      <div className="bg-neutral-950/60 border border-neutral-800 rounded-2xl p-4 sm:p-5 space-y-4">
        {/* Shared collapsible API credentials (for QR / Phone / StringSession) */}
        {authMode !== 'bot' && (
          <div className="border border-neutral-800/80 rounded-xl bg-neutral-900/60 overflow-hidden">
            <button
              type="button"
              onClick={() => setShowAdvancedApiSettings(!showAdvancedApiSettings)}
              className="w-full px-3.5 py-2 text-xs text-neutral-300 hover:text-white transition flex items-center justify-between cursor-pointer font-medium"
            >
              <span className="flex items-center gap-2">
                <Key className="w-3.5 h-3.5 text-sky-400" />
                <span>
                  API ID / Hash:{' '}
                  <strong className={isUsingDefaultApi ? 'text-amber-400' : 'text-emerald-400'}>
                    {isUsingDefaultApi ? 'публичный 2040 (не рекомендуется)' : `личный (${apiId})`}
                  </strong>
                </span>
              </span>
              {showAdvancedApiSettings ? (
                <ChevronUp className="w-3.5 h-3.5" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" />
              )}
            </button>

            {showAdvancedApiSettings && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3.5 pt-2 border-t border-neutral-800/80">
                <div>
                  <label className="block text-[11px] font-semibold text-neutral-300 mb-1">
                    API ID (с my.telegram.org)
                  </label>
                  <input
                    type="text"
                    value={apiId}
                    onChange={(e) => setApiId(e.target.value)}
                    placeholder="Например: 24512345"
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-lg px-3 py-1.5 text-xs text-white focus:border-sky-500 outline-none transition font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-neutral-300 mb-1">
                    API Hash
                  </label>
                  <input
                    type="password"
                    value={apiHash}
                    onChange={(e) => setApiHash(e.target.value)}
                    placeholder="32-значный хэш"
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-lg px-3 py-1.5 text-xs text-white focus:border-sky-500 outline-none transition font-mono"
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Shared collapsible Network & Proxy quick settings */}
        <div className="border border-neutral-800/80 rounded-xl bg-neutral-900/60 overflow-hidden">
          <div className="px-3.5 py-2 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setShowNetworkSettings(!showNetworkSettings)}
              className="flex-1 text-left text-xs text-neutral-300 hover:text-white transition flex items-center gap-2 cursor-pointer font-medium"
            >
              <Globe className="w-3.5 h-3.5 text-sky-400" />
              <span>
                Сеть и прокси:{' '}
                <strong className="text-neutral-100 font-mono">
                  {transportMode.toUpperCase()}
                  {proxy.type !== 'none' && proxy.host ? ` · ${proxy.type.toUpperCase()}` : ''}
                </strong>
              </span>
              {showNetworkSettings ? (
                <ChevronUp className="w-3.5 h-3.5 ml-auto" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5 ml-auto" />
              )}
            </button>

            <button
              type="button"
              onClick={handleTestNetwork}
              disabled={isTestingNetwork}
              className="px-2.5 py-1 bg-neutral-800 hover:bg-neutral-700 text-sky-300 rounded-lg text-[11px] font-semibold flex items-center gap-1 cursor-pointer shrink-0"
            >
              {isTestingNetwork ? (
                <RefreshCw className="w-3 h-3 animate-spin" />
              ) : (
                <Wifi className="w-3 h-3" />
              )}
              <span>Тест сети</span>
            </button>
          </div>

          {showNetworkSettings && (
            <div className="p-3.5 pt-2 border-t border-neutral-800/80 space-y-3 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] text-neutral-400 mb-1">Транспорт</label>
                  <select
                    value={transportMode}
                    onChange={(e) => setTransportMode(e.target.value as TelegramTransportMode)}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs text-white outline-none focus:border-sky-500"
                  >
                    <option value="auto">Авто (TCP → резерв WSS)</option>
                    <option value="tcp">Только TCP MTProto</option>
                    <option value="wss">Только WSS (порт 443)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] text-neutral-400 mb-1">Прокси</label>
                  <select
                    value={proxy.type}
                    onChange={(e) => {
                      const nextType = e.target.value as TelegramProxyType;
                      setProxy((prev) => ({
                        ...prev,
                        type: nextType,
                        enabled: nextType !== 'none' && Boolean(prev.host.trim()),
                        port: nextType === 'http' ? 8080 : nextType === 'mtproxy' ? 443 : 1080
                      }));
                    }}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs text-white outline-none focus:border-sky-500"
                  >
                    <option value="none">Без прокси (напрямую)</option>
                    <option value="socks5">SOCKS5 прокси</option>
                    <option value="http">HTTP CONNECT прокси</option>
                    <option value="mtproxy">MTProxy (секрет)</option>
                  </select>
                </div>
              </div>

              {proxy.type !== 'none' && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <input
                    type="text"
                    value={proxy.host}
                    onChange={(e) => setProxy((p) => ({ ...p, host: e.target.value }))}
                    placeholder="Хост / IP"
                    className="sm:col-span-2 bg-neutral-950 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono outline-none focus:border-sky-500"
                  />
                  <input
                    type="number"
                    value={proxy.port || ''}
                    onChange={(e) => setProxy((p) => ({ ...p, port: Number(e.target.value) || 0 }))}
                    placeholder="Порт"
                    className="bg-neutral-950 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono outline-none focus:border-sky-500"
                  />
                  {proxy.type === 'mtproxy' ? (
                    <input
                      type="text"
                      value={proxy.secret || ''}
                      onChange={(e) => setProxy((p) => ({ ...p, secret: e.target.value }))}
                      placeholder="Секрет MTProxy (hex / base64)"
                      className="sm:col-span-3 bg-neutral-950 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono outline-none focus:border-sky-500"
                    />
                  ) : (
                    <>
                      <input
                        type="text"
                        value={proxy.username || ''}
                        onChange={(e) => setProxy((p) => ({ ...p, username: e.target.value }))}
                        placeholder="Логин (опционально)"
                        className="sm:col-span-1 bg-neutral-950 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono outline-none focus:border-sky-500"
                      />
                      <input
                        type="password"
                        value={proxy.password || ''}
                        onChange={(e) => setProxy((p) => ({ ...p, password: e.target.value }))}
                        placeholder="Пароль (опционально)"
                        className="sm:col-span-2 bg-neutral-950 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono outline-none focus:border-sky-500"
                      />
                    </>
                  )}
                </div>
              )}

              {networkResult && (
                <div className="p-2.5 bg-neutral-950 border border-neutral-800 rounded-lg space-y-1 text-[11px]">
                  <div className="flex flex-wrap gap-3 font-mono">
                    <span className={networkResult.mtprotoTcp?.ok ? 'text-emerald-400' : 'text-red-400'}>
                      TCP: {networkResult.mtprotoTcp?.ok ? `${networkResult.mtprotoTcp.latencyMs}мс` : networkResult.mtprotoTcp?.error || '—'}
                    </span>
                    {networkResult.mtprotoWss && (
                      <span className={networkResult.mtprotoWss.ok ? 'text-emerald-400' : 'text-red-400'}>
                        WSS: {networkResult.mtprotoWss.ok ? `${networkResult.mtprotoWss.latencyMs}мс` : networkResult.mtprotoWss.error || '—'}
                      </span>
                    )}
                    <span className={networkResult.botApi?.ok ? 'text-emerald-400' : 'text-red-400'}>
                      Bot API: {networkResult.botApi?.ok ? `${networkResult.botApi.latencyMs}мс` : networkResult.botApi?.error || '—'}
                    </span>
                  </div>
                  <div className="text-neutral-300">{networkResult.summary}</div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* =================== 1. QR CODE MODE =================== */}
        {authMode === 'qr' && (
          <div className="space-y-4">
            {!isQrActive ? (
              <div className="space-y-3">
                <div className="p-3 bg-sky-950/30 border border-sky-800/40 rounded-xl text-xs text-sky-200 flex items-start gap-2.5">
                  <Sparkles className="w-4 h-4 text-sky-400 flex-shrink-0 mt-0.5" />
                  <div>
                    Откройте Telegram на смартфоне → <strong>Настройки → Устройства → Подключить устройство</strong>. При наличии 2FA форма запросит облачный пароль сразу после сканирования.
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleStartQrAuth}
                  disabled={isLoading}
                  className="w-full py-3.5 bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white font-bold rounded-xl text-sm transition shadow-lg flex items-center justify-center gap-2 cursor-pointer"
                >
                  {isLoading ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      Подключение и генерация QR-кода...
                    </>
                  ) : (
                    <>
                      <QrCode className="w-4 h-4" />
                      Сгенерировать QR-код для входа
                    </>
                  )}
                </button>
              </div>
            ) : isQr2FARequired ? (
              <form onSubmit={handleSubmitQr2FA} className="space-y-4">
                <div className="p-4 bg-amber-950/40 border border-amber-600/50 rounded-xl text-xs space-y-2">
                  <div className="flex items-center gap-2 text-amber-300 font-bold">
                    <ShieldCheck className="w-4 h-4 text-amber-400" />
                    QR-код успешно подтвержден на телефоне!
                  </div>
                  <p className="text-neutral-300">
                    Введите ваш <strong>облачный пароль 2FA</strong> для завершения входа:
                  </p>
                  {passwordHint && (
                    <div className="text-amber-200 font-mono text-[11px] bg-amber-950/60 px-2.5 py-1 rounded border border-amber-800/50">
                      Подсказка к паролю: <strong>{passwordHint}</strong>
                    </div>
                  )}
                </div>

                <input
                  type="password"
                  value={qr2FAPassword}
                  onChange={(e) => setQr2FAPassword(e.target.value)}
                  placeholder={passwordHint ? `Подсказка: ${passwordHint}` : 'Введите ваш 2FA пароль'}
                  required
                  autoFocus
                  className="w-full bg-neutral-950 border border-amber-500/60 rounded-xl px-3.5 py-2.5 text-sm text-white focus:border-amber-400 focus:ring-1 focus:ring-amber-400 outline-none transition"
                />

                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={handleCancelQr}
                    className="px-4 py-2.5 rounded-xl border border-neutral-800 text-xs font-medium text-neutral-400 hover:text-white hover:bg-neutral-800 transition cursor-pointer"
                  >
                    Отмена
                  </button>
                  <button
                    type="submit"
                    disabled={isLoading}
                    className="flex-1 py-2.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-semibold rounded-xl text-sm transition shadow-lg flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {isLoading ? (
                      <>
                        <RefreshCw className="w-4 h-4 animate-spin" />
                        Проверка...
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="w-4 h-4" />
                        Завершить вход
                      </>
                    )}
                  </button>
                </div>
              </form>
            ) : (
              <div className="flex flex-col items-center text-center space-y-4">
                <div className="relative p-3 bg-white rounded-2xl shadow-2xl border-4 border-sky-500/30 inline-block">
                  {qrDataUrl ? (
                    <img
                      src={qrDataUrl}
                      alt="Telegram Login QR Code"
                      referrerPolicy="no-referrer"
                      className="w-56 h-56 object-contain rounded-lg"
                    />
                  ) : (
                    <div className="w-56 h-56 flex items-center justify-center bg-neutral-100 text-neutral-500">
                      <RefreshCw className="w-8 h-8 animate-spin text-sky-600" />
                    </div>
                  )}

                  <div className="absolute -bottom-3 left-1/2 -translate-x-1/2 px-3 py-1 bg-neutral-900 border border-neutral-700 text-neutral-300 rounded-full text-[11px] font-mono tabular-nums shadow-md flex items-center gap-1.5 whitespace-nowrap">
                    <RefreshCw className="w-3 h-3 text-sky-400 animate-spin" />
                    {qrExpiresIn > 0 ? (
                      <>
                        Действителен: <span className="text-white font-bold">{qrExpiresIn}с</span>
                      </>
                    ) : (
                      <span className="text-amber-300">Обновление...</span>
                    )}
                  </div>
                </div>

                <div className="w-full bg-neutral-900 border border-neutral-800/80 rounded-xl p-3.5 text-left space-y-1.5">
                  <h4 className="text-xs font-bold text-sky-400 flex items-center gap-1.5">
                    <Camera className="w-3.5 h-3.5" />
                    Инструкция по сканированию:
                  </h4>
                  <ol className="text-xs text-neutral-300 space-y-1 list-decimal list-inside leading-relaxed">
                    <li>Откройте <strong>Telegram</strong> на смартфоне.</li>
                    <li>Перейдите в <strong>Настройки → Устройства → Подключить устройство</strong>.</li>
                    <li>Наведите камеру на QR-код выше — код обновляется автоматически.</li>
                  </ol>
                </div>

                <div className="flex items-center gap-2.5 w-full">
                  <button
                    type="button"
                    onClick={handleRefreshQr}
                    className="flex-1 py-2.5 px-3 bg-sky-600/20 hover:bg-sky-600/30 border border-sky-500/40 text-sky-200 font-semibold rounded-xl text-xs transition flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5 text-sky-400" />
                    Проверить / обновить QR
                  </button>

                  <button
                    type="button"
                    onClick={handleCancelQr}
                    className="py-2.5 px-3.5 border border-neutral-800 hover:bg-red-500/10 hover:border-red-500/30 text-neutral-400 hover:text-red-300 font-semibold rounded-xl text-xs transition flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    Отмена
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* =================== 2. PHONE NUMBER MODE =================== */}
        {authMode === 'phone' && (
          <div>
            {!isCodeSent ? (
              <form onSubmit={(e) => handleSendCode(e, false)} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-neutral-300 mb-1.5 flex items-center gap-1.5">
                    <Smartphone className="w-3.5 h-3.5 text-sky-400" />
                    Номер телефона Telegram
                  </label>
                  <input
                    type="tel"
                    value={phoneNumber}
                    onChange={(e) => setPhoneNumber(e.target.value)}
                    placeholder="+79991234567"
                    required
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-sm text-white focus:border-sky-500 focus:ring-1 focus:ring-sky-500 outline-none transition font-mono"
                  />
                </div>

                <button
                  type="submit"
                  disabled={isLoading}
                  className="w-full py-3 bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white font-semibold rounded-xl text-sm transition shadow-lg flex items-center justify-center gap-2 cursor-pointer"
                >
                  {isLoading ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      Отправка кода...
                    </>
                  ) : (
                    <>
                      <Send className="w-4 h-4" />
                      Получить код подтверждения
                    </>
                  )}
                </button>
              </form>
            ) : (
              <form onSubmit={handleSignInPhone} className="space-y-4">
                <div className="bg-sky-950/40 border border-sky-800/60 rounded-xl p-3.5 flex items-center justify-between text-xs gap-2">
                  <div className="flex items-center gap-2 text-sky-300">
                    <CheckCircle2 className="w-4 h-4 text-sky-400 flex-shrink-0" />
                    <span>
                      Код отправлен в{' '}
                      <strong>
                        {deliveryMethod === 'app' ? 'чат «Telegram» в приложении' : 'SMS'}
                      </strong>{' '}
                      на номер {phoneNumber}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setIsCodeSent(false);
                      setIs2FARequired(false);
                    }}
                    className="text-neutral-400 hover:text-white underline cursor-pointer shrink-0"
                  >
                    Изменить
                  </button>
                </div>

                {!is2FARequired && (
                  <div>
                    <label className="block text-xs font-semibold text-neutral-300 mb-1.5 flex items-center gap-1.5">
                      <Lock className="w-3.5 h-3.5 text-sky-400" />
                      Код подтверждения из Telegram / SMS
                    </label>
                    <input
                      type="text"
                      value={phoneCode}
                      onChange={(e) => setPhoneCode(e.target.value)}
                      placeholder="5-значный код"
                      required={!is2FARequired}
                      autoFocus
                      className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-lg text-white font-mono tracking-widest text-center focus:border-sky-500 focus:ring-1 focus:ring-sky-500 outline-none transition"
                    />
                  </div>
                )}

                {is2FARequired && (
                  <div className="space-y-1.5">
                    <label className="block text-xs font-semibold text-amber-300 flex items-center gap-1.5">
                      <ShieldCheck className="w-3.5 h-3.5 text-amber-400" />
                      Облачный пароль 2FA {passwordHint ? `(подсказка: ${passwordHint})` : ''}
                    </label>
                    <input
                      type="password"
                      value={password2FA}
                      onChange={(e) => setPassword2FA(e.target.value)}
                      placeholder="Введите ваш 2FA пароль от аккаунта"
                      required
                      autoFocus
                      className="w-full bg-neutral-950 border border-amber-500/50 rounded-xl px-3.5 py-2.5 text-sm text-white focus:border-amber-400 focus:ring-1 focus:ring-amber-400 outline-none transition"
                    />
                  </div>
                )}

                <div className="flex items-center justify-between gap-3 pt-1">
                  {!is2FARequired && (
                    <button
                      type="button"
                      onClick={handleResendCode}
                      disabled={resendTimer > 0 || isLoading}
                      className="px-3.5 py-2.5 rounded-xl border border-neutral-800 text-xs font-medium text-neutral-300 hover:bg-neutral-800 disabled:opacity-40 transition cursor-pointer tabular-nums"
                    >
                      {resendTimer > 0 ? `Повторно через ${resendTimer}с` : 'Запросить по SMS'}
                    </button>
                  )}

                  <button
                    type="submit"
                    disabled={isLoading}
                    className="flex-1 py-2.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-semibold rounded-xl text-sm transition shadow-lg flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {isLoading ? (
                      <>
                        <RefreshCw className="w-4 h-4 animate-spin" />
                        Вход...
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="w-4 h-4" />
                        {is2FARequired ? 'Подтвердить пароль 2FA' : 'Войти в аккаунт'}
                      </>
                    )}
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        {/* =================== 3. STRING SESSION IMPORT =================== */}
        {authMode === 'session' && (
          <form onSubmit={handleImportSessionString} className="space-y-4">
            <div className="p-3 bg-emerald-950/30 border border-emerald-800/40 rounded-xl text-xs text-emerald-200 flex items-start gap-2.5">
              <FileKey className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" />
              <div>
                Вставьте готовую строку сессии GramJS — подключение выполнится без SMS и QR-кода.
              </div>
            </div>

            <textarea
              value={sessionStringInput}
              onChange={(e) => setSessionStringInput(e.target.value)}
              rows={3}
              placeholder="1BVtsO... (вставьте строку StringSession)"
              required
              className="w-full bg-neutral-950 border border-neutral-800 rounded-xl p-3 text-xs text-white font-mono focus:border-emerald-500 outline-none transition resize-y"
            />

            <button
              type="submit"
              disabled={isLoading || !sessionStringInput.trim()}
              className="w-full py-3 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-semibold rounded-xl text-sm transition shadow-lg flex items-center justify-center gap-2 cursor-pointer"
            >
              {isLoading ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  Проверка сессии...
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-4 h-4" />
                  Импортировать и войти
                </>
              )}
            </button>
          </form>
        )}

        {/* =================== 4. BOT TOKEN MODE =================== */}
        {authMode === 'bot' && (
          <form onSubmit={handleConnectBot} className="space-y-4">
            <div className="p-3 bg-purple-950/30 border border-purple-800/40 rounded-xl text-xs text-purple-200 flex items-start gap-2.5">
              <Bot className="w-4 h-4 text-purple-400 flex-shrink-0 mt-0.5" />
              <div>
                Бот работает как <strong>автоматический резервный канал</strong> для постов (с фото/видео/аудио), тем форума и командных уведомлений. Токен синхронизируется с общими настройками сервера.
              </div>
            </div>

            <input
              type="password"
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
              placeholder="1234567890:ABCdefGHIjklMNOpqrsTUVwxyz..."
              required
              className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3.5 py-2.5 text-xs text-white font-mono focus:border-purple-500 outline-none transition"
            />

            <button
              type="submit"
              disabled={isLoading}
              className="w-full py-3 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white font-semibold rounded-xl text-sm transition shadow-lg flex items-center justify-center gap-2 cursor-pointer"
            >
              {isLoading ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  Проверка токена...
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-4 h-4" />
                  Проверить и подключить бота
                </>
              )}
            </button>
          </form>
        )}
      </div>

      {/* Live Logs Collapsible */}
      <div className="bg-neutral-950/60 border border-neutral-800 rounded-2xl overflow-hidden">
        <button
          type="button"
          onClick={() => setShowLogs(!showLogs)}
          className="w-full px-4 py-2.5 flex items-center justify-between text-xs font-medium text-neutral-400 hover:text-white transition cursor-pointer"
        >
          <span className="flex items-center gap-2">
            <Terminal className="w-3.5 h-3.5 text-sky-400" />
            Лог подключения Telegram ({logs.length})
          </span>
          {showLogs ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>

        {showLogs && (
          <div className="p-3 border-t border-neutral-800 bg-neutral-950 font-mono text-[11px] max-h-36 overflow-y-auto space-y-1">
            {logs.length === 0 ? (
              <div className="text-neutral-600 italic">Ожидание действий...</div>
            ) : (
              logs.map((l, i) => (
                <div
                  key={i}
                  className={`flex items-start gap-2 ${
                    l.isError ? 'text-red-400' : 'text-neutral-300'
                  }`}
                >
                  <span className="text-neutral-500 flex-shrink-0">[{l.time}]</span>
                  <span className="break-all">{l.text}</span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
};
