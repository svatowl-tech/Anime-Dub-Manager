const fs = require('fs');
const net = require('net');
const path = require('path');
const https = require('https');

const DEFAULT_PROXY_CONFIG = {
  enabled: false,
  type: 'none', // 'none' | 'socks5' | 'http' | 'mtproxy'
  host: '',
  port: 1080,
  username: '',
  password: '',
  secret: ''
};

function normalizeTransportMode(mode) {
  const v = String(mode || 'auto').trim().toLowerCase();
  if (v === 'tcp' || v === 'wss' || v === 'auto') return v;
  return 'auto';
}

function normalizeSenderMode(mode) {
  const v = String(mode || 'auto').trim().toLowerCase();
  if (v === 'mtproto' || v === 'bot' || v === 'auto') return v;
  return 'auto';
}

function normalizeProxyConfig(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_PROXY_CONFIG };
  }
  const typeRaw = String(raw.type || 'none').trim().toLowerCase();
  const type = ['socks5', 'http', 'mtproxy'].includes(typeRaw) ? typeRaw : 'none';
  const host = String(raw.host || '').trim();
  const parsedPort = Number(raw.port);
  const defaultPort = type === 'http' ? 8080 : type === 'mtproxy' ? 443 : 1080;
  const port = Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? Math.floor(parsedPort) : defaultPort;
  const enabled = Boolean(raw.enabled) && type !== 'none' && Boolean(host);

  return {
    enabled,
    type,
    host,
    port,
    username: String(raw.username || '').trim(),
    password: String(raw.password || ''),
    secret: String(raw.secret || '').trim()
  };
}

function buildProxyUrl(proxy) {
  const cfg = normalizeProxyConfig(proxy);
  if (!cfg.enabled) return null;
  if (cfg.type === 'mtproxy') return null;

  const auth = cfg.username
    ? `${encodeURIComponent(cfg.username)}:${encodeURIComponent(cfg.password || '')}@`
    : '';
  const scheme = cfg.type === 'http' ? 'http' : 'socks5h';
  return `${scheme}://${auth}${cfg.host}:${cfg.port}`;
}

function buildGramJsProxy(proxy) {
  const cfg = normalizeProxyConfig(proxy);
  if (!cfg.enabled) return null;

  if (cfg.type === 'mtproxy') {
    if (!cfg.secret) {
      throw new Error('Для MTProxy необходимо указать секретный ключ (secret)');
    }
    return {
      ip: cfg.host,
      port: cfg.port,
      secret: cfg.secret,
      MTProxy: true,
      timeout: 12
    };
  }

  if (cfg.type === 'socks5') {
    const out = {
      ip: cfg.host,
      port: cfg.port,
      socksType: 5,
      MTProxy: false,
      timeout: 12
    };
    if (cfg.username) {
      out.username = cfg.username;
      out.password = cfg.password || '';
    }
    return out;
  }

  // HTTP proxy requires our local SOCKS5 -> HTTP CONNECT bridge
  return null;
}

function createHttpsAgentForProxy(proxy) {
  const cfg = normalizeProxyConfig(proxy);
  if (!cfg.enabled || cfg.type === 'mtproxy') return undefined;

  const proxyUrl = buildProxyUrl(cfg);
  if (!proxyUrl) return undefined;

  if (cfg.type === 'socks5') {
    const mod = require('socks-proxy-agent');
    const SocksProxyAgent = mod.SocksProxyAgent || mod.default || mod;
    return new SocksProxyAgent(proxyUrl);
  }

  if (cfg.type === 'http') {
    const mod = require('https-proxy-agent');
    const HttpsProxyAgent = mod.HttpsProxyAgent || mod.default || mod;
    return new HttpsProxyAgent(proxyUrl);
  }

  return undefined;
}

/**
 * Starts a tiny local SOCKS5 loopback server that tunnels each outgoing TCP connection
 * through an upstream HTTP CONNECT proxy (supporting optional Basic auth and all Telegram DCs).
 */
function startHttpConnectSocksBridge(proxy) {
  const cfg = normalizeProxyConfig(proxy);
  if (!cfg.enabled || cfg.type !== 'http') {
    return Promise.resolve(null);
  }

  return new Promise((resolve, reject) => {
    const sockets = new Set();

    const server = net.createServer((clientSocket) => {
      sockets.add(clientSocket);
      let stage = 'greeting'; // 'greeting' | 'request' | 'tunnel'
      let buffer = Buffer.alloc(0);
      let upstreamSocket = null;

      const cleanup = () => {
        sockets.delete(clientSocket);
        if (upstreamSocket) {
          upstreamSocket.destroy();
          upstreamSocket = null;
        }
        clientSocket.destroy();
      };

      clientSocket.on('error', cleanup);
      clientSocket.on('close', () => {
        sockets.delete(clientSocket);
        if (upstreamSocket) {
          upstreamSocket.destroy();
          upstreamSocket = null;
        }
      });

      const sendSocksFail = (replyCode = 0x05) => {
        if (!clientSocket.destroyed) {
          clientSocket.write(Buffer.from([0x05, replyCode, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        }
        cleanup();
      };

      const openHttpTunnel = (targetHost, targetPort) => {
        upstreamSocket = net.connect({ host: cfg.host, port: cfg.port });
        upstreamSocket.setTimeout(15000);
        let respBuf = Buffer.alloc(0);
        let connected = false;

        upstreamSocket.on('connect', () => {
          const authHeader = cfg.username
            ? `Proxy-Authorization: Basic ${Buffer.from(`${cfg.username}:${cfg.password || ''}`).toString('base64')}\r\n`
            : '';
          const req =
            `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` +
            `Host: ${targetHost}:${targetPort}\r\n` +
            authHeader +
            `Proxy-Connection: keep-alive\r\n\r\n`;
          upstreamSocket.write(req);
        });

        upstreamSocket.on('data', (chunk) => {
          if (connected) return;
          respBuf = Buffer.concat([respBuf, chunk]);
          const headerEnd = respBuf.indexOf('\r\n\r\n');
          if (headerEnd === -1) {
            if (respBuf.length > 16384) sendSocksFail(0x01);
            return;
          }

          const headerStr = respBuf.slice(0, headerEnd).toString('ascii');
          const statusLine = headerStr.split('\r\n')[0] || '';
          const statusMatch = statusLine.match(/HTTP\/\d\.\d\s+(\d+)/);
          const statusCode = statusMatch ? Number(statusMatch[1]) : 0;

          if (statusCode < 200 || statusCode >= 300) {
            sendSocksFail(0x05);
            return;
          }

          connected = true;
          stage = 'tunnel';
          upstreamSocket.setTimeout(0);

          if (!clientSocket.destroyed) {
            clientSocket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          }

          const leftover = respBuf.slice(headerEnd + 4);
          if (leftover.length > 0 && !clientSocket.destroyed) {
            clientSocket.write(leftover);
          }

          clientSocket.pipe(upstreamSocket);
          upstreamSocket.pipe(clientSocket);
        });

        upstreamSocket.on('timeout', () => sendSocksFail(0x04));
        upstreamSocket.on('error', () => sendSocksFail(0x05));
        upstreamSocket.on('close', () => {
          if (!clientSocket.destroyed) clientSocket.destroy();
        });
      };

      clientSocket.on('data', (chunk) => {
        if (stage === 'tunnel') return;
        buffer = Buffer.concat([buffer, chunk]);

        if (stage === 'greeting') {
          if (buffer.length < 2) return;
          if (buffer[0] !== 0x05) return cleanup();
          const nMethods = buffer[1];
          if (buffer.length < 2 + nMethods) return;
          buffer = buffer.slice(2 + nMethods);
          stage = 'request';
          clientSocket.write(Buffer.from([0x05, 0x00]));
          if (buffer.length === 0) return;
        }

        if (stage === 'request') {
          if (buffer.length < 4) return;
          const ver = buffer[0];
          const cmd = buffer[1];
          const atyp = buffer[3];
          if (ver !== 0x05 || cmd !== 0x01) {
            return sendSocksFail(0x07);
          }

          let targetHost = '';
          let targetPort = 0;
          let needed = 0;

          if (atyp === 0x01) {
            // IPv4
            needed = 4 + 4 + 2;
            if (buffer.length < needed) return;
            targetHost = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
            targetPort = buffer.readUInt16BE(8);
          } else if (atyp === 0x03) {
            // Domain
            if (buffer.length < 5) return;
            const len = buffer[4];
            needed = 5 + len + 2;
            if (buffer.length < needed) return;
            targetHost = buffer.slice(5, 5 + len).toString('utf8');
            targetPort = buffer.readUInt16BE(5 + len);
          } else if (atyp === 0x04) {
            // IPv6
            needed = 4 + 16 + 2;
            if (buffer.length < needed) return;
            const parts = [];
            for (let i = 0; i < 8; i++) {
              parts.push(buffer.readUInt16BE(4 + i * 2).toString(16));
            }
            targetHost = `[${parts.join(':')}]`;
            targetPort = buffer.readUInt16BE(20);
          } else {
            return sendSocksFail(0x08);
          }

          stage = 'connecting';
          buffer = Buffer.alloc(0);
          openHttpTunnel(targetHost, targetPort);
        }
      });
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        close: () =>
          new Promise((res) => {
            for (const s of sockets) {
              try {
                s.destroy();
              } catch {}
            }
            sockets.clear();
            server.close(() => res());
          })
      });
    });
  });
}

function detectBotMediaSpec(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (['.jpg', '.jpeg'].includes(ext)) {
    return { method: 'sendPhoto', field: 'photo', mime: 'image/jpeg' };
  }
  if (ext === '.png') {
    return { method: 'sendPhoto', field: 'photo', mime: 'image/png' };
  }
  if (ext === '.webp') {
    return { method: 'sendDocument', field: 'document', mime: 'image/webp' };
  }
  if (['.mp4', '.mov', '.m4v'].includes(ext)) {
    return { method: 'sendVideo', field: 'video', mime: 'video/mp4' };
  }
  if (['.mp3', '.mpeg'].includes(ext)) {
    return { method: 'sendAudio', field: 'audio', mime: 'audio/mpeg' };
  }
  if (ext === '.wav') {
    return { method: 'sendAudio', field: 'audio', mime: 'audio/wav' };
  }
  if (ext === '.flac') {
    return { method: 'sendAudio', field: 'audio', mime: 'audio/flac' };
  }
  if (['.ogg', '.oga', '.opus'].includes(ext)) {
    return { method: 'sendAudio', field: 'audio', mime: 'audio/ogg' };
  }
  if (ext === '.m4a' || ext === '.aac') {
    return { method: 'sendAudio', field: 'audio', mime: 'audio/mp4' };
  }
  return { method: 'sendDocument', field: 'document', mime: 'application/octet-stream' };
}

function buildBotMultipartBody(fields = {}, fileSpec = null) {
  const boundary = `----DubStudioTgBoundary${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`;
  const chunks = [];

  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    chunks.push(
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${key}"\r\n\r\n` +
          `${String(value)}\r\n`,
        'utf8'
      )
    );
  }

  if (fileSpec && fileSpec.buffer && fileSpec.field && fileSpec.fileName) {
    const safeFileName = String(fileSpec.fileName).replace(/["\r\n]/g, '_');
    const mime = fileSpec.mime || 'application/octet-stream';
    chunks.push(
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${fileSpec.field}"; filename="${safeFileName}"\r\n` +
          `Content-Type: ${mime}\r\n\r\n`,
        'utf8'
      )
    );
    chunks.push(Buffer.from(fileSpec.buffer));
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));

  return {
    boundary,
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(chunks)
  };
}

function probeTcpTarget(host, port, timeoutMs = 5000) {
  const started = Date.now();
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let done = false;

    const finish = (ok, error = null) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ ok, latencyMs: Date.now() - started, error });
    };

    socket.setTimeout(timeoutMs);
    socket.on('connect', () => finish(true));
    socket.on('timeout', () => finish(false, 'TIMEOUT'));
    socket.on('error', (err) => finish(false, err.code || err.message || 'ERROR'));
  });
}

function probeHttpsTarget(hostname, reqPath, agent, timeoutMs = 6000) {
  const started = Date.now();
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok, statusCode = 0, error = null) => {
      if (done) return;
      done = true;
      resolve({ ok, statusCode, latencyMs: Date.now() - started, error });
    };

    const req = https.request(
      {
        hostname,
        port: 443,
        path: reqPath,
        method: 'GET',
        agent,
        timeout: timeoutMs,
        headers: {
          'User-Agent': 'DubStudio-Telegram-Probe/1.0'
        }
      },
      (res) => {
        res.resume();
        res.on('end', () => finish(res.statusCode > 0 && res.statusCode < 500, res.statusCode));
      }
    );

    req.on('timeout', () => {
      req.destroy();
      finish(false, 0, 'TIMEOUT');
    });
    req.on('error', (err) => finish(false, 0, err.code || err.message || 'ERROR'));
    req.end();
  });
}

async function probeNetworkDiagnostics({ proxy, transportMode = 'auto', botToken = '' } = {}) {
  const cfg = normalizeProxyConfig(proxy);
  const mode = normalizeTransportMode(transportMode);
  const results = {
    transportMode: mode,
    proxyEnabled: cfg.enabled,
    proxyType: cfg.type,
    proxyReachable: null,
    mtprotoTcp: null,
    mtprotoWss: null,
    botApi: null,
    recommendedTransport: mode,
    summary: ''
  };

  let httpsAgent;
  try {
    httpsAgent = createHttpsAgentForProxy(cfg);
  } catch (err) {
    results.summary = `Ошибка конфигурации прокси: ${err.message}`;
    return results;
  }

  // 1. Check proxy port reachability if enabled
  if (cfg.enabled) {
    results.proxyReachable = await probeTcpTarget(cfg.host, cfg.port, 5000);
    if (!results.proxyReachable.ok) {
      results.summary = `Прокси ${cfg.host}:${cfg.port} недоступен (${results.proxyReachable.error}). Проверьте адрес, порт и что прокси-сервер запущен.`;
      return results;
    }
  }

  // 2. Check MTProto TCP DC2
  if (cfg.enabled && cfg.type === 'socks5') {
    const started = Date.now();
    try {
      const { SocksClient } = require('socks');
      const info = await SocksClient.createConnection({
        proxy: {
          host: cfg.host,
          port: cfg.port,
          type: 5,
          userId: cfg.username || undefined,
          password: cfg.username ? cfg.password || '' : undefined
        },
        command: 'connect',
        destination: { host: '149.154.167.51', port: 443 },
        timeout: 6000
      });
      info.socket.destroy();
      results.mtprotoTcp = { ok: true, latencyMs: Date.now() - started, error: null };
    } catch (err) {
      results.mtprotoTcp = {
        ok: false,
        latencyMs: Date.now() - started,
        error: err.code || err.message || 'SOCKS_ERROR'
      };
    }
  } else if (cfg.enabled && cfg.type === 'mtproxy') {
    results.mtprotoTcp = results.proxyReachable;
  } else if (cfg.enabled && cfg.type === 'http') {
    results.mtprotoTcp = await probeHttpsTarget('149.154.167.51', '/', httpsAgent, 6000);
  } else {
    results.mtprotoTcp = await probeTcpTarget('149.154.167.51', 443, 5000);
  }

  // 3. Check WSS endpoint (venus.web.telegram.org)
  if (!cfg.enabled || cfg.type !== 'mtproxy') {
    results.mtprotoWss = await probeHttpsTarget('venus.web.telegram.org', '/apiws', httpsAgent, 6000);
  }

  // 4. Check Bot API (api.telegram.org)
  const cleanBot = String(botToken || '').trim();
  const botPath = cleanBot ? `/bot${cleanBot}/getMe` : '/';
  results.botApi = await probeHttpsTarget('api.telegram.org', botPath, httpsAgent, 6000);

  if (results.mtprotoTcp?.ok && results.mtprotoWss?.ok) {
    results.recommendedTransport = mode === 'wss' ? 'wss' : 'tcp';
    results.summary = 'Связь с серверами Telegram стабильна (доступны и TCP MTProto, и WSS).';
  } else if (!results.mtprotoTcp?.ok && results.mtprotoWss?.ok) {
    results.recommendedTransport = 'wss';
    results.summary =
      'Прямой TCP MTProto недоступен, но WSS отвечает! Рекомендуется переключить транспорт в режим «WSS» или «Авто».';
  } else if (results.mtprotoTcp?.ok && !results.mtprotoWss?.ok) {
    results.recommendedTransport = 'tcp';
    results.summary = 'TCP MTProto доступен, а WSS не отвечает. Используйте режим «TCP» или «Авто».';
  } else if (results.botApi?.ok) {
    results.recommendedTransport = 'wss';
    results.summary =
      'MTProto недоступен, но api.telegram.org отвечает. Посты через резервный Bot API будут работать; для личного аккаунта попробуйте SOCKS5/HTTP прокси.';
  } else {
    results.recommendedTransport = mode;
    results.summary = cfg.enabled
      ? 'Через указанный прокси серверы Telegram не отвечают. Проверьте тип прокси и авторизацию.'
      : 'Серверы Telegram не отвечают напрямую. Настройте SOCKS5/HTTP прокси или MTProxy.';
  }

  return results;
}

module.exports = {
  DEFAULT_PROXY_CONFIG,
  normalizeProxyConfig,
  normalizeTransportMode,
  normalizeSenderMode,
  buildProxyUrl,
  buildGramJsProxy,
  createHttpsAgentForProxy,
  startHttpConnectSocksBridge,
  detectBotMediaSpec,
  buildBotMultipartBody,
  probeNetworkDiagnostics
};
