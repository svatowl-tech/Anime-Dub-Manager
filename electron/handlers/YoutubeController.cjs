let electronModule = {};
try {
  electronModule = require('electron');
} catch (_) {}
const getElectron = () => electronModule;
const path = require('path');
const fs = require('fs/promises');
const fsSync = require('fs');
const log = require('electron-log');
const { execFile } = require('child_process');
const ytdlConstants = require('youtube-dl-exec/src/constants');
const ytdlArgs = require('youtube-dl-exec/src/index').args;
const { wrapIpcHandler } = require('../lib/IpcWrapper.cjs');
const { convertSrtToAss } = require('../services/subtitleService.cjs');
const { trackProcess, killPidTree } = require('../lib/ProcessTracker.cjs');

const ALLOWED_HEADER_NAMES = new Set(['referer', 'user-agent', 'origin', 'accept-language']);
const ALLOWED_CONTAINERS = new Set(['mp4', 'mkv', 'webm']);
const ALLOWED_AUDIO_FORMATS = new Set(['wav', 'flac', 'mp3', 'm4a', 'opus']);
const ALLOWED_SUB_MODES = new Set(['ass', 'srt', 'embed']);

const activeJobs = new Map(); // jobId -> { status, percent, speed, eta, stage, error, child, cancelled, videoFile, subFile, updatedAt }

function isSafeDownloadUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function sanitizeHeaders(rawHeaders) {
  if (!rawHeaders || typeof rawHeaders !== 'object') return [];
  const result = [];
  for (const [k, v] of Object.entries(rawHeaders)) {
    const name = String(k || '').trim();
    if (!ALLOWED_HEADER_NAMES.has(name.toLowerCase())) continue;
    const value = String(v || '').replace(/[\r\n]+/g, ' ').trim();
    if (!value || value.length > 512) continue;
    // Prevent CLI flag smuggling
    result.push(`${name}:${value}`);
  }
  return result;
}

function getYtDlpBinaryPath() {
  const { app } = getElectron();
  const candidates = [
    ytdlConstants.YOUTUBE_DL_PATH,
    ytdlConstants.YOUTUBE_DL_PATH ? ytdlConstants.YOUTUBE_DL_PATH.replace('app.asar', 'app.asar.unpacked') : null,
    path.join(process.resourcesPath || '', 'bin', ytdlConstants.YOUTUBE_DL_FILE || 'yt-dlp'),
    path.join(__dirname, '..', '..', 'assets', 'bin', ytdlConstants.YOUTUBE_DL_FILE || 'yt-dlp'),
    app && typeof app.getAppPath === 'function' ? path.join(app.getAppPath(), 'assets', 'bin', ytdlConstants.YOUTUBE_DL_FILE || 'yt-dlp') : null,
  ];

  for (const p of candidates) {
    if (p && fsSync.existsSync(p)) {
      try {
        if (process.platform !== 'win32') {
          fsSync.chmodSync(p, 0o755);
        }
      } catch (_) {}
      return p;
    }
  }

  return ytdlConstants.YOUTUBE_DL_PATH;
}

function resolveAvailableFfmpeg() {
  try {
    const { getFfmpegPath } = require('../services/ffmpegService.cjs');
    const p = getFfmpegPath();
    if (p && typeof p === 'string' && fsSync.existsSync(p)) {
      return p;
    }
  } catch (_) {}
  return null;
}

/**
 * Pure helper to build yt-dlp flags for VidBee-style download options.
 * Always forces `ignoreConfig: true` and sanitizes headers / format selectors.
 */
function buildYtDlpDownloadArgs(options = {}) {
  const mode = ['video_audio', 'video_only', 'audio_only'].includes(options.mode)
    ? options.mode
    : 'video_audio';
  const formatId = typeof options.formatId === 'string' && options.formatId.trim()
    ? options.formatId.trim()
    : '';
  const heightPreset = typeof options.heightPreset === 'string' ? options.heightPreset.trim() : 'best';
  const container = ALLOWED_CONTAINERS.has(String(options.container || '').toLowerCase())
    ? String(options.container).toLowerCase()
    : '';
  const audioFormat = ALLOWED_AUDIO_FORMATS.has(String(options.audioFormat || '').toLowerCase())
    ? String(options.audioFormat).toLowerCase()
    : 'wav';
  const subLang = typeof options.subLang === 'string' ? options.subLang.trim() : 'none';
  const subMode = ALLOWED_SUB_MODES.has(String(options.subMode || '').toLowerCase())
    ? String(options.subMode).toLowerCase()
    : 'ass';
  const includeAutoSubs = options.includeAutoSubs !== false;
  const embedMetadata = Boolean(options.embedMetadata);
  const outputTemplate = typeof options.outputTemplate === 'string' ? options.outputTemplate : '';

  const flags = {
    ignoreConfig: true,
    noWarnings: true,
    noCheckCertificates: true,
    newline: true,
  };

  if (outputTemplate) {
    flags.output = outputTemplate;
  }

  if (options.ffmpegLocation && typeof options.ffmpegLocation === 'string') {
    flags.ffmpegLocation = options.ffmpegLocation;
  }

  // Build format selector
  if (mode === 'audio_only') {
    flags.format = formatId || 'bestaudio/best';
    flags.extractAudio = true;
    flags.audioFormat = audioFormat;
    if (audioFormat === 'mp3' || audioFormat === 'm4a' || audioFormat === 'opus') {
      flags.audioQuality = 0;
    }
  } else if (mode === 'video_only') {
    if (formatId) {
      flags.format = formatId;
    } else if (/^\d{3,4}$/.test(heightPreset)) {
      flags.format = `bestvideo[height<=${heightPreset}]/best[height<=${heightPreset}]/best`;
    } else {
      flags.format = 'bestvideo/best';
    }
    if (container) {
      flags.remuxVideo = container;
    }
  } else {
    // video_audio
    if (formatId) {
      flags.format = formatId.includes('+') ? formatId : `${formatId}+bestaudio/${formatId}/best`;
    } else if (/^\d{3,4}$/.test(heightPreset)) {
      flags.format = `bestvideo[height<=${heightPreset}]+bestaudio/best[height<=${heightPreset}]/best`;
    } else {
      flags.format = 'bestvideo+bestaudio/best';
    }
    if (container) {
      flags.mergeOutputFormat = container;
    }
  }

  // Subtitles
  if (subLang && subLang !== 'none') {
    flags.writeSub = true;
    if (includeAutoSubs) {
      flags.writeAutoSub = true;
    }
    if (subLang === 'all') {
      flags.subLangs = 'all';
    } else {
      flags.subLangs = subLang;
    }

    if (subMode === 'embed' && mode !== 'audio_only') {
      flags.embedSubs = true;
      flags.convertSubs = 'srt';
    } else {
      flags.convertSubs = 'srt';
    }
  }

  if (embedMetadata) {
    flags.embedMetadata = true;
  }

  const safeHeaders = sanitizeHeaders(options.headers);
  if (safeHeaders.length > 0) {
    flags.addHeader = safeHeaders;
  }

  return flags;
}

/**
 * Parses a single yt-dlp stdout/stderr line for download progress and stage info.
 */
function parseYtDlpProgressLine(line) {
  const clean = String(line || '').trim();
  if (!clean) return null;

  const dlMatch = clean.match(
    /^\[download\]\s+(\d+(?:\.\d+)?)%(?:\s+of\s+~?([\d.]+\s*[KMGTP]?i?B))?(?:\s+at\s+([\d.]+\s*[KMGTP]?i?B\/s))?(?:\s+ETA\s+([\d:]+|Unknown))?/i
  );
  if (dlMatch) {
    return {
      percent: Math.min(100, Math.max(0, parseFloat(dlMatch[1]))),
      totalSize: dlMatch[2] || '',
      speed: dlMatch[3] || '',
      eta: dlMatch[4] || '',
      stage: 'downloading',
    };
  }

  if (/^\[Merger\]/i.test(clean) || /^\[VideoRemuxer\]/i.test(clean)) {
    return { stage: 'merging', percent: 99 };
  }
  if (/^\[ExtractAudio\]/i.test(clean)) {
    return { stage: 'extracting_audio', percent: 99 };
  }
  if (/^\[EmbedSubtitle\]/i.test(clean) || /^\[SubtitlesConvertor\]/i.test(clean)) {
    return { stage: 'processing_subs', percent: 99 };
  }
  if (/^\[download\]\s+100%/i.test(clean)) {
    return { stage: 'postprocessing', percent: 100 };
  }
  return null;
}

function sanitizeJobState(job) {
  if (!job) return null;
  return {
    jobId: job.jobId,
    status: job.status,
    percent: job.percent || 0,
    totalSize: job.totalSize || '',
    speed: job.speed || '',
    eta: job.eta || '',
    stage: job.stage || 'starting',
    error: job.error || null,
    videoFile: job.videoFile || null,
    subFile: job.subFile || null,
    updatedAt: job.updatedAt || Date.now(),
  };
}

function emitProgress(getMainWindow, job) {
  job.updatedAt = Date.now();
  const payload = sanitizeJobState(job);
  try {
    const win = typeof getMainWindow === 'function' ? getMainWindow() : getMainWindow;
    if (win && !win.isDestroyed() && win.webContents) {
      win.webContents.send('ytdlp-download-progress', payload);
    }
  } catch (_) {}
}

function safeYtDlp(url, flags, { onLine, onSpawn, parseJson } = {}) {
  return new Promise((resolve, reject) => {
    const effectiveFlags = { ...flags, ignoreConfig: true };
    const args = [url].concat(ytdlArgs(effectiveFlags));
    const binPath = getYtDlpBinaryPath();

    const child = execFile(binPath, args, { maxBuffer: 1024 * 1024 * 50, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const error = new Error(err.message || stderr || 'yt-dlp execution error');
        error.code = err.code;
        error.stderr = stderr;
        error.stdout = stdout;
        error.killed = Boolean(err.killed);
        return reject(error);
      }

      if (parseJson || effectiveFlags.dumpSingleJson || effectiveFlags.dumpJson) {
        try {
          resolve(JSON.parse(stdout));
        } catch (e) {
          resolve(stdout);
        }
      } else {
        resolve(stdout);
      }
    });

    trackProcess(child);
    if (typeof onSpawn === 'function') onSpawn(child);

    if (typeof onLine === 'function') {
      let stdoutBuf = '';
      let stderrBuf = '';
      const flush = (chunk, isErr) => {
        const str = String(chunk || '');
        if (isErr) {
          stderrBuf += str;
          const lines = stderrBuf.split(/\r?\n|\r/);
          stderrBuf = lines.pop() || '';
          lines.forEach((l) => onLine(l));
        } else {
          stdoutBuf += str;
          const lines = stdoutBuf.split(/\r?\n|\r/);
          stdoutBuf = lines.pop() || '';
          lines.forEach((l) => onLine(l));
        }
      };
      if (child.stdout) child.stdout.on('data', (c) => flush(c, false));
      if (child.stderr) child.stderr.on('data', (c) => flush(c, true));
    }
  });
}

async function safeYtDlpWithFallback(url, flags, cookiesPath, hooks = {}) {
  if (cookiesPath && cookiesPath.trim()) {
    log.info(`[Youtube] Using custom cookies file: ${cookiesPath}`);
    return await safeYtDlp(url, { ...flags, cookies: cookiesPath.trim() }, hooks);
  }

  try {
    return await safeYtDlp(url, flags, hooks);
  } catch (err) {
    if (err?.killed || hooks?.isCancelled?.()) {
      throw new Error('Загрузка отменена пользователем');
    }
    const stderr = String(err.stderr || '');
    if (stderr.includes('Sign in') || stderr.includes('bot')) {
      log.warn('[Youtube] Sign-in required. Retrying with browser cookies...');

      const browsers = ['chrome', 'edge', 'firefox', 'brave', 'opera', 'vivaldi'];
      for (const browser of browsers) {
        if (hooks?.isCancelled?.()) {
          throw new Error('Загрузка отменена пользователем');
        }
        try {
          log.info(`[Youtube] Trying cookies from ${browser}...`);
          return await safeYtDlp(url, { ...flags, cookiesFromBrowser: browser }, hooks);
        } catch (cookieErr) {
          log.warn(`[Youtube] Failed with ${browser} cookies:`, cookieErr.stderr || cookieErr.message);
        }
      }

      throw new Error('Для скачивания этого видео требуется авторизация на YouTube. Укажите путь к файлу cookies.txt в Настройках приложения (экспортируйте его из браузера с помощью расширения Get cookies.txt LOCALLY).');
    }

    throw err;
  }
}

function sanitizeBaseFilename(name) {
  const cleaned = String(name || 'download')
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, '_')
    .replace(/\.+$/g, '')
    .trim();
  return cleaned || 'download';
}

async function downloadWithYtDlp({
  url,
  formatId,
  heightPreset,
  mode = 'video_audio',
  container,
  audioFormat,
  subLang = 'none',
  subMode = 'ass',
  includeAutoSubs = true,
  embedMetadata = false,
  headers,
  targetDir,
  baseFilename,
  jobId,
  getData,
  getMainWindow,
}) {
  if (!isSafeDownloadUrl(url)) {
    throw new Error('Некорректная ссылка для скачивания (поддерживаются только http/https)');
  }

  const config = typeof getData === 'function' ? await getData('config.json') : {};
  const { app } = getElectron();
  const baseDir = config?.baseDir || (app && typeof app.getPath === 'function' ? app.getPath('userData') : process.cwd());
  const fullTargetDir = path.isAbsolute(targetDir || '') ? targetDir : path.join(baseDir, targetDir || 'downloads');
  const safeName = sanitizeBaseFilename(baseFilename);
  await fs.mkdir(fullTargetDir, { recursive: true });

  const resolvedJobId = jobId && typeof jobId === 'string' && jobId.trim()
    ? jobId.trim()
    : `ytdlp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const job = {
    jobId: resolvedJobId,
    status: 'running',
    percent: 0,
    totalSize: '',
    speed: '',
    eta: '',
    stage: 'starting',
    error: null,
    child: null,
    cancelled: false,
    videoFile: null,
    subFile: null,
    updatedAt: Date.now(),
  };
  activeJobs.set(resolvedJobId, job);
  emitProgress(getMainWindow, job);

  const ffmpegLocation = resolveAvailableFfmpeg();
  const flags = buildYtDlpDownloadArgs({
    mode,
    formatId,
    heightPreset,
    container,
    audioFormat,
    subLang,
    subMode,
    includeAutoSubs,
    embedMetadata,
    headers,
    ffmpegLocation,
    outputTemplate: path.join(fullTargetDir, `${safeName}.%(ext)s`),
  });

  try {
    const cookiesPath = config?.youtubeCookiesPath || '';
    await safeYtDlpWithFallback(url.trim(), flags, cookiesPath, {
      isCancelled: () => job.cancelled,
      onSpawn: (child) => {
        job.child = child;
      },
      onLine: (line) => {
        const parsed = parseYtDlpProgressLine(line);
        if (!parsed) return;
        if (parsed.percent !== undefined) job.percent = parsed.percent;
        if (parsed.totalSize) job.totalSize = parsed.totalSize;
        if (parsed.speed) job.speed = parsed.speed;
        if (parsed.eta) job.eta = parsed.eta;
        if (parsed.stage) job.stage = parsed.stage;
        emitProgress(getMainWindow, job);
      },
    });

    if (job.cancelled) {
      job.status = 'cancelled';
      job.stage = 'cancelled';
      emitProgress(getMainWindow, job);
      throw new Error('Загрузка отменена пользователем');
    }

    const files = await fs.readdir(fullTargetDir);
    let videoFile = null;
    let subFile = null;

    const mediaRegex = /\.(mp4|mkv|webm|ts|mov|avi|wav|flac|mp3|m4a|opus|ogg)$/i;

    for (const file of files) {
      if (!file.startsWith(safeName)) continue;
      const lower = file.toLowerCase();
      if (lower.endsWith('.srt') || lower.endsWith('.vtt')) {
        const rawSubPath = path.join(fullTargetDir, file);
        if (subMode === 'ass') {
          const assPath = path.join(fullTargetDir, file.replace(/\.(srt|vtt)$/i, '.ass'));
          await convertSrtToAss(rawSubPath, assPath);
          try {
            await fs.unlink(rawSubPath);
          } catch (_) {}
          subFile = assPath;
        } else {
          subFile = rawSubPath;
        }
      } else if (mediaRegex.test(file) && !lower.endsWith('.part')) {
        videoFile = path.join(fullTargetDir, file);
      }
    }

    job.status = 'completed';
    job.percent = 100;
    job.stage = 'completed';
    job.videoFile = videoFile;
    job.subFile = subFile;
    job.child = null;
    emitProgress(getMainWindow, job);

    return {
      jobId: resolvedJobId,
      videoFile,
      subFile,
    };
  } catch (err) {
    if (job.cancelled) {
      job.status = 'cancelled';
      job.stage = 'cancelled';
      job.error = null;
    } else {
      job.status = 'error';
      job.stage = 'error';
      job.error = err?.message || 'Ошибка загрузки';
    }
    job.child = null;
    emitProgress(getMainWindow, job);
    throw err;
  }
}

async function fetchMediaInfo(url, getData) {
  if (!isSafeDownloadUrl(url)) {
    throw new Error('Пустая или некорректная ссылка (поддерживаются только http/https)');
  }

  const config = await getData('config.json');
  const cookiesPath = config?.youtubeCookiesPath || '';

  const info = await safeYtDlpWithFallback(url.trim(), {
    dumpSingleJson: true,
    noWarnings: true,
    noCheckCertificates: true,
    noPlaylist: true,
  }, cookiesPath);

  if (!info) {
    throw new Error('Не удалось получить информацию о видео (пустой ответ от yt-dlp)');
  }

  const formatsList = Array.isArray(info.formats) ? info.formats : [];

  return {
    id: info.id || '',
    title: info.title || 'Media',
    duration: info.duration || 0,
    thumbnail: info.thumbnail || '',
    uploader: info.uploader || info.channel || '',
    webpage_url: info.webpage_url || url.trim(),
    formats: formatsList.map((f) => ({
      format_id: f.format_id || '',
      ext: f.ext || '',
      resolution: f.resolution || '',
      height: f.height || null,
      fps: f.fps || null,
      vcodec: f.vcodec || 'none',
      acodec: f.acodec || 'none',
      filesize: f.filesize || f.filesize_approx || null,
      format_note: f.format_note || '',
    })),
    subtitles: info.subtitles || {},
    automatic_captions: info.automatic_captions || {},
  };
}

function registerYoutubeHandlers(getData, getMainWindow, _taskQueue) {
  const handleGetInfo = wrapIpcHandler(async (_event, url) => {
    log.info(`[YtDlp] Fetching info for: ${url}`);
    try {
      return await fetchMediaInfo(url, getData);
    } catch (err) {
      log.error('[YtDlp] Error fetching info:', err);
      throw err;
    }
  });

  const handleDownload = wrapIpcHandler(async (_event, payload = {}) => {
    log.info(`[YtDlp] Downloading ${payload.url} to ${payload.targetDir} (mode: ${payload.mode || 'video_audio'}, format: ${payload.formatId || payload.heightPreset || 'best'}, sub: ${payload.subLang || 'none'})`);
    try {
      return await downloadWithYtDlp({
        ...payload,
        getData,
        getMainWindow,
      });
    } catch (err) {
      log.error('[YtDlp] Download error:', err);
      throw err;
    }
  });

  const { ipcMain } = getElectron();
  if (!ipcMain || typeof ipcMain.handle !== 'function') return;

  // Backwards-compatible YouTube channels
  ipcMain.handle('youtube-get-info', handleGetInfo);
  ipcMain.handle('youtube-download', handleDownload);

  // Extended VidBee-style yt-dlp channels
  ipcMain.handle('ytdlp-get-info', handleGetInfo);
  ipcMain.handle('ytdlp-download', handleDownload);

  ipcMain.handle('ytdlp-get-progress', wrapIpcHandler(async (_event, jobId) => {
    if (jobId) {
      return sanitizeJobState(activeJobs.get(String(jobId)));
    }
    return Array.from(activeJobs.values())
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, 20)
      .map(sanitizeJobState);
  }));

  ipcMain.handle('ytdlp-cancel-download', wrapIpcHandler(async (_event, jobId) => {
    const job = activeJobs.get(String(jobId || ''));
    if (!job) {
      return { cancelled: false };
    }
    job.cancelled = true;
    if (job.child && job.child.pid) {
      try {
        killPidTree(job.child.pid);
      } catch (_) {}
      try {
        job.child.kill('SIGKILL');
      } catch (_) {}
    }
    job.status = 'cancelled';
    job.stage = 'cancelled';
    emitProgress(getMainWindow, job);
    return { cancelled: true, jobId: job.jobId };
  }));
}

module.exports = {
  registerYoutubeHandlers,
  downloadWithYtDlp,
  buildYtDlpDownloadArgs,
  sanitizeHeaders,
  parseYtDlpProgressLine,
};
