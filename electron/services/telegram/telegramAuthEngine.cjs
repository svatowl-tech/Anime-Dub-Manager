const https = require('https');
const QRCode = require('qrcode');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { computeCheck } = require('telegram/Password');
const {
  normalizeProxyConfig,
  normalizeTransportMode,
  buildGramJsProxy,
  createHttpsAgentForProxy,
  startHttpConnectSocksBridge,
  buildBotMultipartBody,
  probeNetworkDiagnostics
} = require('./telegramNetwork.cjs');
const {
  createTranslatedError,
  extractTelegramErrorCode,
  isSessionRevokedError,
  isTransientNetworkError
} = require('./telegramErrorTranslator.cjs');

class TelegramAuthEngine {
  constructor(configStore, entityResolver) {
    this.configStore = configStore;
    this.entityResolver = entityResolver;

    this.client = null;
    this.httpProxyBridge = null;
    this.activeTransport = null; // 'tcp' | 'wss'
    this.status = 'disconnected'; // 'disconnected' | 'code_sent' | 'password_required' | 'connected'
    this.me = null;
    this.phoneCodeHash = null;
    this.pendingPhoneNumber = null;
    this.passwordHint = '';
    this._connectionGeneration = 0;
    this._pendingAbortHandlers = new Set();
    this._handlingRevocation = false;

    this.qrState = {
      active: false,
      status: 'idle', // 'idle' | 'waiting_scan' | 'password_required' | 'authorized' | 'error'
      tokenBase64: '',
      qrUrl: '',
      qrDataUrl: '',
      expires: 0,
      passwordHint: '',
      error: null,
      errorCode: null,
      waitSeconds: 0,
      actionHint: null,
      apiId: null,
      apiHash: null,
      pollingInFlight: false,
      updateHandler: null
    };
  }

  _isProxyEnabled() {
    return normalizeProxyConfig(this.configStore.settings.proxy).enabled;
  }

  _translate(err) {
    return createTranslatedError(err, { usingProxy: this._isProxyEnabled() });
  }

  async _closeHttpProxyBridge() {
    if (this.httpProxyBridge) {
      const bridge = this.httpProxyBridge;
      this.httpProxyBridge = null;
      try {
        await bridge.close();
      } catch {}
    }
  }

  async createClientInstance(sessionStr = '', apiId = null, apiHash = null, options = {}) {
    const creds = this.configStore.getCredentials(apiId, apiHash);
    const stringSession = new StringSession(String(sessionStr || '').trim());
    const proxyCfg = normalizeProxyConfig(this.configStore.settings.proxy);
    const transportMode = normalizeTransportMode(options.transportMode || this.configStore.settings.transportMode);

    let gramProxy = null;
    if (proxyCfg.enabled) {
      if (proxyCfg.type === 'http') {
        await this._closeHttpProxyBridge();
        this.httpProxyBridge = await startHttpConnectSocksBridge(proxyCfg);
        gramProxy = {
          ip: '127.0.0.1',
          port: this.httpProxyBridge.port,
          socksType: 5,
          MTProxy: false,
          timeout: 12
        };
      } else {
        gramProxy = buildGramJsProxy(proxyCfg);
      }
    }

    // Standard SOCKS5 / HTTP-bridge / MTProxy require raw TCP (useWSS: false)
    const forceTcpForProxy = proxyCfg.enabled && (proxyCfg.type === 'mtproxy' || proxyCfg.type === 'socks5' || proxyCfg.type === 'http');
    const useWSS = options.forceWss !== undefined
      ? Boolean(options.forceWss) && !forceTcpForProxy
      : transportMode === 'wss' && !forceTcpForProxy;

    this.activeTransport = useWSS ? 'wss' : 'tcp';

    const clientOptions = {
      connectionRetries: options.connectionRetries !== undefined ? options.connectionRetries : 3,
      retryDelay: 1200,
      autoReconnect: true,
      useWSS,
      useIPV6: false,
      timeout: 15,
      deviceModel: 'DubStudio Desktop Workstation',
      systemVersion: `${process.platform} ${process.arch}`,
      appVersion: '3.0.0',
      langCode: 'ru',
      systemLangCode: 'ru'
    };

    if (gramProxy) {
      clientOptions.proxy = gramProxy;
    }

    const client = new TelegramClient(stringSession, creds.apiId, creds.apiHash, clientOptions);
    client.setLogLevel('warn');
    return client;
  }

  async _connectWithTransportFallback(sessionStr = '', apiId = null, apiHash = null) {
    const proxyCfg = normalizeProxyConfig(this.configStore.settings.proxy);
    const transportMode = normalizeTransportMode(this.configStore.settings.transportMode);
    const canTryWssFallback = transportMode === 'auto' && !proxyCfg.enabled;

    const initialWss = transportMode === 'wss' && !proxyCfg.enabled;
    this.client = await this.createClientInstance(sessionStr, apiId, apiHash, {
      forceWss: initialWss,
      connectionRetries: canTryWssFallback ? 2 : 3
    });

    try {
      await this.client.connect();
      return this.client;
    } catch (err) {
      if (canTryWssFallback && isTransientNetworkError(err)) {
        this.configStore.addLog(
          'warn',
          'Transport',
          `TCP MTProto недоступен (${extractTelegramErrorCode(err)}), переключаемся на WSS (порт 443)...`
        );
        await this.disconnectClient();
        this.client = await this.createClientInstance(sessionStr, apiId, apiHash, {
          forceWss: true,
          connectionRetries: 3
        });
        await this.client.connect();
        return this.client;
      }
      throw this._translate(err);
    }
  }

  abortPendingOperations(reason = 'Соединение с Telegram было сброшено') {
    const handlers = Array.from(this._pendingAbortHandlers);
    this._pendingAbortHandlers.clear();
    for (const abortFn of handlers) {
      try {
        abortFn(reason);
      } catch {}
    }
  }

  async runWithClientGuard(label, fn, timeoutMs = 20000) {
    if (!this.client || this.status !== 'connected' || this.qrState.active) {
      const err = new Error('Telegram MTProto не подключен');
      err.code = 'NOT_CONNECTED';
      throw err;
    }

    const client = this.client;
    const generation = this._connectionGeneration;
    let timer = null;
    let abortHandler = null;
    let settled = false;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortHandler) {
        this._pendingAbortHandlers.delete(abortHandler);
        abortHandler = null;
      }
    };

    try {
      const result = await new Promise((resolve, reject) => {
        abortHandler = (reason) => {
          if (settled) return;
          settled = true;
          const abortErr = new Error(reason || `Операция ${label} прервана из-за смены подключения Telegram`);
          abortErr.code = 'CONNECTION_RESET';
          reject(abortErr);
        };
        this._pendingAbortHandlers.add(abortHandler);

        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(
              this._translate(
                new Error(`TIMEOUT: операция ${label} не ответила за ${Math.round(timeoutMs / 1000)}с`)
              )
            );
          }, timeoutMs);
        }

        Promise.resolve()
          .then(() => fn(client))
          .then(
            (res) => {
              if (settled) return;
              settled = true;
              resolve(res);
            },
            (err) => {
              if (settled) return;
              settled = true;
              reject(err);
            }
          );
      });

      return result;
    } catch (err) {
      if (generation === this._connectionGeneration && isSessionRevokedError(err)) {
        await this.handleSessionRevoked(err);
        throw this._translate(err);
      }
      throw err;
    } finally {
      cleanup();
    }
  }

  async handleSessionRevoked(err) {
    if (this._handlingRevocation) return;
    this._handlingRevocation = true;
    try {
      const translated = this._translate(err);
      this.configStore.addLog(
        'warn',
        'Auth',
        `Сессия Telegram недействительна — выполняется сброс: ${translated.message}`,
        { code: translated.code }
      );
      this.status = 'disconnected';
      this.me = null;
      this.phoneCodeHash = null;
      this.passwordHint = '';
      if (this.entityResolver && typeof this.entityResolver.clearCache === 'function') {
        this.entityResolver.clearCache();
      }
      await this.configStore.save({ sessionString: '' });
      await this.disconnectClient();
    } finally {
      this._handlingRevocation = false;
    }
  }

  async disconnectClient() {
    this._connectionGeneration += 1;
    this.abortPendingOperations('Соединение с Telegram было переподключено или закрыто');
    this._cleanupQrHandler();
    const clientToClose = this.client;
    this.client = null;
    if (clientToClose) {
      try {
        await clientToClose.disconnect();
      } catch {}
      try {
        await clientToClose.destroy();
      } catch {}
    }
    await this._closeHttpProxyBridge();
  }

  _cleanupQrHandler() {
    if (this.client && this.qrState.updateHandler) {
      try {
        this.client.removeEventHandler(this.qrState.updateHandler);
      } catch {}
    }
    this.qrState.updateHandler = null;
  }

  _formatMe(userObj) {
    if (!userObj) return null;
    return {
      id: String(userObj.id || ''),
      firstName: userObj.firstName || '',
      lastName: userObj.lastName || '',
      username: userObj.username || '',
      phone: userObj.phone || this.configStore.settings.phoneNumber || ''
    };
  }

  async _finalizeAuthorization(userObj = null) {
    if (!this.client) {
      throw new Error('Клиент Telegram не инициализирован');
    }

    const meUser = userObj || (await this.client.getMe());
    if (!meUser) {
      throw new Error('Не удалось получить профиль пользователя после авторизации');
    }

    this.me = this._formatMe(meUser);
    this.status = 'connected';
    this.phoneCodeHash = null;
    this.passwordHint = '';

    const savedSessionString = this.client.session.save();
    await this.configStore.save({
      sessionString: savedSessionString,
      phoneNumber: this.me.phone || this.configStore.settings.phoneNumber
    });

    this.qrState = {
      ...this.qrState,
      active: false,
      status: 'authorized',
      error: null,
      errorCode: null,
      waitSeconds: 0,
      actionHint: null
    };
    this._cleanupQrHandler();

    this.configStore.addLog(
      'info',
      'Auth',
      `Авторизация успешна (${(this.activeTransport || 'tcp').toUpperCase()}): ${this.me.firstName} (@${this.me.username || this.me.id})`
    );

    // Pre-warm dialogs in background
    this.entityResolver.getDialogs(this.client, 80).catch((err) => {
      this.configStore.addLog('warn', 'Dialogs', `Фоновая загрузка чатов: ${err.message}`);
    });

    return this.me;
  }

  async connectWithSavedSession() {
    const sessionStr = String(this.configStore.settings.sessionString || '').trim();
    if (!sessionStr || sessionStr.length < 10) {
      this.status = 'disconnected';
      this.me = null;
      return false;
    }

    try {
      await this.disconnectClient();
      const proxyCfg = normalizeProxyConfig(this.configStore.settings.proxy);
      this.configStore.addLog(
        'info',
        'Auth',
        `Подключение по сохранённой MTProto сессии (транспорт: ${this.configStore.settings.transportMode}${proxyCfg.enabled ? `, прокси: ${proxyCfg.type}://${proxyCfg.host}:${proxyCfg.port}` : ''})...`
      );
      await this._connectWithTransportFallback(sessionStr);

      const meUser = await this.client.getMe();
      if (meUser) {
        await this._finalizeAuthorization(meUser);
        return true;
      }
    } catch (err) {
      const translated = this._translate(err);
      this.configStore.addLog('warn', 'Auth', `Сохраненная сессия неактивна: ${translated.message}`, {
        code: translated.code
      });
      if (isSessionRevokedError(err)) {
        await this.configStore.save({ sessionString: '' });
      }
      await this.disconnectClient();
    }

    this.status = 'disconnected';
    this.me = null;
    return false;
  }

  async ensureConnected() {
    if (
      this.qrState.active ||
      this.status === 'password_required' ||
      this.status === 'code_sent'
    ) {
      return false;
    }
    if (this.client && this.status === 'connected') {
      if (!this.client.connected) {
        try {
          await this.client.connect();
        } catch (err) {
          throw this._translate(err);
        }
      }
      return true;
    }
    if (this.configStore.settings.sessionString) {
      return await this.connectWithSavedSession();
    }
    return false;
  }

  // ===========================================================================
  // 1. NATIVE QR CODE AUTHENTICATION (UpdateLoginToken + DC Migration)
  // ===========================================================================
  async startQrCodeAuth(apiId, apiHash) {
    const creds = this.configStore.getCredentials(apiId, apiHash);
    await this.configStore.save({ apiId: creds.apiId, apiHash: creds.apiHash });

    if (creds.isDefault) {
      this.configStore.addLog(
        'warn',
        'QR',
        'Используется публичный ключ API 2040 — Telegram может ограничить выдачу QR-токенов или SMS/кодов. Рекомендуется указать личный API ID / Hash с my.telegram.org.'
      );
    }

    this.configStore.addLog('info', 'QR', `Запуск авторизации по QR-коду (API ID: ${creds.apiId})...`);
    this.status = 'disconnected';
    this.me = null;
    this.phoneCodeHash = null;
    this.passwordHint = '';
    if (this.entityResolver && typeof this.entityResolver.clearCache === 'function') {
      this.entityResolver.clearCache();
    }
    await this.disconnectClient();

    try {
      await this._connectWithTransportFallback('', creds.apiId, creds.apiHash);
    } catch (err) {
      const translated = this._translate(err);
      this.configStore.addLog('error', 'QR', `Не удалось подключиться для QR: ${translated.message}`);
      throw translated;
    }

    this.qrState = {
      active: true,
      status: 'waiting_scan',
      tokenBase64: '',
      qrUrl: '',
      qrDataUrl: '',
      expires: 0,
      passwordHint: '',
      error: null,
      errorCode: null,
      waitSeconds: 0,
      actionHint: null,
      apiId: creds.apiId,
      apiHash: creds.apiHash,
      pollingInFlight: false,
      updateHandler: null
    };

    const onUpdate = async (update) => {
      if (
        update instanceof Api.UpdateLoginToken ||
        update?.className === 'UpdateLoginToken'
      ) {
        this.configStore.addLog('info', 'QR', 'Получен сигнал UpdateLoginToken от смартфона!');
        await this._exportAndCheckQrToken(true);
      }
    };
    this.qrState.updateHandler = onUpdate;
    this.client.addEventHandler(onUpdate);

    await this._exportAndCheckQrToken(true);

    if (this.qrState.status === 'error' && this.qrState.error) {
      const err = new Error(this.qrState.error);
      err.code = this.qrState.errorCode;
      err.waitSeconds = this.qrState.waitSeconds;
      err.actionHint = this.qrState.actionHint;
      throw err;
    }

    return {
      success: true,
      active: this.qrState.active,
      status: this.qrState.status,
      qrUrl: this.qrState.qrUrl,
      qrDataUrl: this.qrState.qrDataUrl,
      expires: this.qrState.expires,
      passwordHint: this.qrState.passwordHint,
      transport: this.activeTransport,
      me: this.me
    };
  }

  async _enterPasswordRequiredState(sourceTag = 'QR') {
    let hint = '';
    try {
      const pwdInfo = await this.client.invoke(new Api.account.GetPassword());
      hint = pwdInfo?.hint || '';
    } catch {}

    this.status = 'password_required';
    this.passwordHint = hint;
    this.qrState.status = 'password_required';
    this.qrState.passwordHint = hint;
    this.qrState.error = null;
    this.qrState.errorCode = null;
    this.qrState.waitSeconds = 0;
    this._cleanupQrHandler();
    this.configStore.addLog(
      'info',
      sourceTag,
      `Требуется облачный пароль 2FA (подсказка: ${hint || 'нет'})`
    );
  }

  async _exportAndCheckQrToken(forceCheck = false) {
    if (!this.client || !this.qrState.active) return;
    if (this.qrState.status === 'password_required' || this.qrState.status === 'authorized') {
      return;
    }
    if (this.qrState.pollingInFlight) return;

    this.qrState.pollingInFlight = true;
    try {
      if (!this.client.connected) {
        await this.client.connect();
      }

      const { apiId, apiHash } = this.configStore.getCredentials(
        this.qrState.apiId,
        this.qrState.apiHash
      );

      let result = await this.client.invoke(
        new Api.auth.ExportLoginToken({
          apiId: Number(apiId),
          apiHash: String(apiHash),
          exceptIds: []
        })
      );

      // Cross-DC migration: switch DC and import login token
      if (
        result instanceof Api.auth.LoginTokenMigrateTo ||
        result?.className === 'auth.LoginTokenMigrateTo'
      ) {
        this.configStore.addLog(
          'info',
          'QR',
          `Аккаунт находится на DC ${result.dcId}. Переключаемся и импортируем токен...`
        );
        await this.client._switchDC(result.dcId);
        result = await this.client.invoke(
          new Api.auth.ImportLoginToken({
            token: result.token
          })
        );
      }

      if (
        result instanceof Api.auth.LoginTokenSuccess ||
        result?.className === 'auth.LoginTokenSuccess'
      ) {
        const user = result.authorization?.user || null;
        await this._finalizeAuthorization(user);
        return;
      }

      if (result instanceof Api.auth.LoginToken || result?.className === 'auth.LoginToken') {
        const tokenBuffer = Buffer.from(result.token);
        const tokenBase64 = tokenBuffer
          .toString('base64')
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/, '');
        const qrUrl = `tg://login?token=${tokenBase64}`;

        if (tokenBase64 !== this.qrState.tokenBase64 || !this.qrState.qrDataUrl) {
          const qrDataUrl = await QRCode.toDataURL(qrUrl, {
            errorCorrectionLevel: 'M',
            margin: 2,
            width: 300,
            color: {
              dark: '#0f172a',
              light: '#ffffff'
            }
          });
          this.qrState.tokenBase64 = tokenBase64;
          this.qrState.qrUrl = qrUrl;
          this.qrState.qrDataUrl = qrDataUrl;
          this.configStore.addLog('info', 'QR', 'Сгенерирован свежий QR-код для сканирования');
        }

        this.qrState.expires = Number(result.expires) || Math.floor(Date.now() / 1000) + 30;
        this.qrState.status = 'waiting_scan';
        this.qrState.error = null;
        this.qrState.errorCode = null;
        this.qrState.waitSeconds = 0;
        this.qrState.actionHint = null;
      }
    } catch (err) {
      const code = extractTelegramErrorCode(err);
      if (code === 'SESSION_PASSWORD_NEEDED') {
        await this._enterPasswordRequiredState('QR');
        return;
      }

      const translated = this._translate(err);
      this.configStore.addLog('warn', 'QR', `Ошибка QR-токена: ${translated.message}`, {
        code: translated.code
      });

      this.qrState.error = translated.message;
      this.qrState.errorCode = translated.code;
      this.qrState.waitSeconds = translated.waitSeconds || 0;
      this.qrState.actionHint = translated.actionHint || null;

      // Mark unrecoverable errors so polling stops cleanly instead of spinning silently
      const isFatal =
        ['credentials', 'rate_limit', 'qr'].includes(translated.category) ||
        (forceCheck && !this.qrState.qrDataUrl);
      if (isFatal) {
        this.qrState.status = 'error';
        this.qrState.active = false;
        this._cleanupQrHandler();
      }
    } finally {
      this.qrState.pollingInFlight = false;
    }
  }

  async getQrAuthStatus(forceRefresh = false) {
    if (this.status === 'connected' && this.me) {
      return {
        active: false,
        status: 'authorized',
        authorized: true,
        me: this.me
      };
    }

    if (this.qrState.status === 'password_required' || this.status === 'password_required') {
      return {
        active: true,
        status: 'password_required',
        passwordHint: this.qrState.passwordHint || this.passwordHint || ''
      };
    }

    if (this.qrState.status === 'error') {
      return {
        active: false,
        status: 'error',
        error: this.qrState.error,
        errorCode: this.qrState.errorCode,
        waitSeconds: this.qrState.waitSeconds,
        actionHint: this.qrState.actionHint
      };
    }

    if (!this.qrState.active || !this.client) {
      return {
        active: false,
        status: 'idle'
      };
    }

    await this._exportAndCheckQrToken(Boolean(forceRefresh));

    if (this.status === 'connected' && this.me) {
      return {
        active: false,
        status: 'authorized',
        authorized: true,
        me: this.me
      };
    }

    if (this.qrState.status === 'password_required') {
      return {
        active: true,
        status: 'password_required',
        passwordHint: this.qrState.passwordHint || ''
      };
    }

    return {
      active: this.qrState.active,
      status: this.qrState.status,
      qrUrl: this.qrState.qrUrl,
      qrDataUrl: this.qrState.qrDataUrl,
      expires: this.qrState.expires,
      error: this.qrState.error,
      errorCode: this.qrState.errorCode,
      waitSeconds: this.qrState.waitSeconds,
      actionHint: this.qrState.actionHint
    };
  }

  cancelQrCodeAuth() {
    this._cleanupQrHandler();
    this.qrState = {
      ...this.qrState,
      active: false,
      status: 'idle',
      tokenBase64: '',
      qrUrl: '',
      qrDataUrl: '',
      error: null,
      errorCode: null,
      waitSeconds: 0,
      actionHint: null
    };
    this.configStore.addLog('info', 'QR', 'Авторизация по QR-коду отменена');
    return { success: true };
  }

  // ===========================================================================
  // 2. PHONE NUMBER + SMS/APP CODE + 2FA PASSWORD
  // ===========================================================================
  async sendCode(phoneNumber, apiId, apiHash, forceSMS = false) {
    const cleanPhone = String(phoneNumber || '').replace(/[^\d+]/g, '');
    if (!cleanPhone || cleanPhone.length < 7) {
      throw new Error('Укажите корректный номер телефона в международном формате (например, +79991234567)');
    }

    const creds = this.configStore.getCredentials(apiId, apiHash);
    await this.configStore.save({
      apiId: creds.apiId,
      apiHash: creds.apiHash,
      phoneNumber: cleanPhone
    });

    if (creds.isDefault) {
      this.configStore.addLog(
        'warn',
        'Auth',
        'Запрос кода с публичным API ID 2040 — Telegram может не доставить код или вернуть API_ID_PUBLISHED_FLOOD.'
      );
    }

    this.cancelQrCodeAuth();
    this.status = 'disconnected';
    this.me = null;
    await this.disconnectClient();

    try {
      await this._connectWithTransportFallback('', creds.apiId, creds.apiHash);
      this.configStore.addLog('info', 'Auth', `Отправка кода подтверждения на ${cleanPhone}...`);

      const sendResult = await this.client.sendCode(
        { apiId: creds.apiId, apiHash: creds.apiHash },
        cleanPhone,
        Boolean(forceSMS)
      );

      this.phoneCodeHash = sendResult.phoneCodeHash;
      this.pendingPhoneNumber = cleanPhone;
      this.status = 'code_sent';

      const isCodeViaApp = Boolean(sendResult.isCodeViaApp);
      const deliveryMethod = isCodeViaApp ? 'app' : 'sms';

      this.configStore.addLog(
        'info',
        'Auth',
        `Код отправлен (${isCodeViaApp ? 'в приложение Telegram' : 'по SMS'})`
      );

      return {
        success: true,
        phoneCodeHash: this.phoneCodeHash,
        isCodeViaApp,
        deliveryMethod,
        formattedPhone: cleanPhone,
        transport: this.activeTransport,
        isUsingDefaultApi: creds.isDefault,
        message: isCodeViaApp
          ? 'Код отправлен в приложение Telegram (служебный чат «Telegram»)'
          : 'Код отправлен по SMS на указанный номер'
      };
    } catch (err) {
      const translated = this._translate(err);
      this.configStore.addLog('error', 'Auth', `Ошибка отправки кода: ${translated.message}`, {
        code: translated.code
      });
      throw translated;
    }
  }

  async resendCode() {
    if (!this.client || !this.pendingPhoneNumber || !this.phoneCodeHash) {
      throw new Error('Сначала запросите первичный код подтверждения');
    }

    try {
      const res = await this.client.invoke(
        new Api.auth.ResendCode({
          phoneNumber: this.pendingPhoneNumber,
          phoneCodeHash: this.phoneCodeHash
        })
      );

      if (res && res.phoneCodeHash) {
        this.phoneCodeHash = res.phoneCodeHash;
      }

      const typeName = res?.type?.className || '';
      const isCodeViaApp = typeName.includes('SentCodeTypeApp');

      this.configStore.addLog('info', 'Auth', `Код запрошен повторно (${typeName || 'SMS'})`);
      return {
        success: true,
        phoneCodeHash: this.phoneCodeHash,
        isCodeViaApp,
        deliveryMethod: isCodeViaApp ? 'app' : 'sms',
        message: isCodeViaApp ? 'Код повторно отправлен в Telegram' : 'Код отправлен по SMS'
      };
    } catch (err) {
      const translated = this._translate(err);
      this.configStore.addLog('error', 'Auth', `Ошибка повторной отправки кода: ${translated.message}`);
      throw translated;
    }
  }

  async signIn(phoneCode, password = '') {
    if (!this.client) {
      throw new Error('Сессия авторизации не активна. Запросите код заново.');
    }

    const cleanCode = String(phoneCode || '').replace(/\s+/g, '').trim();
    const phone = this.pendingPhoneNumber || this.configStore.settings.phoneNumber;

    if (!cleanCode) {
      throw new Error('Введите код подтверждения из Telegram или SMS');
    }

    try {
      const signInResult = await this.client.invoke(
        new Api.auth.SignIn({
          phoneNumber: phone,
          phoneCodeHash: this.phoneCodeHash,
          phoneCode: cleanCode
        })
      );

      if (
        signInResult instanceof Api.auth.AuthorizationSignUpRequired ||
        signInResult?.className === 'auth.AuthorizationSignUpRequired'
      ) {
        throw new Error('Этот номер телефона еще не зарегистрирован в Telegram');
      }

      const me = await this._finalizeAuthorization(signInResult?.user || null);
      return {
        status: 'connected',
        me
      };
    } catch (err) {
      const code = extractTelegramErrorCode(err);

      if (code === 'SESSION_PASSWORD_NEEDED') {
        if (password && String(password).trim()) {
          return await this.submit2FAPassword(password);
        }

        await this._enterPasswordRequiredState('Auth');
        return {
          status: 'password_required',
          passwordHint: this.passwordHint,
          me: null
        };
      }

      const translated = this._translate(err);
      this.configStore.addLog('error', 'Auth', `Ошибка входа по коду: ${translated.message}`, {
        code: translated.code
      });
      throw translated;
    }
  }

  async submit2FAPassword(password) {
    if (!this.client) {
      throw new Error('Сессия Telegram не инициализирована. Начните вход заново.');
    }
    if (!password) {
      throw new Error('Введите облачный пароль двухфакторной аутентификации (2FA)');
    }

    try {
      if (!this.client.connected) {
        await this.client.connect();
      }

      this.configStore.addLog('info', 'Auth', 'Проверка облачного пароля 2FA (SRP)...');
      const passwordInformation = await this.client.invoke(new Api.account.GetPassword());
      const srpCheck = await computeCheck(passwordInformation, String(password));
      const authResult = await this.client.invoke(
        new Api.auth.CheckPassword({
          password: srpCheck
        })
      );

      const me = await this._finalizeAuthorization(authResult?.user || null);
      return {
        success: true,
        status: 'connected',
        me
      };
    } catch (err) {
      const translated = this._translate(err);
      this.configStore.addLog('error', 'Auth', `Ошибка проверки пароля 2FA: ${translated.message}`, {
        code: translated.code
      });
      throw translated;
    }
  }

  // ===========================================================================
  // 3. DIRECT STRING SESSION IMPORT & EXPORT
  // ===========================================================================
  async importSessionString(rawSessionString, apiId, apiHash) {
    const cleanSession = String(rawSessionString || '').trim();
    if (!cleanSession || cleanSession.length < 15) {
      throw new Error('Укажите корректную строку StringSession GramJS');
    }

    const creds = this.configStore.getCredentials(apiId, apiHash);
    await this.configStore.save({ apiId: creds.apiId, apiHash: creds.apiHash });

    this.cancelQrCodeAuth();
    this.status = 'disconnected';
    this.me = null;
    await this.disconnectClient();

    this.configStore.addLog('info', 'Auth', 'Импорт и проверка StringSession...');
    try {
      await this._connectWithTransportFallback(cleanSession, creds.apiId, creds.apiHash);
      const meUser = await this.client.getMe();
      if (!meUser) {
        await this.disconnectClient();
        throw new Error('Переданная StringSession недействительна или устарела');
      }

      const me = await this._finalizeAuthorization(meUser);
      return {
        success: true,
        status: 'connected',
        me
      };
    } catch (err) {
      await this.disconnectClient();
      const translated = this._translate(err);
      this.configStore.addLog('error', 'Auth', `Ошибка импорта StringSession: ${translated.message}`);
      throw translated;
    }
  }

  exportSessionString() {
    const sessionString =
      (this.client && this.status === 'connected' ? this.client.session.save() : '') ||
      String(this.configStore.settings.sessionString || '').trim();

    if (!sessionString) {
      throw new Error('Активная сессия отсутствует');
    }

    return {
      success: true,
      sessionString
    };
  }

  async logout() {
    this.cancelQrCodeAuth();
    if (this.client && this.client.connected) {
      try {
        await this.client.invoke(new Api.auth.LogOut());
      } catch {}
    }
    await this.disconnectClient();
    this.status = 'disconnected';
    this.me = null;
    this.entityResolver.clearCache();
    await this.configStore.save({ sessionString: '' });
    this.configStore.addLog('info', 'Auth', 'Выход из аккаунта Telegram выполнен');
    return { success: true };
  }

  // ===========================================================================
  // 4. TELEGRAM BOT API CONNECTION (JSON + Multipart Media + Proxy)
  // ===========================================================================
  _createBotAgent() {
    try {
      return createHttpsAgentForProxy(this.configStore.settings.proxy);
    } catch {
      return undefined;
    }
  }

  _sendBotRequest(cleanToken, method, bodyBuffer, contentType, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const agent = this._createBotAgent();
      const req = https.request(
        {
          hostname: 'api.telegram.org',
          port: 443,
          path: `/bot${cleanToken}/${method}`,
          method: 'POST',
          agent,
          headers: {
            'Content-Type': contentType,
            'Content-Length': bodyBuffer.length
          },
          timeout: timeoutMs
        },
        (res) => {
          let raw = '';
          res.on('data', (chunk) => {
            raw += chunk;
          });
          res.on('end', () => {
            try {
              const parsed = JSON.parse(raw);
              if (!parsed.ok) {
                const apiErr = new Error(parsed.description || `Bot API error ${parsed.error_code}`);
                apiErr.code = parsed.error_code === 401 ? 'UNAUTHORIZED' : String(parsed.error_code || 'BOT_ERROR');
                return reject(this._translate(apiErr));
              }
              resolve(parsed.result);
            } catch (e) {
              reject(new Error(`Некорректный ответ Bot API: ${e.message}`));
            }
          });
        }
      );

      req.on('error', (err) => reject(this._translate(err)));
      req.on('timeout', () => {
        req.destroy();
        reject(this._translate(new Error('TIMEOUT')));
      });
      req.write(bodyBuffer);
      req.end();
    });
  }

  callBotApiJson(botToken, method, payload = {}) {
    const cleanToken = String(botToken || this.configStore.settings.botToken || '').trim();
    if (!cleanToken) {
      return Promise.reject(new Error('Токен Telegram-бота не указан'));
    }
    const bodyBuffer = Buffer.from(JSON.stringify(payload), 'utf8');
    return this._sendBotRequest(cleanToken, method, bodyBuffer, 'application/json', 20000);
  }

  callBotApiMultipart(botToken, method, fields = {}, fileSpec = null) {
    const cleanToken = String(botToken || this.configStore.settings.botToken || '').trim();
    if (!cleanToken) {
      return Promise.reject(new Error('Токен Telegram-бота не указан'));
    }
    const { body, contentType } = buildBotMultipartBody(fields, fileSpec);
    return this._sendBotRequest(cleanToken, method, body, contentType, 90000);
  }

  async testBotConnection(customBotToken) {
    const token = String(customBotToken || this.configStore.settings.botToken || '').trim();
    if (!token) {
      throw new Error('Введите токен бота от @BotFather');
    }

    const botInfo = await this.callBotApiJson(token, 'getMe', {});
    const botMe = {
      id: botInfo.id,
      username: botInfo.username || '',
      firstName: botInfo.first_name || 'Bot'
    };

    await this.configStore.save({
      botToken: token,
      botMe
    });

    this.configStore.addLog(
      'info',
      'BotAPI',
      `Бот успешно подключен: @${botMe.username} (${botMe.firstName})`
    );

    return {
      success: true,
      bot: botMe
    };
  }

  async testNetwork(overrides = {}) {
    const proxy = overrides.proxy !== undefined
      ? normalizeProxyConfig({ ...this.configStore.settings.proxy, ...overrides.proxy })
      : this.configStore.settings.proxy;
    const transportMode = normalizeTransportMode(
      overrides.transportMode || this.configStore.settings.transportMode
    );
    const botToken = String(overrides.botToken ?? this.configStore.settings.botToken ?? '').trim();

    this.configStore.addLog(
      'info',
      'Network',
      `Диагностика сети (транспорт: ${transportMode}${proxy.enabled ? `, прокси: ${proxy.type}://${proxy.host}:${proxy.port}` : ', напрямую'})...`
    );

    const diagnostics = await probeNetworkDiagnostics({
      proxy,
      transportMode,
      botToken
    });

    this.configStore.addLog('info', 'Network', diagnostics.summary);
    return {
      success: Boolean(diagnostics.mtprotoTcp?.ok || diagnostics.mtprotoWss?.ok || diagnostics.botApi?.ok),
      ...diagnostics
    };
  }

  async testConnection() {
    const startTime = Date.now();
    try {
      const ok = await this.ensureConnected();
      const latencyMs = Date.now() - startTime;
      if (!ok || !this.client) {
        return {
          success: false,
          connected: false,
          latencyMs,
          status: this.status,
          transport: this.activeTransport,
          hasSession: Boolean(this.configStore.settings.sessionString),
          error: 'Активная MTProto сессия не найдена. Выполните вход по QR-коду, номеру или StringSession.'
        };
      }

      const me = await this.client.getMe();
      const dcId = this.client.session?.dcId || 2;
      return {
        success: true,
        connected: true,
        latencyMs: Date.now() - startTime,
        dcId,
        transport: this.activeTransport,
        status: 'connected',
        hasSession: true,
        me: this._formatMe(me)
      };
    } catch (err) {
      if (isSessionRevokedError(err)) {
        await this.handleSessionRevoked(err);
      }
      const translated = this._translate(err);
      return {
        success: false,
        connected: false,
        latencyMs: Date.now() - startTime,
        transport: this.activeTransport,
        status: this.status,
        hasSession: Boolean(this.configStore.settings.sessionString),
        error: translated.message,
        errorCode: translated.code
      };
    }
  }
}

module.exports = {
  TelegramAuthEngine
};
