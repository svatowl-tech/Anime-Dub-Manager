const crypto = require('crypto');
const https = require('https');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const log = require('electron-log');
const { trackProcess } = require('../lib/ProcessTracker.cjs');

const DEFAULT_API_URL = 'https://api.allanime.day/api';
const FALLBACK_API_URLS = [
  'https://api.allanime.day/api',
  'https://allanime.default.workers.dev/api',
];
const ALLANIME_REFERER = 'https://allmanga.to/';
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_KEY_SEED = 'anbbpo';

const SEARCH_GQL = `query ($search: SearchInput, $limit: Int, $page: Int, $translationType: VaildTranslationTypeEnumType, $countryOrigin: VaildCountryOriginEnumType) {
  shows(search: $search, limit: $limit, page: $page, translationType: $translationType, countryOrigin: $countryOrigin) {
    edges {
      _id
      name
      englishName
      nativeName
      thumbnail
      availableEpisodes
      availableEpisodesDetail
    }
  }
}`;

const EPISODES_GQL = `query ($showId: String!) {
  show(_id: $showId) {
    _id
    name
    englishName
    nativeName
    thumbnail
    availableEpisodes
    availableEpisodesDetail
  }
}`;

const STREAM_GQL = `query ($showId: String!, $translationType: VaildTranslationTypeEnumType!, $episodeString: String!) {
  episode(showId: $showId, translationType: $translationType, episodeString: $episodeString) {
    episodeString
    sourceUrls
    notes
  }
}`;

function isSafeHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function normalizeApiUrl(rawUrl) {
  const candidate = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : DEFAULT_API_URL;
  if (!isSafeHttpUrl(candidate)) {
    throw new Error('Некорректный адрес API ani-cli (поддерживаются только http/https)');
  }
  return candidate.replace(/\/+$/, '');
}

function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function stripAnsi(str) {
  return String(str || '').replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '');
}

/**
 * Decode AllAnime obfuscated `sourceUrl`:
 * - Hex pairs prefixed with `--` are XORed with `0x38`.
 * - `/clock` endpoint references are rewritten to `/clock.json`.
 */
function decodeAllAnimeSourceUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let decoded = raw.trim();

  if (decoded.startsWith('--')) {
    const hex = decoded.slice(2);
    if (/^[0-9a-fA-F]+$/.test(hex) && hex.length % 2 === 0) {
      let out = '';
      for (let i = 0; i < hex.length; i += 2) {
        out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ 0x38);
      }
      decoded = out;
    }
  }

  // Rewrite /clock -> /clock.json (classic AllAnime JSON link endpoint)
  if (decoded.startsWith('/clock') && !decoded.startsWith('/clock.json')) {
    decoded = decoded.replace(/^\/clock(?=\?|$|\/)/, '/clock.json');
  } else if (/^https?:\/\/[^/]+\/clock(?=\?|$)/i.test(decoded)) {
    decoded = decoded.replace(/\/clock(?=\?|$)/i, '/clock.json');
  }

  return decoded;
}

/**
 * Decrypt AllAnime `tobeparsed` Base64 AES-256-GCM envelope.
 * Supports:
 * - Versioned buffer: [0x01][12-byte IV][ciphertext][16-byte auth tag]
 * - Unversioned buffer: [12-byte IV][ciphertext][16-byte auth tag]
 * Key is derived via SHA-256 of reversed `keySeed` (defaults to AllAnime public seed).
 */
function decryptToBeParsed(b64, keySeed = DEFAULT_KEY_SEED) {
  if (!b64 || typeof b64 !== 'string') {
    throw new Error('Empty tobeparsed payload');
  }

  const rawBuf = Buffer.from(b64.trim(), 'base64');
  if (rawBuf.length === 0) {
    throw new Error('Invalid base64 tobeparsed payload');
  }

  // Handle plain base64 JSON payloads defensively
  const asUtf8 = rawBuf.toString('utf8').trim();
  if (asUtf8.startsWith('{') || asUtf8.startsWith('[')) {
    try {
      return JSON.parse(asUtf8);
    } catch {
      // Continue to AES-256-GCM decryption
    }
  }

  const key = Buffer.isBuffer(keySeed) && keySeed.length === 32
    ? keySeed
    : crypto
        .createHash('sha256')
        .update(String(keySeed).split('').reverse().join(''), 'utf8')
        .digest();

  const tryDecryptSlice = (buf) => {
    if (buf.length <= 28) {
      throw new Error('Encrypted payload is too short for AES-256-GCM');
    }
    const iv = buf.subarray(0, 12);
    const authTag = buf.subarray(buf.length - 16);
    const ciphertext = buf.subarray(12, buf.length - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(decrypted);
  };

  if (rawBuf[0] === 0x01 && rawBuf.length > 29) {
    return tryDecryptSlice(rawBuf.subarray(1));
  }
  return tryDecryptSlice(rawBuf);
}

function buildAllAnimeSearchPayload(query, limit = 20) {
  const safeLimit = Math.max(1, Math.min(40, Number(limit) || 20));
  return {
    query: SEARCH_GQL,
    variables: {
      search: {
        allowAdult: false,
        allowUnknown: false,
        query: String(query || '').trim(),
      },
      limit: safeLimit,
      page: 1,
      translationType: 'sub',
      countryOrigin: 'ALL',
    },
  };
}

function buildAllAnimeEpisodesPayload(showId) {
  return {
    query: EPISODES_GQL,
    variables: {
      showId: String(showId || '').trim(),
    },
  };
}

function buildAllAnimeStreamPayload(showId, episodeString) {
  return {
    query: STREAM_GQL,
    variables: {
      showId: String(showId || '').trim(),
      translationType: 'sub',
      episodeString: String(episodeString || '').trim(),
    },
  };
}

function sortEpisodeNumbers(list) {
  return [...list].sort((a, b) => {
    const na = parseFloat(String(a));
    const nb = parseFloat(String(b));
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
    return String(a).localeCompare(String(b));
  });
}

/**
 * Strictly extracts ONLY `sub` episodes from an AllAnime show payload.
 */
function parseAllAnimeEpisodesResponse(json) {
  const show = json?.data?.show || json?.show || json;
  if (!show || typeof show !== 'object') {
    return { showId: '', title: '', episodes: [], subCount: 0 };
  }

  const subDetail = Array.isArray(show?.availableEpisodesDetail?.sub)
    ? show.availableEpisodesDetail.sub
    : [];

  const unique = Array.from(new Set(subDetail.map((ep) => String(ep).trim()).filter(Boolean)));
  const sorted = sortEpisodeNumbers(unique);

  return {
    showId: String(show._id || ''),
    title: String(show.englishName || show.name || show.nativeName || '').trim(),
    nativeName: String(show.nativeName || '').trim(),
    thumbnail: typeof show.thumbnail === 'string' ? show.thumbnail : '',
    episodes: sorted.map((epNum) => ({
      number: epNum,
      translationType: 'sub',
    })),
    subCount: sorted.length,
  };
}

/**
 * Parses AllAnime search response and keeps ONLY entries with `sub` episodes.
 */
function parseAllAnimeSearchResponse(json) {
  const edges = json?.data?.shows?.edges;
  if (!Array.isArray(edges)) return [];

  const results = [];
  for (const edge of edges) {
    if (!edge || typeof edge !== 'object') continue;
    const subCount = Number(edge?.availableEpisodes?.sub || 0);
    const subDetail = Array.isArray(edge?.availableEpisodesDetail?.sub)
      ? edge.availableEpisodesDetail.sub
      : [];
    const effectiveSubCount = Math.max(subCount, subDetail.length);
    if (effectiveSubCount <= 0) continue; // Strictly sub-only

    results.push({
      id: String(edge._id || ''),
      title: String(edge.englishName || edge.name || edge.nativeName || 'Untitled').trim(),
      originalTitle: String(edge.name || edge.nativeName || '').trim(),
      nativeTitle: String(edge.nativeName || '').trim(),
      thumbnail: typeof edge.thumbnail === 'string' ? edge.thumbnail : '',
      subEpisodesCount: effectiveSubCount,
      translationType: 'sub',
      source: 'builtin',
    });
  }
  return results;
}

function isAllAnimeCryptoError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('tobeparsed') ||
    msg.includes('unsupported state or unable to authenticate') ||
    msg.includes('aareq') ||
    msg.includes('x-build-id') ||
    msg.includes('decrypted') ||
    msg.includes('unexpected token') ||
    msg.includes('challenge')
  );
}

function formatCryptoFallbackError(originalErr) {
  const base =
    'AllAnime обновил защиту API (tobeparsed / x-build-id). Переключите режим на «Внешний ani-cli» и обновите утилиту командой ani-cli -U.';
  if (originalErr && originalErr.message) {
    return `${base} (${originalErr.message})`;
  }
  return base;
}

function httpRequestJson(targetUrl, { method = 'GET', body = null, headers = {}, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!isSafeHttpUrl(targetUrl)) {
      return reject(new Error('Недопустимый URL запроса'));
    }

    const parsed = new URL(targetUrl);
    const transport = parsed.protocol === 'https:' ? https : http;
    const payload = body ? JSON.stringify(body) : null;

    const reqHeaders = {
      'User-Agent': DEFAULT_USER_AGENT,
      Referer: ALLANIME_REFERER,
      Accept: 'application/json, text/plain, */*',
      ...headers,
    };
    if (payload) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }

    const req = transport.request(
      parsed,
      {
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            const err = new Error(`HTTP ${status} от AllAnime`);
            err.statusCode = status;
            err.body = text.slice(0, 400);
            return reject(err);
          }
          const trimmed = text.trim();
          if (trimmed.startsWith('<!DOCTYPE') || trimmed.startsWith('<html')) {
            return reject(new Error('AllAnime вернул HTML challenge вместо JSON'));
          }
          try {
            resolve(JSON.parse(trimmed));
          } catch (parseErr) {
            reject(new Error(`Не удалось разобрать JSON от AllAnime: ${parseErr.message}`));
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Таймаут запроса к AllAnime (${Math.round(timeoutMs / 1000)}с)`));
    });
    req.on('error', reject);

    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

async function graphqlRequest(payload, apiUrl) {
  const candidates = [];
  if (apiUrl && apiUrl.trim()) {
    candidates.push(normalizeApiUrl(apiUrl));
  }
  for (const fallback of FALLBACK_API_URLS) {
    if (!candidates.includes(fallback)) candidates.push(fallback);
  }

  let lastErr = null;
  for (const url of candidates) {
    try {
      const json = await httpRequestJson(url, {
        method: 'POST',
        body: payload,
        timeoutMs: 15000,
      });

      if (json && typeof json.tobeparsed === 'string') {
        return decryptToBeParsed(json.tobeparsed);
      }
      if (json?.data && typeof json.data.tobeparsed === 'string') {
        return decryptToBeParsed(json.data.tobeparsed);
      }
      return json;
    } catch (err) {
      lastErr = err;
      log.warn(`[AniCli] GraphQL request failed for ${url}:`, err.message);
    }
  }

  if (isAllAnimeCryptoError(lastErr)) {
    throw new Error(formatCryptoFallbackError(lastErr));
  }
  throw lastErr || new Error('Не удалось связаться с API AllAnime');
}

function guessQualityLabel(link) {
  if (!link || typeof link !== 'object') return 'auto';
  const raw = String(link.resolutionStr || link.quality || '').trim();
  if (raw) return raw;
  if (typeof link.link === 'string') {
    const m = link.link.match(/\b(2160|1440|1080|720|480|360)p?\b/i);
    if (m) return `${m[1]}p`;
  }
  return 'auto';
}

function qualityScore(quality) {
  const m = String(quality || '').match(/(\d{3,4})/);
  if (m) return parseInt(m[1], 10);
  if (/best|source|auto|hls/i.test(String(quality || ''))) return 900;
  return 0;
}

function normalizeSubtitleTracks(subtitles) {
  if (!Array.isArray(subtitles)) return [];
  return subtitles
    .map((s) => {
      const url = s?.src || s?.url || '';
      if (!isSafeHttpUrl(url)) return null;
      return {
        lang: String(s.lang || s.label || 'und').trim(),
        url: url.trim(),
      };
    })
    .filter(Boolean);
}

async function resolveSourceEntryToStreams(entry) {
  const provider = String(entry?.sourceName || 'AllAnime').trim();
  const rawUrl = entry?.sourceUrl;
  if (!rawUrl || typeof rawUrl !== 'string') return [];

  const decoded = decodeAllAnimeSourceUrl(rawUrl);
  if (!decoded) return [];

  // Direct media URL (no extra clock fetch needed)
  if (isSafeHttpUrl(decoded) && !/\/clock\.json(?:\?|$)/i.test(decoded)) {
    const isHls = /\.m3u8(\?|$)/i.test(decoded) || String(entry?.type || '').toLowerCase() === 'hls';
    return [
      {
        provider,
        url: decoded,
        quality: guessQualityLabel(entry),
        isHls,
        headers: {
          Referer: ALLANIME_REFERER,
          'User-Agent': DEFAULT_USER_AGENT,
        },
        subtitles: normalizeSubtitleTracks(entry?.subtitles),
        translationType: 'sub',
        source: 'builtin',
      },
    ];
  }

  // Relative or absolute /clock.json endpoint
  const clockUrl = decoded.startsWith('/')
    ? `https://allanime.day${decoded}`
    : decoded;

  if (!isSafeHttpUrl(clockUrl)) return [];

  try {
    const clockJson = await httpRequestJson(clockUrl, {
      method: 'GET',
      timeoutMs: 12000,
    });
    const links = Array.isArray(clockJson?.links) ? clockJson.links : [];
    const out = [];
    for (const item of links) {
      const mediaUrl = typeof item?.link === 'string' ? item.link.trim() : '';
      if (!isSafeHttpUrl(mediaUrl)) continue;
      const isHls = Boolean(item?.hls) || /\.m3u8(\?|$)/i.test(mediaUrl);
      const customRef = sanitizeHeaderValue(item?.headers?.Referer || item?.referer || ALLANIME_REFERER);
      const customUa = sanitizeHeaderValue(item?.headers?.['User-Agent'] || DEFAULT_USER_AGENT);
      out.push({
        provider,
        url: mediaUrl,
        quality: guessQualityLabel(item),
        isHls,
        headers: {
          Referer: customRef || ALLANIME_REFERER,
          'User-Agent': customUa || DEFAULT_USER_AGENT,
        },
        subtitles: normalizeSubtitleTracks(item?.subtitles),
        translationType: 'sub',
        source: 'builtin',
      });
    }
    return out;
  } catch (err) {
    log.debug(`[AniCli] Skipping unreachable mirror ${provider}: ${err.message}`);
    return [];
  }
}

function runExecFile(binPath, args, { timeoutMs = 15000, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      binPath,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024 * 10,
        windowsHide: true,
        env,
      },
      (err, stdout, stderr) => {
        if (err) {
          const e = new Error(err.message || stderr || 'Ошибка запуска внешней команды');
          e.code = err.code;
          e.stdout = stdout;
          e.stderr = stderr;
          return reject(e);
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    );
    trackProcess(child);
  });
}

function findExecutableInPath(name) {
  return new Promise((resolve) => {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    execFile(cmd, [name], { timeout: 4000, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      const firstLine = String(stdout)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && fs.existsSync(l));
      resolve(firstLine || null);
    });
  });
}

/**
 * Cross-platform detection of external `ani-cli` executable (Windows Git Bash / Scoop / POSIX PATH / customPath).
 */
async function detectExternalAniCli(customPath) {
  const candidates = [];
  if (customPath && typeof customPath === 'string' && customPath.trim()) {
    candidates.push(customPath.trim());
  }

  if (process.platform === 'win32') {
    const home = process.env.USERPROFILE || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    if (home) {
      candidates.push(
        path.join(home, 'scoop', 'shims', 'ani-cli.exe'),
        path.join(home, 'scoop', 'shims', 'ani-cli.cmd'),
        path.join(home, '.local', 'bin', 'ani-cli')
      );
    }
    candidates.push(
      path.join(programFiles, 'Git', 'usr', 'bin', 'bash.exe') // checked only when script path is provided
    );
  } else {
    candidates.push('/usr/local/bin/ani-cli', '/usr/bin/ani-cli', '/opt/homebrew/bin/ani-cli');
  }

  for (const candidate of candidates) {
    if (candidate.endsWith('bash.exe')) continue; // Shell wrapper handled separately below
    if (candidate && fs.existsSync(candidate)) {
      return { available: true, path: candidate, runner: 'direct' };
    }
  }

  const foundInPath = await findExecutableInPath('ani-cli');
  if (foundInPath) {
    return { available: true, path: foundInPath, runner: 'direct' };
  }

  if (process.platform === 'win32') {
    const bashPath = await findExecutableInPath('bash');
    const gitBash = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe');
    const resolvedBash = bashPath || (fs.existsSync(gitBash) ? gitBash : null);
    if (resolvedBash && customPath && fs.existsSync(customPath)) {
      return { available: true, path: customPath, runner: 'bash', bashPath: resolvedBash };
    }
  }

  return { available: false, path: null, runner: null };
}

/**
 * Parses stdout from external `ani-cli` invocations (strips ANSI codes, extracts URLs & optional titles/qualities).
 * Strictly ignores lines explicitly marked as `(dub)` or `[dub]`.
 */
function parseExternalAniCliOutput(stdout) {
  const cleaned = stripAnsi(stdout);
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const items = [];
  const seenUrls = new Set();

  for (const line of lines) {
    // Reject explicitly marked dub lines
    if (/\(\s*dub\s*\)|\[\s*dub\s*\]|\bdub\s+only\b/i.test(line)) {
      continue;
    }

    // Attempt JSON line first
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const obj = JSON.parse(line);
        const type = String(obj.translationType || obj.type || 'sub').toLowerCase();
        if (type === 'dub') continue;
        const url = obj.url || obj.link || '';
        if (isSafeHttpUrl(url) && !seenUrls.has(url)) {
          seenUrls.add(url);
          items.push({
            provider: String(obj.provider || obj.source || 'ani-cli'),
            url: url.trim(),
            quality: String(obj.quality || guessQualityLabel(obj)),
            isHls: Boolean(obj.isHls) || /\.m3u8(\?|$)/i.test(url),
            headers: {
              Referer: sanitizeHeaderValue(obj.referer || ALLANIME_REFERER),
              'User-Agent': DEFAULT_USER_AGENT,
            },
            subtitles: normalizeSubtitleTracks(obj.subtitles),
            translationType: 'sub',
            source: 'external',
          });
          continue;
        }
      } catch {
        // Fallback to plain line parsing
      }
    }

    const urlMatch = line.match(/https?:\/\/[^\s"'<>]+/i);
    if (urlMatch) {
      const url = urlMatch[0].replace(/[),.;]+$/, '');
      if (isSafeHttpUrl(url) && !seenUrls.has(url)) {
        seenUrls.add(url);
        const qualMatch = line.match(/\b(2160|1440|1080|720|480|360)p?\b/i);
        const beforeUrl = line.slice(0, urlMatch.index).replace(/[|\-:]+$/, '').trim();
        items.push({
          provider: beforeUrl ? beforeUrl.slice(0, 48) : 'ani-cli',
          url,
          quality: qualMatch ? `${qualMatch[1]}p` : 'auto',
          isHls: /\.m3u8(\?|$)/i.test(url),
          headers: {
            Referer: ALLANIME_REFERER,
            'User-Agent': DEFAULT_USER_AGENT,
          },
          subtitles: [],
          translationType: 'sub',
          source: 'external',
        });
      }
    }
  }

  return items;
}

async function runExternalAniCli(detected, cliArgs, timeoutMs = 25000) {
  if (!detected || !detected.available || !detected.path) {
    throw new Error('Внешняя утилита ani-cli не найдена в системе.');
  }
  const safeArgs = cliArgs.filter((a) => typeof a === 'string');
  if (detected.runner === 'bash' && detected.bashPath) {
    return await runExecFile(detected.bashPath, [detected.path, ...safeArgs], { timeoutMs });
  }
  // If path is a shell script on Windows and runner is direct, avoid EINVAL
  if (process.platform === 'win32' && !/\.(exe|cmd|bat)$/i.test(detected.path)) {
    const bashPath = await findExecutableInPath('bash');
    if (!bashPath) {
      throw new Error('Для запуска shell-скрипта ani-cli на Windows требуется Git Bash.');
    }
    return await runExecFile(bashPath, [detected.path, ...safeArgs], { timeoutMs });
  }
  return await runExecFile(detected.path, safeArgs, { timeoutMs });
}

async function getExternalStreams({ title, episodeNumber, customPath }) {
  const detected = await detectExternalAniCli(customPath);
  if (!detected.available) {
    throw new Error('Внешний ani-cli не установлен. Установите его или используйте встроенный режим.');
  }

  const safeTitle = String(title || '').trim();
  const safeEp = String(episodeNumber || '1').trim();
  if (!safeTitle) {
    throw new Error('Не указано название тайтла для внешнего ani-cli');
  }

  // Never pass --dub: strictly sub mode using -s (sub) / -e (episode) / --exit or -u (print link)
  const { stdout } = await runExternalAniCli(detected, [
    '--no-detach',
    '-u',
    '-e',
    safeEp,
    '-S',
    '1',
    safeTitle,
  ]);

  const streams = parseExternalAniCliOutput(stdout);
  if (streams.length === 0) {
    throw new Error('Внешний ani-cli не вернул прямых ссылок на видеопоток (sub).');
  }
  return streams;
}

async function searchShows({ query, mode = 'auto', apiUrl, aniCliPath } = {}) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    return { items: [], engine: mode === 'external' ? 'external' : 'builtin', warning: null };
  }

  if (mode === 'external') {
    const detected = await detectExternalAniCli(aniCliPath);
    if (!detected.available) {
      throw new Error('Внешний ani-cli не найден. Укажите путь к бинарнику в настройках вкладки или выберите «Авто».');
    }
    // External ani-cli requires interactive selection for search; wrap cleanly as direct-episode stub
    return {
      items: [
        {
          id: `ext:${cleanQuery}`,
          title: cleanQuery,
          originalTitle: cleanQuery,
          nativeTitle: '',
          thumbnail: '',
          subEpisodesCount: 0,
          translationType: 'sub',
          source: 'external',
        },
      ],
      engine: 'external',
      warning: 'Внешний режим передаёт запрос напрямую в установленный ani-cli при получении ссылки на серию.',
    };
  }

  try {
    const json = await graphqlRequest(buildAllAnimeSearchPayload(cleanQuery, 20), apiUrl);
    const items = parseAllAnimeSearchResponse(json);
    return { items, engine: 'builtin', warning: null };
  } catch (err) {
    if (mode === 'auto') {
      const detected = await detectExternalAniCli(aniCliPath);
      if (detected.available) {
        return {
          items: [
            {
              id: `ext:${cleanQuery}`,
              title: cleanQuery,
              originalTitle: cleanQuery,
              nativeTitle: '',
              thumbnail: '',
              subEpisodesCount: 0,
              translationType: 'sub',
              source: 'external',
            },
          ],
          engine: 'external',
          warning: `Встроенный API недоступен (${err.message}). Переключено на внешний ani-cli.`,
        };
      }
    }
    throw err;
  }
}

async function getEpisodes({ showId, mode = 'auto', apiUrl } = {}) {
  const cleanId = String(showId || '').trim();
  if (!cleanId) {
    throw new Error('Не указан идентификатор аниме');
  }
  if (cleanId.startsWith('ext:') || mode === 'external') {
    return {
      showId: cleanId,
      title: cleanId.replace(/^ext:/, ''),
      episodes: Array.from({ length: 24 }, (_, idx) => ({
        number: String(idx + 1),
        translationType: 'sub',
      })),
      subCount: 24,
      engine: 'external',
    };
  }

  const json = await graphqlRequest(buildAllAnimeEpisodesPayload(cleanId), apiUrl);
  const parsed = parseAllAnimeEpisodesResponse(json);
  return { ...parsed, engine: 'builtin' };
}

async function getStreamSources({ showId, episodeNumber, title, mode = 'auto', apiUrl, aniCliPath } = {}) {
  const epNum = String(episodeNumber || '').trim();
  if (!epNum) {
    throw new Error('Не указан номер серии');
  }

  if (mode === 'external' || String(showId || '').startsWith('ext:')) {
    const extStreams = await getExternalStreams({
      title: title || String(showId || '').replace(/^ext:/, ''),
      episodeNumber: epNum,
      customPath: aniCliPath,
    });
    return { streams: extStreams, engine: 'external', warning: null };
  }

  try {
    const json = await graphqlRequest(buildAllAnimeStreamPayload(showId, epNum), apiUrl);
    const sourceUrls = json?.data?.episode?.sourceUrls;
    if (!Array.isArray(sourceUrls) || sourceUrls.length === 0) {
      throw new Error('Потоки sub для этой серии не найдены во встроенном API AllAnime.');
    }

    const resolvedNested = await Promise.all(
      sourceUrls.slice(0, 12).map((entry) => resolveSourceEntryToStreams(entry))
    );
    const streams = resolvedNested
      .flat()
      .filter((s) => s && isSafeHttpUrl(s.url));

    // Deduplicate by URL and sort by quality desc
    const seen = new Set();
    const unique = [];
    for (const s of streams) {
      if (seen.has(s.url)) continue;
      seen.add(s.url);
      unique.push(s);
    }
    unique.sort((a, b) => qualityScore(b.quality) - qualityScore(a.quality));

    if (unique.length === 0) {
      throw new Error('Зеркала AllAnime не вернули рабочих ссылок sub.');
    }
    return { streams: unique, engine: 'builtin', warning: null };
  } catch (err) {
    if (mode === 'auto') {
      const detected = await detectExternalAniCli(aniCliPath);
      if (detected.available && title) {
        const extStreams = await getExternalStreams({
          title,
          episodeNumber: epNum,
          customPath: aniCliPath,
        });
        return {
          streams: extStreams,
          engine: 'external',
          warning: `Встроенный API не вернул поток (${err.message}). Использован внешний ani-cli.`,
        };
      }
    }
    throw err;
  }
}

async function getStatus(config = {}) {
  const aniCliPath = typeof config?.aniCliPath === 'string' ? config.aniCliPath : '';
  const apiUrl = normalizeApiUrl(config?.aniCliApiUrl || DEFAULT_API_URL);
  const mode = ['auto', 'builtin', 'external'].includes(config?.aniCliMode) ? config.aniCliMode : 'auto';
  const external = await detectExternalAniCli(aniCliPath);
  return {
    mode,
    apiUrl,
    aniCliPath,
    external,
    translationFilter: 'sub',
  };
}

module.exports = {
  DEFAULT_API_URL,
  ALLANIME_REFERER,
  DEFAULT_USER_AGENT,
  decodeAllAnimeSourceUrl,
  decryptToBeParsed,
  buildAllAnimeSearchPayload,
  buildAllAnimeEpisodesPayload,
  buildAllAnimeStreamPayload,
  parseAllAnimeSearchResponse,
  parseAllAnimeEpisodesResponse,
  parseExternalAniCliOutput,
  detectExternalAniCli,
  isAllAnimeCryptoError,
  isSafeHttpUrl,
  getStatus,
  searchShows,
  getEpisodes,
  getStreamSources,
};
