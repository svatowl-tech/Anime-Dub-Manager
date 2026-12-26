const path = require('path');
const fs = require('fs/promises');
const fsSync = require('fs');
const log = require('electron-log');

const MIN_VALID_STEM_BYTES = 1000;
const STEMS_META_FILE = 'original_stems_meta.json';

const VOCALS_CANDIDATE_NAMES = [
  'original_vocals.wav',
  '00_original_vocals.wav',
  'original_vocals.flac',
  'orig_vocals.wav',
  'bs_roformer_original_vocals.wav',
  'htdemucs_original_vocals.wav',
  'uvr_original_vocals.wav',
  'stem_original_vocals.wav',
];

const INSTRUMENTAL_CANDIDATE_NAMES = [
  'original_instrumental.wav',
  '00_original_instrumental.wav',
  'original_instrumental.flac',
  'original_no_vocals.wav',
  'original_me.wav',
  'orig_instrumental.wav',
  'bs_roformer_original_instrumental.wav',
  'htdemucs_original_instrumental.wav',
  'uvr_original_instrumental.wav',
  'stem_original_instrumental.wav',
];

function isValidStemFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    return fsSync.existsSync(filePath) && fsSync.statSync(filePath).size > MIN_VALID_STEM_BYTES;
  } catch {
    return false;
  }
}

function getSafeUserDataDir() {
  try {
    const electron = require('electron');
    if (electron && electron.app && typeof electron.app.getPath === 'function') {
      return electron.app.getPath('userData');
    }
  } catch {
    // Running outside Electron main process (e.g. tests or CLI)
  }
  return process.cwd();
}

function enrichEpisodeWithProject(episode, projectsData) {
  if (!episode) return null;
  if (episode.project && episode.project.title) return episode;
  const list = Array.isArray(projectsData)
    ? projectsData
    : Array.isArray(projectsData?.projects)
      ? projectsData.projects
      : [];
  const project = list.find(
    (p) =>
      p &&
      (p.id === episode.projectId ||
        (Array.isArray(p.episodes) && p.episodes.some((e) => e && e.id === episode.id)))
  );
  return {
    ...episode,
    project: episode.project || project || { title: 'Project' },
  };
}

function readOriginalStemsMeta(dirs) {
  for (const dir of dirs) {
    if (!dir || typeof dir !== 'string') continue;
    const metaPath = path.join(dir, STEMS_META_FILE);
    try {
      if (fsSync.existsSync(metaPath)) {
        const raw = fsSync.readFileSync(metaPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {
      // Ignore malformed meta file
    }
  }
  return null;
}

async function writeOriginalStemsMeta(stemsDir, meta = {}) {
  if (!stemsDir || typeof stemsDir !== 'string') return null;
  try {
    await fs.mkdir(stemsDir, { recursive: true });
    const metaPath = path.join(stemsDir, STEMS_META_FILE);
    const payload = {
      modelId: meta.modelId || 'htdemucs',
      source: meta.source || 'qa',
      updatedAt: meta.updatedAt || new Date().toISOString(),
      hasVocals: Boolean(meta.hasVocals),
      hasInstrumental: Boolean(meta.hasInstrumental),
    };
    await fs.writeFile(metaPath, JSON.stringify(payload, null, 2), 'utf8');
    return metaPath;
  } catch (err) {
    log.warn('[OriginalStemsHelper] Could not write stems metadata:', err.message);
    return null;
  }
}

function resolveCandidateDirs({ episode, projectsData, config, baseDir, workingDir, epDir: providedEpDir, extraDirs = [] }) {
  const dirs = [];
  const addDir = (d) => {
    if (d && typeof d === 'string' && d.trim()) {
      const normalized = path.resolve(d.trim());
      if (!dirs.includes(normalized)) dirs.push(normalized);
    }
  };

  let epDir = providedEpDir || null;
  if (!epDir && episode) {
    try {
      const MixingPipelineService = require('../services/MixingPipelineService.cjs');
      const effectiveBaseDir = baseDir || (config && config.baseDir) || getSafeUserDataDir();
      const enriched = enrichEpisodeWithProject(episode, projectsData);
      epDir = MixingPipelineService.getEpisodeDir(enriched, effectiveBaseDir);
    } catch {
      epDir = null;
    }
  }

  // Canonical QA / Timing stems folder has highest priority
  if (epDir) {
    addDir(path.join(epDir, 'Тайминг', 'stems'));
  }
  if (workingDir) {
    addDir(path.join(workingDir, '00_исходные'));
    addDir(workingDir);
  }
  if (epDir) {
    addDir(path.join(epDir, 'Сведение', '00_исходные'));
    addDir(path.join(epDir, 'Сведение'));
    addDir(path.join(epDir, 'mixing', '00_исходные'));
    addDir(path.join(epDir, 'mixing'));
    addDir(path.join(epDir, 'Тайминг'));
  }
  if (episode?.folderPath) {
    addDir(path.join(episode.folderPath, 'Тайминг', 'stems'));
    addDir(episode.folderPath);
  }
  if (epDir) {
    addDir(epDir);
  }
  for (const extra of extraDirs) {
    addDir(extra);
  }

  return { dirs, epDir };
}

function findStemInDirs(dirs, candidateNames) {
  for (const dir of dirs) {
    for (const name of candidateNames) {
      const fullPath = path.join(dir, name);
      if (isValidStemFile(fullPath)) {
        return fullPath;
      }
    }
  }
  return null;
}

/**
 * Resolves separated original stems (Vocals & M&E Instrumental) consistently across
 * QA, Timing, Mixing, and Sound Engineer export pipelines.
 */
function resolveOriginalStems({
  episode = null,
  projectsData = null,
  config = null,
  baseDir = null,
  epDir = null,
  workingDir = null,
  manifest = null,
  explicitStems = null,
  extraDirs = [],
} = {}) {
  const { dirs, epDir: resolvedEpDir } = resolveCandidateDirs({
    episode,
    projectsData,
    config,
    baseDir,
    epDir,
    workingDir,
    extraDirs,
  });

  let vocalsPath = isValidStemFile(explicitStems?.vocalsPath) ? explicitStems.vocalsPath : null;
  let instrumentalPath = isValidStemFile(explicitStems?.instrumentalPath)
    ? explicitStems.instrumentalPath
    : null;

  if (!vocalsPath && manifest?.sourceFiles?.originalVocals?.path && isValidStemFile(manifest.sourceFiles.originalVocals.path)) {
    vocalsPath = manifest.sourceFiles.originalVocals.path;
  }
  if (!instrumentalPath && manifest?.sourceFiles?.originalInstrumental?.path && isValidStemFile(manifest.sourceFiles.originalInstrumental.path)) {
    instrumentalPath = manifest.sourceFiles.originalInstrumental.path;
  }

  if (!vocalsPath) {
    vocalsPath = findStemInDirs(dirs, VOCALS_CANDIDATE_NAMES);
  }
  if (!instrumentalPath) {
    instrumentalPath = findStemInDirs(dirs, INSTRUMENTAL_CANDIDATE_NAMES);
  }

  const metaDirs = [
    vocalsPath ? path.dirname(vocalsPath) : null,
    instrumentalPath ? path.dirname(instrumentalPath) : null,
    ...dirs,
  ].filter(Boolean);
  const meta = readOriginalStemsMeta(metaDirs);

  const hasStems = Boolean(vocalsPath || instrumentalPath);
  const stemsDir = vocalsPath
    ? path.dirname(vocalsPath)
    : instrumentalPath
      ? path.dirname(instrumentalPath)
      : resolvedEpDir
        ? path.join(resolvedEpDir, 'Тайминг', 'stems')
        : null;

  return {
    hasStems,
    vocalsPath,
    instrumentalPath,
    stemsDir,
    epDir: resolvedEpDir,
    modelId: explicitStems?.modelId || meta?.modelId || 'htdemucs',
    source: meta?.source || null,
    updatedAt: meta?.updatedAt || null,
  };
}

async function copyOrConvertStemFile({ srcPath, outPath, format = 'flac', ffmpegInstance = null, logFn = null }) {
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  if (path.resolve(srcPath) === path.resolve(outPath)) {
    return outPath;
  }

  const srcExt = path.extname(srcPath).toLowerCase();
  const targetFormat = format === 'wav' ? 'wav' : 'flac';
  if (targetFormat === 'wav' || srcExt === '.flac') {
    const finalPath = targetFormat === 'wav' && srcExt !== '.wav'
      ? outPath.replace(/\.wav$/i, srcExt)
      : outPath;
    if (path.resolve(srcPath) !== path.resolve(finalPath)) {
      await fs.copyFile(srcPath, finalPath);
    }
    return finalPath;
  }

  const ffmpeg = ffmpegInstance || require('fluent-ffmpeg');
  try {
    await new Promise((resolve, reject) => {
      ffmpeg(srcPath)
        .noVideo()
        .audioCodec('flac')
        .audioFrequency(48000)
        .outputOptions(['-compression_level 5'])
        .output(outPath)
        .on('end', () => resolve())
        .on('error', (err) => reject(err))
        .run();
    });
    return outPath;
  } catch (err) {
    if (logFn) logFn(`FLAC conversion fallback to WAV for ${path.basename(srcPath)}: ${err.message}`, 'warn');
    else log.warn(`[OriginalStemsHelper] FLAC convert error for ${path.basename(srcPath)}, fallback to WAV:`, err.message);
    const wavFallbackPath = outPath.replace(/\.flac$/i, '.wav');
    if (path.resolve(srcPath) !== path.resolve(wavFallbackPath)) {
      await fs.copyFile(srcPath, wavFallbackPath);
    }
    return wavFallbackPath;
  }
}

/**
 * Exports separated original stems (Vocals & M&E) into targetDir using canonical
 * filenames expected by sound engineers.
 */
async function exportOriginalStemsToDir({
  vocalsPath = null,
  instrumentalPath = null,
  targetDir,
  baseVideoName = 'Episode',
  format = 'flac',
  ffmpegInstance = null,
  logFn = null,
  forMixing = false,
} = {}) {
  const exportedFiles = [];
  if (!targetDir) return exportedFiles;

  const hasVocals = isValidStemFile(vocalsPath);
  const hasInst = isValidStemFile(instrumentalPath);
  if (!hasVocals && !hasInst) return exportedFiles;

  if (forMixing) {
    const rawDir = path.join(targetDir, '00_исходные');
    await fs.mkdir(rawDir, { recursive: true });
    if (hasVocals) {
      const destRaw = path.join(rawDir, 'original_vocals.wav');
      const destRoot = path.join(targetDir, 'original_vocals.wav');
      if (path.resolve(vocalsPath) !== path.resolve(destRaw)) {
        await fs.copyFile(vocalsPath, destRaw).catch(() => {});
      }
      if (path.resolve(vocalsPath) !== path.resolve(destRoot)) {
        await fs.copyFile(vocalsPath, destRoot).catch(() => {});
      }
      exportedFiles.push({ type: 'original_vocals', name: 'original_vocals.wav', path: destRaw });
    }
    if (hasInst) {
      const destRaw = path.join(rawDir, 'original_instrumental.wav');
      const destRoot = path.join(targetDir, 'original_instrumental.wav');
      if (path.resolve(instrumentalPath) !== path.resolve(destRaw)) {
        await fs.copyFile(instrumentalPath, destRaw).catch(() => {});
      }
      if (path.resolve(instrumentalPath) !== path.resolve(destRoot)) {
        await fs.copyFile(instrumentalPath, destRoot).catch(() => {});
      }
      exportedFiles.push({ type: 'original_instrumental', name: 'original_instrumental.wav', path: destRaw });
    }
    return exportedFiles;
  }

  await fs.mkdir(targetDir, { recursive: true });
  const outExt = format === 'wav' ? '.wav' : '.flac';

  if (hasVocals) {
    const vocalsOutName = `${baseVideoName}_[00_Голоса_оригинала_Vocals]${outExt}`;
    const vocalsOutPath = path.join(targetDir, vocalsOutName);
    const actualPath = await copyOrConvertStemFile({
      srcPath: vocalsPath,
      outPath: vocalsOutPath,
      format,
      ffmpegInstance,
      logFn,
    });
    exportedFiles.push({
      type: 'original_vocals',
      name: path.basename(actualPath),
      path: actualPath,
    });
  }

  if (hasInst) {
    const instOutName = `${baseVideoName}_[00_Фон_оригинала_ME]${outExt}`;
    const instOutPath = path.join(targetDir, instOutName);
    const actualPath = await copyOrConvertStemFile({
      srcPath: instrumentalPath,
      outPath: instOutPath,
      format,
      ffmpegInstance,
      logFn,
    });
    exportedFiles.push({
      type: 'original_instrumental',
      name: path.basename(actualPath),
      path: actualPath,
    });
  }

  return exportedFiles;
}

module.exports = {
  STEMS_META_FILE,
  VOCALS_CANDIDATE_NAMES,
  INSTRUMENTAL_CANDIDATE_NAMES,
  isValidStemFile,
  readOriginalStemsMeta,
  writeOriginalStemsMeta,
  resolveOriginalStems,
  exportOriginalStemsToDir,
};
