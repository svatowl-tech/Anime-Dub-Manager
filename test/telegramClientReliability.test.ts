import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

const {
  extractTelegramErrorCode,
  isSessionRevokedError,
  isTransientNetworkError,
  isDefaultApiBlockedError,
  translateTelegramError,
  formatWaitDuration
} = require('../electron/services/telegram/telegramErrorTranslator.cjs');

const {
  normalizeProxyConfig,
  normalizeTransportMode,
  normalizeSenderMode,
  buildProxyUrl,
  buildGramJsProxy,
  detectBotMediaSpec,
  buildBotMultipartBody,
  startHttpConnectSocksBridge
} = require('../electron/services/telegram/telegramNetwork.cjs');

const {
  TelegramConfigStore,
  DEFAULT_API_ID,
  DEFAULT_API_HASH
} = require('../electron/services/telegram/telegramConfigStore.cjs');

const {
  TelegramEntityResolver,
  toBigInt,
  normalizePeerInput
} = require('../electron/services/telegram/telegramEntityResolver.cjs');

const {
  TelegramMessagingAndPostsService
} = require('../electron/services/telegram/telegramMessagingAndPosts.cjs');

const {
  TelegramAuthEngine
} = require('../electron/services/telegram/telegramAuthEngine.cjs');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('telegramErrorTranslator', () => {
  it('translates API_ID_PUBLISHED_FLOOD into actionable Russian message', () => {
    const err = { errorMessage: 'API_ID_PUBLISHED_FLOOD' };
    expect(isDefaultApiBlockedError(err)).toBe(true);
    const info = translateTelegramError(err);
    expect(info.code).toBe('API_ID_PUBLISHED_FLOOD');
    expect(info.category).toBe('credentials');
    expect(info.actionHint).toBe('api_keys');
    expect(info.userMessage).toContain('my.telegram.org');
  });

  it('extracts waitSeconds from FLOOD_WAIT_42 and formats duration', () => {
    const info = translateTelegramError(new Error('RPCError: 420 FLOOD_WAIT_42'));
    expect(info.code).toBe('FLOOD_WAIT_42');
    expect(info.waitSeconds).toBe(42);
    expect(info.category).toBe('rate_limit');
    expect(info.actionHint).toBe('wait');
    expect(info.userMessage).toContain('42 сек.');
    expect(formatWaitDuration(125)).toBe('2 мин. 5 сек.');
  });

  it('classifies SESSION_PASSWORD_NEEDED, AUTH_KEY_UNREGISTERED and ENETUNREACH', () => {
    const twoFa = translateTelegramError({ errorMessage: 'SESSION_PASSWORD_NEEDED' });
    expect(twoFa.category).toBe('2fa');
    expect(twoFa.actionHint).toBe('password');

    const revoked = new Error('401: AUTH_KEY_UNREGISTERED');
    expect(isSessionRevokedError(revoked)).toBe(true);
    expect(translateTelegramError(revoked).actionHint).toBe('reauth');

    const netErr = new Error('connect ENETUNREACH 149.154.167.51:443');
    expect(isTransientNetworkError(netErr)).toBe(true);
    expect(translateTelegramError(netErr, { usingProxy: false }).userMessage).toContain('WSS');
    expect(translateTelegramError(netErr, { usingProxy: true }).userMessage).toContain('прокси');
  });

  it('handles Bot API entity parse error and unauthorized token', () => {
    expect(extractTelegramErrorCode(new Error("Bad Request: can't parse entities"))).toBe('ENTITY_PARSE_ERROR');
    const unauth = translateTelegramError({ code: 'UNAUTHORIZED', message: '401 Unauthorized' });
    expect(unauth.code).toBe('UNAUTHORIZED');
    expect(unauth.actionHint).toBe('bot_token');
  });
});

describe('telegramNetwork', () => {
  it('normalizes proxy, transport, and sender modes safely', () => {
    expect(normalizeTransportMode('WSS')).toBe('wss');
    expect(normalizeTransportMode('invalid')).toBe('auto');
    expect(normalizeSenderMode('bot')).toBe('bot');
    expect(normalizeSenderMode('unknown')).toBe('auto');

    const disabled = normalizeProxyConfig({ enabled: true, type: 'socks5', host: '   ' });
    expect(disabled.enabled).toBe(false);

    const socks = normalizeProxyConfig({
      enabled: true,
      type: 'socks5',
      host: '127.0.0.1',
      port: '1080',
      username: 'u',
      password: 'p:w'
    });
    expect(socks.enabled).toBe(true);
    expect(socks.port).toBe(1080);
    expect(buildProxyUrl(socks)).toBe('socks5h://u:p%3Aw@127.0.0.1:1080');
    expect(buildGramJsProxy(socks)).toEqual({
      ip: '127.0.0.1',
      port: 1080,
      socksType: 5,
      MTProxy: false,
      timeout: 12,
      username: 'u',
      password: 'p:w'
    });

    const httpProxy = normalizeProxyConfig({ enabled: true, type: 'http', host: 'proxy.local', port: 8080 });
    expect(buildProxyUrl(httpProxy)).toBe('http://proxy.local:8080');
    expect(buildGramJsProxy(httpProxy)).toBeNull();

    expect(() =>
      buildGramJsProxy({ enabled: true, type: 'mtproxy', host: 'mt.local', port: 443, secret: '' })
    ).toThrow(/MTProxy/);
    expect(
      buildGramJsProxy({ enabled: true, type: 'mtproxy', host: 'mt.local', port: 443, secret: 'dd1234' })
    ).toEqual({
      ip: 'mt.local',
      port: 443,
      secret: 'dd1234',
      MTProxy: true,
      timeout: 12
    });
  });

  it('detects bot media types and builds RFC 7578 multipart payloads', () => {
    expect(detectBotMediaSpec('/tmp/cover.JPG').method).toBe('sendPhoto');
    expect(detectBotMediaSpec('/tmp/ep01.mp4').method).toBe('sendVideo');
    expect(detectBotMediaSpec('/tmp/track.wav')).toEqual({
      method: 'sendAudio',
      field: 'audio',
      mime: 'audio/wav'
    });
    expect(detectBotMediaSpec('/tmp/archive.zip').method).toBe('sendDocument');

    const { contentType, body } = buildBotMultipartBody(
      { chat_id: '@demo', caption: 'Привет', message_thread_id: '12', empty: '' },
      { field: 'audio', fileName: 'line"1.wav', mime: 'audio/wav', buffer: Buffer.from('RIFFDATA') }
    );
    expect(contentType).toMatch(/^multipart\/form-data; boundary=/);
    const text = body.toString('utf8');
    expect(text).toContain('name="chat_id"\r\n\r\n@demo');
    expect(text).toContain('name="message_thread_id"\r\n\r\n12');
    expect(text).not.toContain('name="empty"');
    expect(text).toContain('filename="line_1.wav"');
    expect(text).toContain('RIFFDATA');
  });

  it('tunnels TCP through local SOCKS5 -> upstream HTTP CONNECT bridge with Basic auth', async () => {
    // 1. Target echo server
    const echoServer = net.createServer((sock) => {
      sock.on('data', (chunk) => sock.write(Buffer.concat([Buffer.from('ECHO:'), chunk])));
    });
    await new Promise<void>((res) => echoServer.listen(0, '127.0.0.1', res));
    const echoPort = (echoServer.address() as net.AddressInfo).port;

    // 2. Mock upstream HTTP CONNECT proxy verifying Basic auth header
    let receivedAuth = '';
    let receivedTarget = '';
    const proxyServer = net.createServer((clientSock) => {
      let buf = Buffer.alloc(0);
      let tunneled = false;
      clientSock.on('data', (chunk) => {
        if (tunneled) return;
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        tunneled = true;
        const header = buf.slice(0, idx).toString('ascii');
        const firstLine = header.split('\r\n')[0];
        receivedTarget = firstLine.split(' ')[1];
        const authLine = header.split('\r\n').find((l) => l.toLowerCase().startsWith('proxy-authorization:'));
        receivedAuth = authLine || '';

        const [host, portStr] = receivedTarget.split(':');
        const targetSock = net.connect({ host, port: Number(portStr) }, () => {
          clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          const rest = buf.slice(idx + 4);
          if (rest.length > 0) targetSock.write(rest);
          clientSock.pipe(targetSock);
          targetSock.pipe(clientSock);
        });
        targetSock.on('error', () => clientSock.destroy());
        clientSock.on('error', () => targetSock.destroy());
      });
    });
    await new Promise<void>((res) => proxyServer.listen(0, '127.0.0.1', res));
    const proxyPort = (proxyServer.address() as net.AddressInfo).port;

    const bridge = await startHttpConnectSocksBridge({
      enabled: true,
      type: 'http',
      host: '127.0.0.1',
      port: proxyPort,
      username: 'alice',
      password: 'secret'
    });

    try {
      const reply = await new Promise<string>((resolve, reject) => {
        const sock = net.connect({ host: '127.0.0.1', port: bridge.port });
        let stage = 0;
        let out = Buffer.alloc(0);

        sock.on('connect', () => {
          sock.write(Buffer.from([0x05, 0x01, 0x00])); // SOCKS5 greeting, no-auth
        });
        sock.on('data', (chunk) => {
          out = Buffer.concat([out, chunk]);
          if (stage === 0 && out.length >= 2) {
            expect(out[0]).toBe(0x05);
            expect(out[1]).toBe(0x00);
            out = Buffer.alloc(0);
            stage = 1;
            const req = Buffer.alloc(10);
            req[0] = 0x05;
            req[1] = 0x01; // CONNECT
            req[2] = 0x00;
            req[3] = 0x01; // IPv4
            req[4] = 127;
            req[5] = 0;
            req[6] = 0;
            req[7] = 1;
            req.writeUInt16BE(echoPort, 8);
            sock.write(req);
          } else if (stage === 1 && out.length >= 10) {
            expect(out[0]).toBe(0x05);
            expect(out[1]).toBe(0x00); // succeeded
            out = Buffer.alloc(0);
            stage = 2;
            sock.write('PING-MTPROTO');
          } else if (stage === 2 && out.length >= 17) {
            sock.destroy();
            resolve(out.toString('utf8'));
          }
        });
        sock.on('error', reject);
      });

      expect(receivedTarget).toBe(`127.0.0.1:${echoPort}`);
      expect(receivedAuth).toBe(`Proxy-Authorization: Basic ${Buffer.from('alice:secret').toString('base64')}`);
      expect(reply).toBe('ECHO:PING-MTPROTO');
    } finally {
      await bridge.close();
      await new Promise<void>((res) => proxyServer.close(() => res()));
      await new Promise<void>((res) => echoServer.close(() => res()));
    }
  });
});

describe('TelegramConfigStore', () => {
  it('detects default credentials, syncs botToken with config.json, and redacts secrets in logs', async () => {
    const dir = makeTempDir('tg-cfg-');
    const db: Record<string, any> = {
      'config.json': { telegramBotToken: '123456:SHARED_TOKEN' }
    };
    const dataManager = {
      getData: vi.fn(async (key: string) => db[key] || null),
      saveData: vi.fn(async (key: string, val: any) => {
        db[key] = val;
      })
    };

    const store = new TelegramConfigStore(dataManager, dir);
    await store.load();
    expect(store.settings.botToken).toBe('123456:SHARED_TOKEN');
    expect(store.getPublicSettings().isUsingDefaultApi).toBe(true);

    await store.save({ botToken: '999:NEW_TOKEN', apiId: 12345, apiHash: 'abcdef' });
    expect(db['config.json'].telegramBotToken).toBe('999:NEW_TOKEN');
    expect(store.getPublicSettings().isUsingDefaultApi).toBe(false);
    expect(store.getCredentials().apiId).toBe(12345);
    expect(store.getCredentials(DEFAULT_API_ID, DEFAULT_API_HASH).isDefault).toBe(true);

    const logEntry = store.addLog('info', 'Test', 'save', {
      botToken: '999:NEW_TOKEN',
      apiHash: 'abcdef',
      password: 'pw',
      secret: 'sec',
      sessionString: 'sess',
      code: 'OK'
    });
    expect(logEntry.details).toEqual({
      botToken: '***',
      apiHash: '***',
      password: '***',
      secret: '***',
      sessionString: '***',
      code: 'OK'
    });

    store.cachePeerRecord('-1001234567890', {
      id: '-1001234567890',
      accessHash: '987654321',
      type: 'channel',
      username: 'DubStudio',
      title: 'DubStudio'
    });
    expect(store.getCachedPeerRecord('1234567890')?.id).toBe('-1001234567890');
    expect(store.getCachedPeerRecord('@dubstudio')?.id).toBe('-1001234567890');
  });
});

describe('TelegramEntityResolver', () => {
  it('parses BigInt and t.me links cleanly', () => {
    expect(toBigInt('123456789012345').toString()).toBe('123456789012345');
    expect(toBigInt('not-a-number').toString()).toBe('0');
    expect(normalizePeerInput('https://t.me/s/AnimeDubChannel')).toBe('@AnimeDubChannel');
    expect(normalizePeerInput('https://t.me/+inviteHash')).toBe('https://t.me/+inviteHash');
    expect(normalizePeerInput('https://t.me/joinchat/inviteHash')).toBe('https://t.me/joinchat/inviteHash');
    expect(normalizePeerInput('https://t.me/c/3892260207/2')).toBe('-1003892260207');
    expect(normalizePeerInput('https://t.me/c/3892260207/2/55?single')).toBe('-1003892260207');
    expect(normalizePeerInput('https://t.me/c/3892260207')).toBe('-1003892260207');
  });

  it('propagates AUTH_KEY_UNREGISTERED immediately in resolvePeer without warming dialogs', async () => {
    const dir = makeTempDir('tg-revoked-');
    const store = new TelegramConfigStore(null, dir);
    const resolver = new TelegramEntityResolver(store);
    const getDialogsSpy = vi.spyOn(resolver, 'getDialogs');

    const revokedClient = {
      invoke: vi.fn(async () => {
        const err: any = new Error('AUTH_KEY_UNREGISTERED');
        err.errorMessage = 'AUTH_KEY_UNREGISTERED';
        throw err;
      }),
      getInputEntity: vi.fn(async () => {
        const err: any = new Error('AUTH_KEY_UNREGISTERED');
        err.errorMessage = 'AUTH_KEY_UNREGISTERED';
        throw err;
      })
    };

    await expect(resolver.resolvePeer(revokedClient, '@some_channel')).rejects.toThrow(/Сессия Telegram устарела/);
    expect(getDialogsSpy).not.toHaveBeenCalled();
  });

  it('survives dialogs without messages and malformed items', async () => {
    const dir = makeTempDir('tg-ent-');
    const store = new TelegramConfigStore(null, dir);
    const resolver = new TelegramEntityResolver(store);

    const fakeClient = {
      getDialogs: vi.fn(async () => [
        null,
        {
          id: '-100555',
          title: 'Channel Without Message',
          isChannel: true,
          date: 1700000000,
          entity: { id: '555', className: 'Channel', broadcast: true, accessHash: '111', username: 'no_msg' }
        },
        {
          get id() {
            throw new Error('boom');
          }
        },
        {
          id: '-100777',
          title: 'Forum Group',
          isGroup: true,
          isChannel: true,
          message: { message: 'Привет', date: 1700000100 },
          entity: { id: '777', className: 'Channel', megagroup: true, forum: true, accessHash: '222' }
        }
      ])
    };

    const dialogs = await resolver.getDialogs(fakeClient, 50);
    expect(dialogs).toHaveLength(2);
    expect(dialogs[0].id).toBe('-100555');
    expect(dialogs[0].lastMessage).toBe('');
    expect(dialogs[1].isForum).toBe(true);
    expect(dialogs[1].lastMessage).toBe('Привет');
  });

  it('returns empty topics on CHANNEL_FORUM_MISSING but rethrows real errors', async () => {
    const dir = makeTempDir('tg-top-');
    const store = new TelegramConfigStore(null, dir);
    const resolver = new TelegramEntityResolver(store);
    resolver.rememberEntity('-100555', { id: '555', className: 'Channel', accessHash: '111' });

    const clientMissing = {
      getInputEntity: vi.fn(async () => ({ className: 'InputPeerChannel' })),
      invoke: vi.fn(async () => {
        const err: any = new Error('CHANNEL_FORUM_MISSING');
        err.errorMessage = 'CHANNEL_FORUM_MISSING';
        throw err;
      })
    };
    const emptyRes = await resolver.getForumTopics(clientMissing, '-100555');
    expect(emptyRes).toEqual({ success: true, isForum: false, topics: [] });

    const clientDenied = {
      getInputEntity: vi.fn(async () => ({ className: 'InputPeerChannel' })),
      invoke: vi.fn(async () => {
        const err: any = new Error('CHANNEL_PRIVATE');
        err.errorMessage = 'CHANNEL_PRIVATE';
        throw err;
      })
    };
    await expect(resolver.getForumTopics(clientDenied, '-100555')).rejects.toThrow(/Нет доступа/);
  });
});

describe('TelegramMessagingAndPostsService', () => {
  it('uses MTProto first and falls back to Bot API automatically in auto mode', async () => {
    const dir = makeTempDir('tg-msg-');
    const store = new TelegramConfigStore(null, dir);
    store.settings.botToken = '123:BOT_TOKEN';
    store.settings.senderMode = 'auto';

    const resolver = {
      resolvePeer: vi.fn(async () => ({ className: 'InputPeerChannel' }))
    };
    const client = {
      sendMessage: vi.fn(async () => {
        throw new Error('CHAT_WRITE_FORBIDDEN');
      })
    };
    const authEngine = {
      ensureConnected: vi.fn(async () => true),
      client,
      callBotApiJson: vi.fn(async () => ({ message_id: 777 })),
      callBotApiMultipart: vi.fn()
    };

    const service = new TelegramMessagingAndPostsService(store, resolver, authEngine);
    const res = await service.sendPost({
      targetPeer: '@mychannel',
      topicId: 9,
      text: '<b>Релиз</b>',
      parseMode: 'html'
    });

    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(authEngine.callBotApiJson).toHaveBeenCalledWith('123:BOT_TOKEN', 'sendMessage', {
      chat_id: '@mychannel',
      text: '<b>Релиз</b>',
      disable_notification: false,
      parse_mode: 'HTML',
      message_thread_id: 9
    });
    expect(res).toMatchObject({
      success: true,
      via: 'bot',
      messageId: 777,
      fallbackFrom: 'mtproto'
    });
  });

  it('retries as plain text on ENTITY_PARSE_ERROR and sends media via Bot API multipart', async () => {
    const dir = makeTempDir('tg-media-');
    const imgPath = path.join(dir, 'poster.png');
    fs.writeFileSync(imgPath, Buffer.from([137, 80, 78, 71]));

    const store = new TelegramConfigStore(null, dir);
    store.settings.botToken = '123:BOT_TOKEN';
    store.settings.senderMode = 'bot';

    const authEngine = {
      ensureConnected: vi.fn(async () => false),
      client: null,
      callBotApiJson: vi.fn(),
      callBotApiMultipart: vi
        .fn()
        .mockRejectedValueOnce(new Error("Bad Request: can't parse entities"))
        .mockResolvedValueOnce({ message_id: 321 })
    };

    const service = new TelegramMessagingAndPostsService(store, {}, authEngine);
    const res = await service.sendPost({
      targetPeer: '@mychannel',
      text: 'Bad <unclosed',
      parseMode: 'html',
      mediaPath: imgPath
    });

    expect(res).toEqual({ success: true, via: 'bot', messageId: 321 });
    expect(authEngine.callBotApiMultipart).toHaveBeenCalledTimes(2);
    expect(authEngine.callBotApiMultipart.mock.calls[0][1]).toBe('sendPhoto');
    expect(authEngine.callBotApiMultipart.mock.calls[0][2].parse_mode).toBe('HTML');
    expect(authEngine.callBotApiMultipart.mock.calls[1][2].parse_mode).toBeUndefined();

    await expect(
      service.sendPost({
        targetPeer: '@mychannel',
        text: 'Delayed',
        scheduleDate: new Date(Date.now() + 600000).toISOString()
      })
    ).rejects.toThrow(/MTProto/);
  });
});

describe('TelegramAuthEngine QR flow', () => {
  it('migrates DC on LoginTokenMigrateTo and completes authorization on LoginTokenSuccess', async () => {
    const dir = makeTempDir('tg-auth-');
    const store = new TelegramConfigStore(null, dir);
    const resolver = { getDialogs: vi.fn(async () => []) };
    const engine = new TelegramAuthEngine(store, resolver);

    const mockClient = {
      connected: true,
      session: { save: () => 'SAVED_SESSION_STRING_123456' },
      _switchDC: vi.fn(async () => {}),
      removeEventHandler: vi.fn(),
      invoke: vi.fn(async (req: any) => {
        if (req.className === 'auth.ExportLoginToken') {
          return {
            className: 'auth.LoginTokenMigrateTo',
            dcId: 4,
            token: Buffer.from('migrate-tok')
          };
        }
        if (req.className === 'auth.ImportLoginToken') {
          return {
            className: 'auth.LoginTokenSuccess',
            authorization: {
              user: { id: 42, firstName: 'Curator', username: 'curator_dub', phone: '79990001122' }
            }
          };
        }
        throw new Error(`Unexpected invoke: ${req.className}`);
      })
    };

    engine.client = mockClient;
    engine.qrState.active = true;
    engine.qrState.status = 'waiting_scan';

    await engine._exportAndCheckQrToken(true);

    expect(mockClient._switchDC).toHaveBeenCalledWith(4);
    expect(engine.status).toBe('connected');
    expect(engine.qrState.status).toBe('authorized');
    expect(engine.me?.username).toBe('curator_dub');
    expect(store.settings.sessionString).toBe('SAVED_SESSION_STRING_123456');
  });

  it('transitions to password_required on SESSION_PASSWORD_NEEDED and stops polling on API_ID_PUBLISHED_FLOOD', async () => {
    const dir = makeTempDir('tg-auth-err-');
    const store = new TelegramConfigStore(null, dir);
    const resolver = { getDialogs: vi.fn(async () => []) };
    const engine = new TelegramAuthEngine(store, resolver);

    engine.client = {
      connected: true,
      removeEventHandler: vi.fn(),
      invoke: vi.fn(async (req: any) => {
        if (req.className === 'auth.ExportLoginToken') {
          const err: any = new Error('SESSION_PASSWORD_NEEDED');
          err.errorMessage = 'SESSION_PASSWORD_NEEDED';
          throw err;
        }
        if (req.className === 'account.GetPassword') {
          return { hint: 'my hint' };
        }
        throw new Error(`Unexpected ${req.className}`);
      })
    };
    engine.qrState.active = true;
    engine.qrState.status = 'waiting_scan';

    await engine._exportAndCheckQrToken(true);
    expect(engine.status).toBe('password_required');
    expect(engine.qrState.status).toBe('password_required');
    expect(engine.qrState.passwordHint).toBe('my hint');

    // Now test fatal API_ID_PUBLISHED_FLOOD
    engine.status = 'disconnected';
    engine.qrState.active = true;
    engine.qrState.status = 'waiting_scan';
    engine.qrState.qrDataUrl = '';
    engine.client.invoke = vi.fn(async () => {
      const err: any = new Error('API_ID_PUBLISHED_FLOOD');
      err.errorMessage = 'API_ID_PUBLISHED_FLOOD';
      throw err;
    });

    await engine._exportAndCheckQrToken(true);
    expect(engine.qrState.active).toBe(false);
    expect(engine.qrState.status).toBe('error');
    expect(engine.qrState.errorCode).toBe('API_ID_PUBLISHED_FLOOD');
    expect(engine.qrState.error).toContain('my.telegram.org');
  });

  it('aborts hung RPCs on disconnect, enforces timeouts, resets state on revocation, and blocks ensureConnected during QR', async () => {
    const dir = makeTempDir('tg-guard-');
    const store = new TelegramConfigStore(null, dir);
    await store.save({ sessionString: 'STALE_SESSION_STRING_123456789' });
    const resolver = { clearCache: vi.fn() };
    const engine = new TelegramAuthEngine(store, resolver);

    // 1. ensureConnected must return false while QR login is active
    engine.qrState.active = true;
    engine.status = 'disconnected';
    expect(await engine.ensureConnected()).toBe(false);
    engine.qrState.active = false;

    // 2. disconnectClient immediately rejects hung RPCs
    engine.status = 'connected';
    engine.client = {
      connected: true,
      disconnect: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
      removeEventHandler: vi.fn()
    };
    const hungPromise = engine.runWithClientGuard(
      'getForumTopics',
      () => new Promise(() => {}),
      10000
    );
    await engine.disconnectClient();
    await expect(hungPromise).rejects.toThrow(/переподключено|закрыто/);

    // 3. runWithClientGuard enforces timeout
    engine.status = 'connected';
    engine.client = {
      connected: true,
      disconnect: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
      removeEventHandler: vi.fn()
    };
    await expect(
      engine.runWithClientGuard('getForumTopics', () => new Promise(() => {}), 30)
    ).rejects.toThrow(/TIMEOUT|Не удалось подключиться/);

    // 4. Session revoked resets status, me, cache, and stored sessionString
    engine.me = { id: '1', firstName: 'Test', lastName: '', username: 'test', phone: '' };
    await expect(
      engine.runWithClientGuard('getForumTopics', async () => {
        const err: any = new Error('AUTH_KEY_UNREGISTERED');
        err.errorMessage = 'AUTH_KEY_UNREGISTERED';
        throw err;
      })
    ).rejects.toThrow(/Сессия Telegram устарела/);

    expect(engine.status).toBe('disconnected');
    expect(engine.me).toBeNull();
    expect(engine.client).toBeNull();
    expect(store.settings.sessionString).toBe('');
    expect(resolver.clearCache).toHaveBeenCalled();
  });
});
