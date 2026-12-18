const { ipcMain } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const log = require('electron-log');
const { wrapIpcHandler } = require('../lib/IpcWrapper.cjs');
const AniCliService = require('../services/AniCliService.cjs');
const { downloadWithYtDlp } = require('./YoutubeController.cjs');
const { convertSrtToAss } = require('../services/subtitleService.cjs');

function sanitizeBaseName(name) {
  return String(name || 'raw_episode')
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, '_')
    .replace(/\.+$/g, '')
    .trim() || 'raw_episode';
}

function registerAniCliHandlers(getData, saveData, getMainWindow) {
  ipcMain.handle('anicli-get-status', wrapIpcHandler(async () => {
    const config = await getData('config.json');
    return await AniCliService.getStatus(config || {});
  }));

  ipcMain.handle('anicli-save-settings', wrapIpcHandler(async (_event, patch = {}) => {
    const config = (await getData('config.json')) || {};
    const updated = { ...config };

    if (['auto', 'builtin', 'external'].includes(patch.mode)) {
      updated.aniCliMode = patch.mode;
    }
    if (typeof patch.apiUrl === 'string') {
      const trimmed = patch.apiUrl.trim();
      if (trimmed && !AniCliService.isSafeHttpUrl(trimmed)) {
        throw new Error('Некорректный URL API (поддерживаются только http/https)');
      }
      updated.aniCliApiUrl = trimmed || AniCliService.DEFAULT_API_URL;
    }
    if (typeof patch.aniCliPath === 'string') {
      updated.aniCliPath = patch.aniCliPath.trim();
    }

    await saveData('config.json', updated);
    return await AniCliService.getStatus(updated);
  }));

  ipcMain.handle('anicli-search', wrapIpcHandler(async (_event, params = {}) => {
    const config = (await getData('config.json')) || {};
    return await AniCliService.searchShows({
      query: params.query || '',
      mode: params.mode || config.aniCliMode || 'auto',
      apiUrl: params.apiUrl || config.aniCliApiUrl || AniCliService.DEFAULT_API_URL,
      aniCliPath: params.aniCliPath !== undefined ? params.aniCliPath : config.aniCliPath,
    });
  }));

  ipcMain.handle('anicli-get-episodes', wrapIpcHandler(async (_event, params = {}) => {
    const config = (await getData('config.json')) || {};
    return await AniCliService.getEpisodes({
      showId: params.showId || '',
      mode: params.mode || config.aniCliMode || 'auto',
      apiUrl: params.apiUrl || config.aniCliApiUrl || AniCliService.DEFAULT_API_URL,
    });
  }));

  ipcMain.handle('anicli-get-streams', wrapIpcHandler(async (_event, params = {}) => {
    const config = (await getData('config.json')) || {};
    return await AniCliService.getStreamSources({
      showId: params.showId || '',
      episodeNumber: params.episodeNumber || '',
      title: params.title || '',
      mode: params.mode || config.aniCliMode || 'auto',
      apiUrl: params.apiUrl || config.aniCliApiUrl || AniCliService.DEFAULT_API_URL,
      aniCliPath: params.aniCliPath !== undefined ? params.aniCliPath : config.aniCliPath,
    });
  }));

  ipcMain.handle('anicli-download-episode', wrapIpcHandler(async (_event, params = {}) => {
    const {
      url,
      headers,
      subtitles,
      targetDir,
      baseFilename,
      mode = 'video_audio',
      container = 'mp4',
      audioFormat = 'wav',
      subLang = 'none',
      subMode = 'ass',
      jobId,
    } = params;

    if (!AniCliService.isSafeHttpUrl(url)) {
      throw new Error('Некорректная ссылка на поток ani-cli');
    }

    log.info(`[AniCli] Downloading stream to ${targetDir} (${baseFilename || 'raw'})`);
    const result = await downloadWithYtDlp({
      url,
      headers: headers || {
        Referer: AniCliService.ALLANIME_REFERER,
        'User-Agent': AniCliService.DEFAULT_USER_AGENT,
      },
      targetDir,
      baseFilename: sanitizeBaseName(baseFilename || 'raw_episode'),
      mode,
      container,
      audioFormat,
      subLang,
      subMode,
      includeAutoSubs: false,
      jobId,
      getData,
      getMainWindow,
    });

    // If upstream stream provided external subtitle URL and yt-dlp didn't produce one, download it best-effort
    if (!result.subFile && Array.isArray(subtitles) && subtitles.length > 0 && subLang !== 'none') {
      const preferred = subtitles.find((s) =>
        subLang === 'all' ? true : String(s.lang || '').toLowerCase().includes(String(subLang).toLowerCase())
      ) || subtitles[0];

      if (preferred && AniCliService.isSafeHttpUrl(preferred.url)) {
        try {
          const config = (await getData('config.json')) || {};
          const fullDir = path.isAbsolute(targetDir || '') ? targetDir : path.join(config.baseDir || '', targetDir || 'downloads');
          await fs.mkdir(fullDir, { recursive: true });
          const res = await fetch(preferred.url, {
            headers: {
              Referer: (headers && headers.Referer) || AniCliService.ALLANIME_REFERER,
              'User-Agent': (headers && headers['User-Agent']) || AniCliService.DEFAULT_USER_AGENT,
            },
          });
          if (res.ok) {
            const text = await res.text();
            const extMatch = preferred.url.match(/\.(vtt|srt|ass)(\?|$)/i);
            const ext = extMatch ? extMatch[1].toLowerCase() : 'vtt';
            const rawPath = path.join(fullDir, `${sanitizeBaseName(baseFilename || 'raw_episode')}.${ext}`);
            await fs.writeFile(rawPath, text, 'utf8');
            if (subMode === 'ass' && (ext === 'srt' || ext === 'vtt')) {
              const assPath = rawPath.replace(/\.(srt|vtt)$/i, '.ass');
              await convertSrtToAss(rawPath, assPath);
              try {
                await fs.unlink(rawPath);
              } catch (_) {}
              result.subFile = assPath;
            } else {
              result.subFile = rawPath;
            }
          }
        } catch (subErr) {
          log.warn('[AniCli] Failed to fetch external subtitle track:', subErr.message);
        }
      }
    }

    return result;
  }));
}

module.exports = { registerAniCliHandlers };
