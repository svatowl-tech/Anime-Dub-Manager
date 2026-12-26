const path = require('path');
const fs = require('fs/promises');
const fsSync = require('fs');
const crypto = require('crypto');
const log = require('electron-log');
const YandexDiskService = require('./YandexDiskService.cjs');
const { sanitizeFolderName } = require('../lib/pathSanitizer.cjs');

const DEFAULT_CLIENT_ID = 'ba2d620516e94f91b713e1afaa74283e';
const DEFAULT_CLIENT_SECRET = 'd7bf8221a1a74aeea750887581de5ea6';
const DEFAULT_REDIRECT_URI = 'https://oauth.yandex.ru/verification_code';

const DELIVERABLE_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.avi', '.mov', '.webm',
  '.ass', '.srt', '.vtt',
  '.wav', '.flac', '.mp3', '.aac', '.m4a', '.ogg'
]);

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mkv', '.avi', '.mov', '.webm']);
const SUB_EXTENSIONS = new Set(['.ass', '.srt', '.vtt']);

function shouldExcludeDeliverableFileName(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (!lower || lower.startsWith('.')) return true;
  if (lower.startsWith('temp_')) return true;
  if (lower.endsWith('.tmp') || lower.endsWith('.raw') || lower.endsWith('.part') || lower.endsWith('.crdownload')) return true;
  if (lower.includes('slice')) return true;
  if (lower === 'экспорт_лог.txt' || lower === 'инфо_о_фиксах.txt' || lower.startsWith('export_log')) return true;
  if (lower === 'desktop.ini' || lower === 'thumbs.db') return true;
  const ext = path.extname(lower);
  if (!DELIVERABLE_EXTENSIONS.has(ext)) return true;
  return false;
}

async function collectCleanDeliverableFiles(exportDir) {
  if (!exportDir) return { files: [], totalBytes: 0 };
  const entries = await fs.readdir(exportDir, { withFileTypes: true }).catch(() => []);
  const files = [];
  let totalBytes = 0;

  for (const entry of entries) {
    // Strictly skip directories (such as "бэкап" or temporary subdirs)
    if (!entry.isFile()) continue;
    if (shouldExcludeDeliverableFileName(entry.name)) continue;

    const localPath = path.join(exportDir, entry.name);
    try {
      const st = await fs.stat(localPath);
      if (!st.isFile() || st.size <= 0) continue;
      files.push({
        localPath,
        fileName: entry.name,
        sizeBytes: st.size,
      });
      totalBytes += st.size;
    } catch (_) {
      // Skip unreadable entries safely
    }
  }

  // Deterministic clean order: videos first, then subtitles, then audio files alphabetically
  const getRank = (name) => {
    const ext = path.extname(name).toLowerCase();
    if (VIDEO_EXTENSIONS.has(ext)) return 0;
    if (SUB_EXTENSIONS.has(ext)) return 1;
    return 2;
  };
  files.sort((a, b) => {
    const rankDiff = getRank(a.fileName) - getRank(b.fileName);
    if (rankDiff !== 0) return rankDiff;
    return a.fileName.localeCompare(b.fileName, 'ru');
  });

  return { files, totalBytes };
}

function buildRemoteExportFolder(projectTitle, episodeNumber, role) {
  const safeProject = sanitizeFolderName(projectTitle || '') || 'Проект';
  const epNum = episodeNumber !== undefined && episodeNumber !== null && String(episodeNumber).trim() !== ''
    ? String(episodeNumber).trim()
    : '1';
  const roleFolder = role === 'DABBER' ? 'для озвучки' : 'для звукаря';
  // Always POSIX forward slashes for Yandex.Disk REST API
  return `disk:/AnimeDubManagerExports/${safeProject}/Серия_${epNum}/${roleFolder}`;
}

function createConfiguredYandexService(config = {}) {
  const clientId = config?.yandexClientId || process.env.YANDEX_CLIENT_ID || DEFAULT_CLIENT_ID;
  const clientSecret = config?.yandexClientSecret || process.env.YANDEX_CLIENT_SECRET || DEFAULT_CLIENT_SECRET;
  return new YandexDiskService(clientId, clientSecret, DEFAULT_REDIRECT_URI);
}

async function persistEpisodeYandexLink({ episode, yandexUrl, role, config = {}, getData, saveData, projectsData = [] }) {
  if (!episode || !yandexUrl || typeof getData !== 'function' || typeof saveData !== 'function') {
    return episode || null;
  }

  try {
    const episodes = await getData('episodes.json').catch(() => []);
    if (!Array.isArray(episodes)) return episode;

    let epIndex = episodes.findIndex(e => episode.id && e.id === episode.id);
    if (epIndex === -1 && episode.projectId !== undefined && episode.number !== undefined) {
      epIndex = episodes.findIndex(
        e => e.projectId === episode.projectId && String(e.number) === String(episode.number)
      );
    }

    const nowIso = new Date().toISOString();
    if (epIndex === -1) {
      return {
        ...episode,
        yandexUrl,
        ...(role === 'DABBER' ? { yandexUrlDubbers: yandexUrl } : { yandexUrlSoundEngineer: yandexUrl }),
        updatedAt: nowIso
      };
    }

    const updatedEpisode = {
      ...episodes[epIndex],
      yandexUrl,
      ...(role === 'DABBER' ? { yandexUrlDubbers: yandexUrl } : { yandexUrlSoundEngineer: yandexUrl }),
      updatedAt: nowIso
    };
    episodes[epIndex] = updatedEpisode;
    await saveData('episodes.json', episodes);

    // Mirror onto per-episode episode.json on disk when possible
    try {
      const baseDir = config?.baseDir;
      const projectsList = Array.isArray(projectsData) && projectsData.length > 0
        ? projectsData
        : await getData('projects.json').catch(() => []);
      const associatedProject = (projectsList || []).find(p => p.id === updatedEpisode.projectId) || episode.project;
      if (baseDir && associatedProject) {
        const ProjectScanner = require('../lib/ProjectScanner.cjs');
        if (typeof ProjectScanner.saveEpisodeJsonOnDisk === 'function') {
          await ProjectScanner.saveEpisodeJsonOnDisk(baseDir, associatedProject, updatedEpisode);
        }
      }
    } catch (diskErr) {
      log.warn('[ExportYandexUploadService] Failed saving episode.json with yandexUrl:', diskErr.message);
    }

    return updatedEpisode;
  } catch (err) {
    log.warn('[ExportYandexUploadService] Failed persisting episode yandexUrl:', err.message);
    return episode;
  }
}

async function uploadExportAndResolveLink({
  episode,
  exportDir,
  role = 'DABBER',
  config = {},
  getData,
  saveData,
  projectsData = [],
  onStageProgress,
  yandexService = null,
}) {
  const token = config?.yandexToken || config?.yandexDiskToken;
  if (!token) {
    throw new Error('Яндекс.Диск не подключен (подключите аккаунт в Настройках).');
  }

  if (!episode || !exportDir) {
    throw new Error('Не указаны данные серии или папка экспорта.');
  }

  const normalizedRole = role === 'SOUND_ENGINEER' ? 'SOUND_ENGINEER' : 'DABBER';
  const project = (Array.isArray(projectsData) ? projectsData : []).find(p => p.id === episode.projectId) || episode.project;
  const projectTitle = project?.title || 'Проект';

  const { files, totalBytes } = await collectCleanDeliverableFiles(exportDir);
  if (files.length === 0) {
    throw new Error('В папке экспорта не найдено готовых файлов для загрузки на Яндекс.Диск.');
  }

  const remoteFolder = buildRemoteExportFolder(projectTitle, episode.number, normalizedRole);
  const service = yandexService || createConfiguredYandexService(config);

  const emitProgress = (payload) => {
    if (typeof onStageProgress === 'function') {
      onStageProgress({
        role: normalizedRole,
        episodeId: episode.id,
        episodeNumber: episode.number,
        projectId: episode.projectId,
        remoteFolder,
        totalFiles: files.length,
        totalBytes,
        ...payload,
      });
    }
  };

  emitProgress({
    stage: 'preparing',
    currentFileIndex: 0,
    currentFileName: '',
    uploadedBytes: 0,
    percent: 2,
    message: 'Подготовка чистой папки на Яндекс.Диске...'
  });

  await service.cleanFolderExcept(
    token,
    remoteFolder,
    files.map(f => f.fileName)
  );

  const computeFileMd5 = (filePath) => new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5');
    const stream = fsSync.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
    stream.on('error', reject);
  });

  const formatMb = (bytes) => `${(Math.max(0, bytes) / (1024 * 1024)).toFixed(1)} МБ`;

  const existingRemoteByName = new Map();
  if (typeof service.listFolder === 'function') {
    try {
      const remoteItems = await service.listFolder(token, remoteFolder);
      for (const item of remoteItems || []) {
        if (item && item.type === 'file' && item.name) {
          existingRemoteByName.set(String(item.name), item);
        }
      }
    } catch (_) {
      // Non-fatal: proceed with full upload if listing fails
    }
  }

  let completedBytesBeforeFile = 0;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const remoteFilePath = `${remoteFolder}/${file.fileName}`;

    // Skip re-uploading files already present on Yandex.Disk with identical size and MD5
    const existingRemote = existingRemoteByName.get(file.fileName);
    if (
      existingRemote &&
      Number(existingRemote.size) === Number(file.sizeBytes) &&
      typeof existingRemote.md5 === 'string' &&
      existingRemote.md5.length === 32
    ) {
      try {
        const localMd5 = await computeFileMd5(file.localPath);
        if (localMd5 === existingRemote.md5.toLowerCase()) {
          log.info(`[ExportYandexUploadService] Skipping unchanged file already on Yandex.Disk: ${file.fileName}`);
          completedBytesBeforeFile += file.sizeBytes;
          emitProgress({
            stage: 'uploading',
            currentFileIndex: i + 1,
            currentFileName: file.fileName,
            uploadedBytes: completedBytesBeforeFile,
            percent: Math.min(90, 5 + Math.round((completedBytesBeforeFile / Math.max(1, totalBytes)) * 85)),
            message: `Уже загружено (${i + 1}/${files.length}): ${file.fileName}`
          });
          continue;
        }
      } catch (_) {
        // Proceed with upload if MD5 check fails
      }
    }

    emitProgress({
      stage: 'uploading',
      currentFileIndex: i + 1,
      currentFileName: file.fileName,
      uploadedBytes: completedBytesBeforeFile,
      percent: 5 + Math.round((completedBytesBeforeFile / Math.max(1, totalBytes)) * 85),
      message: `Загрузка на Яндекс.Диск (${i + 1}/${files.length}): ${file.fileName} (0.0 / ${formatMb(file.sizeBytes)})`
    });

    await service.uploadFile(token, file.localPath, remoteFilePath, {
      timeoutMs: 0,
      stallTimeoutMs: 180000,
      retries: 3,
      onUploadProgress: (fileLoadedBytes) => {
        const clampedLoaded = Math.min(fileLoadedBytes, file.sizeBytes);
        const cumulative = completedBytesBeforeFile + clampedLoaded;
        const pct = 5 + Math.round((cumulative / Math.max(1, totalBytes)) * 85);
        emitProgress({
          stage: 'uploading',
          currentFileIndex: i + 1,
          currentFileName: file.fileName,
          uploadedBytes: cumulative,
          percent: Math.min(90, pct),
          message: `Загрузка на Яндекс.Диск (${i + 1}/${files.length}): ${file.fileName} (${formatMb(clampedLoaded)} / ${formatMb(file.sizeBytes)})`
        });
      }
    });

    completedBytesBeforeFile += file.sizeBytes;
  }

  emitProgress({
    stage: 'publishing',
    currentFileIndex: files.length,
    currentFileName: '',
    uploadedBytes: totalBytes,
    percent: 94,
    message: 'Публикация папки и получение ссылки Яндекс.Диска...'
  });

  const { publicUrl } = await service.publishAndGetPublicUrl(token, remoteFolder);

  const updatedEpisode = await persistEpisodeYandexLink({
    episode,
    yandexUrl: publicUrl,
    role: normalizedRole,
    config,
    getData,
    saveData,
    projectsData
  });

  const uploadedFiles = files.map(f => f.fileName);

  emitProgress({
    stage: 'done',
    currentFileIndex: files.length,
    currentFileName: '',
    uploadedBytes: totalBytes,
    percent: 100,
    yandexUrl: publicUrl,
    uploadedFiles,
    message: 'Загрузка на Яндекс.Диск завершена!'
  });

  return {
    yandexUrl: publicUrl,
    remoteFolder,
    uploadedFiles,
    uploadedCount: uploadedFiles.length,
    totalBytes,
    role: normalizedRole,
    episode: updatedEpisode,
  };
}

module.exports = {
  shouldExcludeDeliverableFileName,
  collectCleanDeliverableFiles,
  buildRemoteExportFolder,
  createConfiguredYandexService,
  persistEpisodeYandexLink,
  uploadExportAndResolveLink,
};
