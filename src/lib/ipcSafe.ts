import { ipcRenderer } from './ipc';
import { appLogger } from './appLogger';
import {
  AI_ENV_REQUIRED_CHANNELS,
  isAiEnvModalMounted,
  isMissingAiEnvError,
  requestAiEnvInstallation,
} from './aiEnvBridge';

export const isWeb = typeof window !== 'undefined' && !(window as any).electronAPI;

let cachedAiEnvReadyAt = 0;
let cachedAiEnvReady = false;
const AI_ENV_READY_CACHE_MS = 15000;

let lastTelegramAuthInvalidatedAt = 0;
const TELEGRAM_AUTH_INVALIDATED_COOLDOWN_MS = 2500;

async function ensureDesktopAiEnvReady(channel: string): Promise<void> {
  if (isWeb || !AI_ENV_REQUIRED_CHANNELS[channel]) return;
  if (!isAiEnvModalMounted()) return;

  const now = Date.now();
  if (cachedAiEnvReady && now - cachedAiEnvReadyAt < AI_ENV_READY_CACHE_MS) {
    return;
  }

  let status: any = null;
  try {
    const raw = await ipcRenderer.invoke('get-ai-env-status', { checkRemote: false });
    status = raw && typeof raw === 'object' && 'success' in raw ? raw.data : raw;
  } catch {
    return;
  }

  if (status && status.ready) {
    cachedAiEnvReady = true;
    cachedAiEnvReadyAt = Date.now();
    return;
  }

  cachedAiEnvReady = false;
  const featureName = AI_ENV_REQUIRED_CHANNELS[channel];
  const installed = await requestAiEnvInstallation(featureName, 'install');
  if (!installed) {
    throw new Error(`Для функции «${featureName}» требуется установка AI-окружения.`);
  }
  cachedAiEnvReady = true;
  cachedAiEnvReadyAt = Date.now();
}

// Тяжелые фоновые операции: инференс AI, транскодирование, рендеринг, большие скачивания
// Для них расчетные таймауты устанавливаются адаптивно, чтобы не генерировать ложные ошибки зависания
const HEAVY_CHANNELS: Record<string, number> = {
  // Audio AI Cleanup & DSP
  'ai-denoise-audio': 60000,
  'ai-separate-stems': 300000,
  'ai-dereverb-audio': 60000,
  'ai-voice-fixer': 60000,
  'ai-process-subtitles': 90000,
  'timing-separate-original-stems': 300000,
  'timing-extract-original-audio': 90000,
  'timing-import-original-stem': 60000,
  'timing-download-stem-model': 180000,
  'mixing-download-module': 180000,
  'install-cuda-addon': 1800000,
  'install-or-update-ai-env': 1800000,
  'download-ai-environment': 1800000,
  
  // Whisper Speech-to-Text & Diarization
  'transcribe-whisper-snippet': 30000,
  'timing-whisper-transcribe-clips': 60000,
  'qa-whisper-check-lines': 180000,
  'qa-whisper-check-episode': 300000,

  'run-diarization': 120000,
  'load-local-translate-model': 45000,
  'translate-local': 30000,
  'load-diarization-model': 45000,
  'ollama-generate': 45000,
  'ollama-chat': 45000,
  
  // Media / Video / Transcoding / VST3 & Mixing
  'video-editor-render': 900000,
  'video-editor-restore-original': 30000,
  'timing-export-to-mixing': 120000,
  'timing-auto-align': 120000,
  'mixing-export-to-sound-engineer': 180000,
  'mixing-import-sound-engineer-files': 120000,
  'mixing-run-module': 180000,
  'mixing-scan-vst3-plugins': 30000,
  'mixing-inspect-vst3-plugin': 20000,
  'mixing-open-vst3-editor': 600000,
  'mixing-close-vst3-editor': 15000,
  'mixing-preview-vst3-snippet': 45000,
  'transcode-video': 180000,
  'render-final-video': 240000,
  'export-mix-audio': 120000,
  'extract-subtitle-track': 30000,
  'analyze-mkv-subtitles': 30000,
  'silence-audio-intervals': 45000,
  'burn-subtitles': 180000,
  'download-youtube-audio': 90000,
  
  // Network / Downloads
  'start-torrent-download': 30000,
  'search-nyaa-torrents': 25000,
  'get-torrent-metadata': 30000,
  'anime365-download-subtitle': 20000,
  'anime365-start-direct-download': 30000,
  'anicli-search': 30000,
  'anicli-get-episodes': 30000,
  'anicli-get-streams': 45000,
  'anicli-download-episode': 600000,
  'youtube-get-info': 45000,
  'youtube-download': 600000,
  'ytdlp-get-info': 45000,
  'ytdlp-download': 600000,
  'ytdlp-cancel-download': 15000,
  'telegram-download-file': 120000,
  'telegram-upload-file': 120000,
  'telegram-mtproto-download-audio': 180000,
  'telegram-mtproto-send-post': 90000,
  'telegram-mtproto-send-automation': 90000,
  'telegram-mtproto-start-qr': 45000,
  'telegram-mtproto-send-code': 45000,
  'telegram-mtproto-sign-in': 45000,
  'telegram-mtproto-submit-password': 45000,
  'telegram-mtproto-import-session': 45000,
  'telegram-mtproto-get-dialogs': 45000,
  'telegram-mtproto-get-forum-topics': 25000,
  'telegram-mtproto-get-audio-files': 60000,
  'telegram-mtproto-test-connection': 45000,
  'telegram-mtproto-test-network': 30000,
  'telegram-mtproto-reconnect': 45000,
  'cloud-push': 120000,
  'cloud-pull': 120000,
  'scan-projects': 120000,

  // QA Acting Models & Analysis
  'qa-acting-download-models': 7200000, // 120 minutes for multi-gigabyte models stack
  'qa-acting-analyze-episode': 600000,
  'qa-acting-get-models-status': 30000,
  'qa-acting-cancel-download': 15000,
  'qa-acting-get-download-state': 15000,
};

// Неинтерактивные каналы с жестким таймаутом отмены промиса, чтобы зависший плагин не блокировал UI навсегда
const HARD_TIMEOUT_CHANNELS: Record<string, number> = {
  'mixing-inspect-vst3-plugin': 20000,
  'mixing-scan-vst3-plugins': 30000,
  'mixing-close-vst3-editor': 15000,
  'telegram-mtproto-get-forum-topics': 25000,
  'telegram-mtproto-get-dialogs': 35000
};

// Каналы циклического фонового мониторинга / телеметрии
// Их успешные рутинные вызовы не спамят консоль и буфер логов
const POLLING_CHANNELS = new Set([
  'qa-acting-get-download-state',
  'get-active-downloads',
  'get-debug-stats',
  'get-tasks',
  'get-torrent-download-status',
  'anime365-get-direct-download-status',
  'cloud-sync-status',
  'check-diarization-status',
  'check-ollama-status',
  'telegram-get-status',
  'telegram-get-logs',
  'telegram-mtproto-get-status',
  'telegram-mtproto-get-logs',
  'telegram-mtproto-check-qr',
  'ytdlp-get-progress',
  'timing-save-state'
]);

export const ipcSafe = {
  invoke: async (channel: string, ...args: any[]) => {
    const isPolling = POLLING_CHANNELS.has(channel);
    const expectedDurationMs = HEAVY_CHANNELS[channel];
    const hardTimeoutMs = HARD_TIMEOUT_CHANNELS[channel];

    // Start tracking process with smart adaptive hang detection
    const proc = appLogger.startProcess(
      'IPC',
      channel,
      args.length > 0 ? (args.length === 1 ? args[0] : args) : undefined,
      {
        silentPolling: isPolling,
        expectedDurationMs
      }
    );

    try {
      await ensureDesktopAiEnvReady(channel);

      const invokeWithTimeout = async () => {
        const p = ipcRenderer.invoke(channel, ...args);
        return hardTimeoutMs
          ? await Promise.race([
              p,
              new Promise((_, reject) =>
                setTimeout(
                  () => reject(new Error(`Превышен лимит ожидания ответа от модуля (${channel}, ${hardTimeoutMs / 1000}с)`)),
                  hardTimeoutMs
                )
              )
            ])
          : await p;
      };

      let response = await invokeWithTimeout();

      if (
        !isWeb &&
        AI_ENV_REQUIRED_CHANNELS[channel] &&
        isAiEnvModalMounted() &&
        response &&
        typeof response === 'object' &&
        response.success === false &&
        isMissingAiEnvError(response.error)
      ) {
        cachedAiEnvReady = false;
        const installed = await requestAiEnvInstallation(AI_ENV_REQUIRED_CHANNELS[channel], 'install');
        if (installed) {
          cachedAiEnvReady = true;
          cachedAiEnvReadyAt = Date.now();
          response = await invokeWithTimeout();
        }
      }
      
      // If the response is the standardized format { success: boolean, data?: any, error?: string }
      if (response && typeof response === 'object' && 'success' in response) {
        if (!response.success) {
          const errMsg = response.error || 'Unknown IPC Error';
          const richError = new Error(errMsg);
          (richError as any).stack = response.stack || richError.stack;
          (richError as any).stderr = response.stderr;
          (richError as any).stdout = response.stdout;
          (richError as any).code = response.code;
          (richError as any)._isIpcError = true;
          (richError as any)._channel = channel;
          
          proc.fail(richError, {
            error: errMsg,
            stderr: response.stderr,
            stdout: response.stdout,
            code: response.code
          });
          throw richError;
        }

        const data = response.data !== undefined ? response.data : response;
        proc.success(
          typeof data === 'object' && data !== null
            ? (Array.isArray(data) ? `[Array: ${data.length} items]` : `[Object: ${Object.keys(data).length} keys]`)
            : data
        );
        return data;
      }
      
      // Fallback for handlers that haven't been wrapped yet
      proc.success(
        typeof response === 'object' && response !== null
          ? (Array.isArray(response) ? `[Array: ${response.length} items]` : `[Object: ${Object.keys(response).length} keys]`)
          : response
      );
      return response;
    } catch (error: any) {
      const isOperationalTgChannel = channel.startsWith('telegram-mtproto-') && 
        !channel.includes('qr') && 
        !channel.includes('send-code') && 
        !channel.includes('sign-in') && 
        !channel.includes('submit-password');

      const errStr = String(error?.message || error || '');
      // Only treat actual Telegram session revocation / expiration as invalidated!
      const isSessionRevoked = errStr.includes('AUTH_KEY_UNREGISTERED') ||
                               errStr.includes('AUTH_KEY_INVALID') ||
                               errStr.includes('AUTH_KEY_DUPLICATED') ||
                               errStr.includes('SESSION_REVOKED') ||
                               errStr.includes('SESSION_EXPIRED') ||
                               errStr.includes('USER_DEACTIVATED') ||
                               errStr.includes('Сессия Telegram устарела');

      if (isOperationalTgChannel && isSessionRevoked) {
        const now = Date.now();
        if (
          typeof window !== 'undefined' &&
          now - lastTelegramAuthInvalidatedAt >= TELEGRAM_AUTH_INVALIDATED_COOLDOWN_MS
        ) {
          lastTelegramAuthInvalidatedAt = now;
          window.dispatchEvent(new CustomEvent('telegram-auth-invalidated'));
        }
        appLogger.warn('TELEGRAM', `Auth session revoked on channel "${channel}": ${error.message || errStr}`);
        proc.warn(`Telegram session revoked: ${error.message || errStr}`);
        throw error;
      }

      proc.fail(error, {
        channel,
        args,
        stderr: error.stderr,
        stdout: error.stdout,
        code: error.code
      });

      if (error && error._isIpcError) {
        console.group(`🔴 [IPC Error on channel "${error._channel}"]`);
        console.error(`Message:`, error.message);
        if (error.stderr) console.error(`Stderr:`, error.stderr);
        if (error.stdout) console.error(`Stdout:`, error.stdout);
        if (error.stack) console.error(`Stack trace:`, error.stack);
        if (error.code) console.error(`Code:`, error.code);
        console.groupEnd();
      } else if (error && typeof error === 'object' && (error.stderr || error.stdout || error.stack)) {
        console.group(`🔴 [IPC Throw on channel "${channel}"]`);
        console.error(`Message:`, error.message);
        if (error.stderr) console.error(`Stderr:`, error.stderr);
        if (error.stdout) console.error(`Stdout:`, error.stdout);
        if (error.stack) console.error(`Stack trace:`, error.stack);
        if (error.code) console.error(`Code:`, error.code);
        console.groupEnd();
      } else {
        console.error(`IPC Error on channel "${channel}":`, error);
      }
      throw error;
    }
  },

  send: (channel: string, ...args: any[]) => {
    try {
      appLogger.info('IPC', `📤 ipcSafe.send: ${channel}`, args.length > 0 ? args : undefined);
      ipcRenderer.send(channel, ...args);
    } catch (error) {
      appLogger.error('IPC', `❌ IPC Send Error on channel "${channel}":`, error);
      console.error(`IPC Send Error on channel "${channel}":`, error);
    }
  },

  on: (channel: string, callback: (...args: any[]) => void) => {
    appLogger.debug('IPC', `👂 ipcSafe.on listener registered: ${channel}`);
    return ipcRenderer.on(channel, callback);
  },

  removeListener: (channel: string, callback: (...args: any[]) => void) => {
    appLogger.debug('IPC', `🔕 ipcSafe.removeListener: ${channel}`);
    return ipcRenderer.removeListener(channel, callback);
  }
};
