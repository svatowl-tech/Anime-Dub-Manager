const fs = require('fs/promises');
const path = require('path');
const log = require('electron-log');

const { sanitizeFolderName: safeSanitizeFolder } = require('./pathSanitizer.cjs');
const {
  getEffectiveTimestamp,
  mergeEntityRecord,
  buildTombstoneLookup,
  isItemTombstoned: isEntityTombstoned,
  isDeepEqualJson,
  readJsonSafe,
  writeFileAtomic,
} = require('./dataMerge.cjs');
const {
  hydrateProjectsWithDomainStores,
  protectProjectFromDomainStores,
  upsertProjectDomainStores,
} = require('../services/ProjectDomainStoreService.cjs');

function sanitizeFolderName(name) {
  return safeSanitizeFolder(name, 'Project');
}

// Technical folders skipped completely during recursive traversal
const HARD_SKIP_DIR_NAMES = new Set([
  'torrents_temp',
  'torrents_meta',
  'backups',
  '_adm_snapshots',
  'models',
  'temp',
  'cache',
  'vst3_presets',
  '.git',
  'node_modules',
  '.trash',
  '$recycle.bin',
  'system volume information',
]);

// Auxiliary folders skipped when INFERRING projects/episodes from bare folder/media names
// (explicit project.json / episode*.json inside them are still collected during recursive indexing!)
const AUXILIARY_DIR_NAMES = new Set([
  ...HARD_SKIP_DIR_NAMES,
  'subs',
  'audio',
  'dubs',
  'dub',
  'dubber',
  'dubbers',
  'mix',
  'mixing',
  'renders',
  'render',
  'covers',
  'cover',
  'export',
  'exports',
  'sound_engineer',
  'qa',
  'timing',
  'metadata',
  'clips',
  'clip',
  'segments',
  'segment',
  'hls',
  'chunks',
  'fragments',
  'parts',
  'previews',
  'preview',
  'samples',
  'sample',
  'tmp',
  'work',
  'debug',
  'output',
  'out',
  'tracks',
  'stems',
  'vocals',
  'instrumental',
  'sfx',
  'bgm',
  'video_editor',
  'snapshots',
  'backup',
  'fixes',
  'fix',
  'screenshots',
  'frames',
  'thumbnails',
  'thumbs',
  'assets',
  'logs',
  'reports',
  'archive',
  'old',
]);

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.avi', '.mov', '.webm', '.ts']);
const SUB_EXTS = new Set(['.ass', '.srt', '.vtt']);

const NON_EPISODE_MEDIA_PREFIX_RE = /^(?:seg|segment|chunk|frag|fragment|hls|part|clip|cut|shot|snippet|sample|preview|teaser|frame|thumb|thumbnail|line|phrase|replica|dub|dubber|voice|vocal|vocals|stem|track|audio|sfx|bgm|mix|mixing|render|export|fix|fixes|qa|tmp|temp|bak|backup|test|draft|take|check|debug|edit|crop|trim)[._\s-]*\d+/i;
const PURE_SEGMENT_TS_RE = /^(?:index|playlist|stream|media|chunk|seg|segment|frag|fragment|out|part)?[._-]?\d+\.ts$/i;

function normalizeKey(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9а-яё]/gi, '');
}

function isEpisodeJsonFilename(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (!lower.endsWith('.json')) return false;
  if (lower === 'episode.json') return true;
  if (/^episode[._-]?\d+\.json$/.test(lower)) return true;
  if (/^ep[._-]?\d+\.json$/.test(lower)) return true;
  return false;
}

function isProjectJsonFilename(fileName) {
  return String(fileName || '').toLowerCase() === 'project.json';
}

function isInsideDir(parentDir, childPath) {
  const rel = path.relative(parentDir, childPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isStrictDescendant(parentDir, childPath) {
  const rel = path.relative(parentDir, childPath);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function extractEpisodeNumberWithMeta(str, projectTitle, options = {}) {
  if (!str) return { number: null, confidence: 'none' };
  let clean = str.trim();

  // 1. Strip file extension if present
  clean = clean.replace(/\.[a-zA-Z0-9]{2,5}$/, '');

  // 2. Strip leading release group [Group] or (Group)
  clean = clean.replace(/^\[[^\]]+\]\s*/, '').replace(/^\([^)]+\)\s*/, '');

  // 3. Strip CRC32 tags and hex hashes
  clean = clean.replace(/\[[0-9a-fA-F]{8}\]/g, ' ');

  // 4. Strip video resolutions, dimensions, codecs, bitrates, and unit-suffixed numbers
  clean = clean.replace(/(?:^|(?<=[\s._\[(-]))\d{3,4}\s*[xх×]\s*\d{3,4}(?=$|[\s._\]\)-])/gi, ' ');
  clean = clean.replace(/(?:^|(?<=[\s._\[(-]))(?:2160p|1080p|720p|480p|360p|4k|8k|uhd|fhd|hd)(?=$|[\s._\]\)-])/gi, ' ');
  clean = clean.replace(/(?:^|(?<=[\s._\[(-]))(?:x264|x265|h264|h265|hevc|avc|av1|vp9|10bit|8bit|hi10p|aac\d?|flac\d?|mp3|opus|ac3|eac3|dts(?:-hd)?|truehd|ddp?5\.1|5\.1ch|2\.0ch|stereo)(?=$|[\s._\]\)-])/gi, ' ');
  clean = clean.replace(/(?:^|(?<=[\s._\[(-]))(?:WEBRip|WEB-DL|BDRip|BD-Rip|BluRay|HDTV|DVDRip|DVD|Remux)(?=$|[\s._\]\)-])/gi, ' ');
  clean = clean.replace(/(?:^|(?<=[\s._\[(-]))\d+(?:[.,]\d+)?\s*(?:ms|sec|fps|hz|khz|kbps|mbps|kb|mb|gb|tb|px|bit|ch)(?=$|[\s._\]\)-])/gi, ' ');
  clean = clean.replace(/(?:^|(?<=[\s._\[(-]))(?:id|aid|eid|shiki|shikimori|mal|anidb|a365|anime365|tg|msg|uid|pid)[_:#-]?\d+(?=$|[\s._\]\)-])/gi, ' ');

  // 5. Strip 4-digit years
  clean = clean.replace(/[\(\[]\s*(?:19|20)\d{2}\s*[\)\]]/g, ' ');
  clean = clean.replace(/(?:^|(?<=[\s._\[(-]))(?:19|20)\d{2}(?=$|[\s._\]\)-])/g, ' ');

  // 6. Strip projectTitle if provided
  if (projectTitle && typeof projectTitle === 'string' && projectTitle.trim()) {
    const esc = projectTitle.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    clean = clean.replace(new RegExp('(?:^|[\\s._\\[(-])' + esc + '(?:[\\s._\\])-]|$)', 'i'), ' ');
    const words = projectTitle.trim().split(/[^a-zA-Zа-яА-Я0-9]+/i).filter(w => w.length > 1);
    if (words.length > 0) {
      const phrase = words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s._:-]+');
      clean = clean.replace(new RegExp(phrase, 'i'), ' ');
    }
  }

  // 7. Strip season markers
  clean = clean.replace(/(?:^|(?<=[\s._\[(-]))(?:season\s*\d{1,2}|\d{1,2}(?:st|nd|rd|th)\s*season|сезон\s*\d{1,2}|\d{1,2}\s*сезон|part\s*\d{1,2}|часть\s*\d{1,2}|cour\s*\d{1,2})(?=$|[\s._\]\)-])/gi, ' ');

  // 8. Pure digits like "1", "01", "12"
  if (/^\d+$/.test(clean.trim())) {
    const num = parseInt(clean.trim(), 10);
    if (!isNaN(num) && num > 0 && num < 2000) return { number: num, confidence: 'strong' };
  }

  // 9. Russian batch/indicator [01 из 12], (01 из 24)
  const ruBatchMatch = clean.match(/\[?\b0*([1-9]\d{0,3})\s*(?:-|–|—)?\s*\d*\s*(?:из|of)\s*\d+(?=$|[\s._\]\)-])/i);
  if (ruBatchMatch && ruBatchMatch[1]) {
    const num = parseInt(ruBatchMatch[1], 10);
    if (!isNaN(num) && num > 0 && num < 2000) return { number: num, confidence: 'strong' };
  }

  // 10. Standard S01E02 / E02 / E2 / 2x05 patterns
  const sEPattern = clean.match(/(?:s\d{1,2}[\s._-]*e|season\s*\d{1,2}[\s._-]*ep(?:isode)?\s*|(?:^|(?<=[\s._\[(-]))\d{1,2}x)0*([1-9]\d{0,3})(?=$|[\s._\]\)-])/i);
  if (sEPattern && sEPattern[1]) {
    const num = parseInt(sEPattern[1], 10);
    if (!isNaN(num) && num > 0 && num < 2000) return { number: num, confidence: 'strong' };
  }

  // 11. Russian season + episode: "2 сезон 5 серия"
  const ruSeasonEp = clean.match(/\d{1,2}\s*сезон[,\s._-]*0*([1-9]\d{0,3})\s*сери[яи]/i);
  if (ruSeasonEp && ruSeasonEp[1]) {
    const num = parseInt(ruSeasonEp[1], 10);
    if (!isNaN(num) && num > 0 && num < 2000) return { number: num, confidence: 'strong' };
  }

  // 12. Keywords before digits: "Episode 1", "Ep_01", "Серия 1", "Эпизод 1", "Выпуск 1"
  const prefixMatch = clean.match(/(?:ep(?:isode)?\.?|серия|эпизод|выпуск|\#)[\s._-]*0*([1-9]\d{0,3})(?=$|[\s._\]\)-])/i);
  if (prefixMatch && prefixMatch[1]) {
    const num = parseInt(prefixMatch[1], 10);
    if (!isNaN(num) && num > 0 && num < 2000) return { number: num, confidence: 'strong' };
  }

  // 13. Keywords after digits: "1 серия", "01 серия", "1 эпизод", "01 эпизод", "1 ep"
  const suffixMatch = clean.match(/(?:^|(?<=[\s._\[(-]))0*([1-9]\d{0,3})[_\s-]*(?:серия|эпизод|серии|выпуск|ep|eps|episode)(?=$|[\s._\]\)-])/i);
  if (suffixMatch && suffixMatch[1]) {
    const num = parseInt(suffixMatch[1], 10);
    if (!isNaN(num) && num > 0 && num < 2000) return { number: num, confidence: 'strong' };
  }

  // 14. Standard anime release format with DASH delimiter: "Title 2 - 05" or "Title — 05" (last match)
  // NOTE: Do NOT treat single bare underscores "_" as anime episode separators — filenames like
  // "video_clip_97.mp4" or "dub_part_100.mp4" must stay weak confidence so they cannot bypass ceilings.
  const dashMatches = Array.from(clean.matchAll(/(?:\s+[-–—]+\s+|[-–—]{2,}|\s+[-–—]+|[-–—]+\s+|__+)0*([1-9]\d{0,3})(?:v\d+)?(?=[\s._\-\(\[]|$)/gi));
  if (dashMatches.length > 0) {
    const lastMatch = dashMatches[dashMatches.length - 1];
    const num = parseInt(lastMatch[1], 10);
    if (!isNaN(num) && num > 0 && num < 2000) return { number: num, confidence: 'medium' };
  }

  if (options.strictOnly) {
    return { number: null, confidence: 'none' };
  }

  // 15. Brackets around digits: "[01]", "(01)", "[1]"
  const bracketMatches = Array.from(clean.matchAll(/\[0*([1-9]\d{0,3})(?:v\d+)?\]|\(0*([1-9]\d{0,3})(?:v\d+)?\)/gi));
  if (bracketMatches.length > 0) {
    for (const bm of bracketMatches) {
      const val = bm[1] || bm[2];
      if (val) {
        const num = parseInt(val, 10);
        if (!isNaN(num) && num > 0 && num < 2000) return { number: num, confidence: 'weak' };
      }
    }
  }

  // 16. Trailing number at end of string
  const endMatch = clean.match(/[\s._-]+0*([1-9]\d{0,3})(?:v\d+)?$/i);
  if (endMatch && endMatch[1]) {
    const num = parseInt(endMatch[1], 10);
    if (!isNaN(num) && num > 0 && num < 2000) return { number: num, confidence: 'weak' };
  }

  // 17. Delimited standalone numbers (take the last candidate)
  const delimitedMatches = Array.from(clean.matchAll(/(?:^|[_\s.-])0*([1-9]\d{0,2})(?:[_\s.-]|$)/g));
  if (delimitedMatches.length > 0) {
    const last = delimitedMatches[delimitedMatches.length - 1];
    const num = parseInt(last[1], 10);
    if (!isNaN(num) && num > 0 && num < 1000) return { number: num, confidence: 'weak' };
  }

  return { number: null, confidence: 'none' };
}

function extractEpisodeNumber(str, projectTitle, options = {}) {
  const res = extractEpisodeNumberWithMeta(str, projectTitle, options);
  if (res.number === null) return null;
  const totalEpisodes = typeof options.totalEpisodes === 'number' && options.totalEpisodes > 0 ? options.totalEpisodes : 0;
  if (totalEpisodes > 0) {
    // Strictly reject weak/medium inferred numbers that exceed the project's known totalEpisodes
    if (res.confidence !== 'strong' && res.number > totalEpisodes) {
      return null;
    }
    if (options.rejectOutOfRangeStrong && res.number > totalEpisodes) {
      return null;
    }
  } else if (options.requireConfidentForDiscovery && res.confidence === 'weak') {
    return null;
  }
  return res.number;
}

function looksLikeEpisodeDirName(dirName) {
  const lower = String(dirName || '').trim().toLowerCase();
  if (!lower) return false;
  if (AUXILIARY_DIR_NAMES.has(lower)) return false;
  return /^(?:episode|ep|серия|эпизод|выпуск)[\s._#-]*\d+/i.test(lower) || /^\d{1,4}$/.test(lower);
}

function isLikelyNonEpisodeMediaFile(fileName) {
  const base = path.basename(String(fileName || '')).trim();
  if (!base) return true;
  if (PURE_SEGMENT_TS_RE.test(base)) return true;
  if (NON_EPISODE_MEDIA_PREFIX_RE.test(base)) return true;
  return false;
}

function isAuxiliaryPathSegment(dirPath, stopAtDir) {
  if (!dirPath || !stopAtDir) return false;
  const resolvedStop = path.resolve(stopAtDir);
  let cur = path.resolve(dirPath);
  while (isStrictDescendant(resolvedStop, cur)) {
    const base = path.basename(cur).toLowerCase();
    if (AUXILIARY_DIR_NAMES.has(base)) return true;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function findEnclosingEpisodeDir(dirPath, stopAtDir, projectTitle, extractOpts = {}) {
  if (!dirPath || !stopAtDir) return null;
  const resolvedStop = path.resolve(stopAtDir);
  let cur = path.resolve(dirPath);
  while (isStrictDescendant(resolvedStop, cur)) {
    const base = path.basename(cur);
    if (looksLikeEpisodeDirName(base)) {
      const epNum = extractEpisodeNumber(base, projectTitle, { ...extractOpts, strictOnly: true });
      if (epNum !== null) {
        return { dirPath: cur, number: epNum };
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function resolveBareMediaEpisodeNumber(mf, projectDir, project) {
  if (!mf || !mf.filePath || !projectDir || !project) return null;
  const ext = String(mf.ext || path.extname(mf.name || '')).toLowerCase();

  // Never infer episodes from files inside auxiliary/working folders (renders, timing, qa, dubs, mix, etc.)
  if (isAuxiliaryPathSegment(mf.dirPath, projectDir)) {
    return null;
  }

  const totalEpisodes = typeof project.totalEpisodes === 'number' && project.totalEpisodes > 0 ? project.totalEpisodes : 0;
  const extractOpts = { totalEpisodes };
  const enclosingEp = findEnclosingEpisodeDir(mf.dirPath, projectDir, project.title, extractOpts);

  if (enclosingEp) {
    // Only attach direct media files sitting inside Episode_N/ — never let nested subfolders
    // or numbered clip/line/segment filenames inside Episode_N/ spawn phantom episodes.
    if (path.resolve(mf.dirPath) !== path.resolve(enclosingEp.dirPath)) {
      return null;
    }
    if (isLikelyNonEpisodeMediaFile(mf.name)) {
      return null;
    }
    return { epNum: enclosingEp.number, folderPath: enclosingEp.dirPath };
  }

  if (isLikelyNonEpisodeMediaFile(mf.name)) {
    return null;
  }

  // For .ts files outside an Episode_N directory, require strong/medium anime release pattern
  // so HLS/MPEG-TS fragments never fabricate phantom episodes.
  const meta = extractEpisodeNumberWithMeta(mf.name, project.title, {
    totalEpisodes,
    strictOnly: ext === '.ts',
  });
  let epNum = null;
  if (meta.number !== null) {
    const allowedByCeiling = totalEpisodes > 0
      ? (meta.confidence === 'strong' || meta.number <= totalEpisodes)
      : (meta.confidence === 'strong' || meta.confidence === 'medium');
    if (allowedByCeiling) {
      epNum = meta.number;
    }
  }

  if (epNum === null) return null;
  const folderPath = path.resolve(mf.dirPath) === path.resolve(projectDir) ? null : mf.dirPath;
  return { epNum, folderPath };
}

function isSyntheticPhantomEpisode(ep, project, projectDir) {
  if (!ep || !project) return false;
  const totalEpisodes = typeof project.totalEpisodes === 'number' && project.totalEpisodes > 0 ? project.totalEpisodes : 0;
  if (totalEpisodes <= 0) return false;
  const epNum = Number(ep.number);
  if (!Number.isFinite(epNum) || epNum <= totalEpisodes) return false;

  // Only target synthetic records generated by ProjectScanner's bare-media fallback ID format
  const syntheticPrefix = `ep_${project.id}_${epNum}_`;
  if (typeof ep.id !== 'string' || !ep.id.startsWith(syntheticPrefix)) return false;

  // Never touch episodes with ANY user work, metadata, deadlines, links, or status progression
  if (ep.title && String(ep.title).trim()) return false;
  if (ep.deadline) return false;
  if (ep.yandexUrl || ep.tgPostLink || ep.vkPostLink || ep.releaseNotes || ep.airingDate) return false;
  if (ep.status && ep.status !== 'UPLOAD' && ep.status !== 'ROLES') return false;
  if (Array.isArray(ep.assignments) && ep.assignments.length > 0) return false;
  if (Array.isArray(ep.uploads) && ep.uploads.length > 0) return false;
  if (Array.isArray(ep.statusHistory) && ep.statusHistory.length > 1) return false;

  // If rawPath/subPath point to real files directly inside a legitimate Episode_N folder with non-fragment name, keep them
  const mediaPaths = [ep.rawPath, ep.subPath].filter((p) => typeof p === 'string' && p.trim());
  for (const mp of mediaPaths) {
    const base = path.basename(mp);
    const dir = path.dirname(mp);
    const inAux = projectDir ? isAuxiliaryPathSegment(dir, projectDir) : AUXILIARY_DIR_NAMES.has(path.basename(dir).toLowerCase());
    if (inAux || isLikelyNonEpisodeMediaFile(base)) {
      continue;
    }
    const meta = extractEpisodeNumberWithMeta(base, project.title, { totalEpisodes });
    if (meta.confidence === 'strong' && meta.number === epNum) {
      return false;
    }
    if (looksLikeEpisodeDirName(path.basename(dir))) {
      const dirNum = extractEpisodeNumber(path.basename(dir), project.title, { strictOnly: true });
      if (dirNum === epNum) {
        return false;
      }
    }
  }

  return true;
}

function looksLikeGenericContainerDirName(dirName) {
  const lower = String(dirName || '').trim().toLowerCase();
  if (!lower) return true;
  if (lower === 'projects' || lower === 'metadata' || lower === 'тайминг' || lower === 'timing' || lower === 'data') return true;
  if (/^(?:season|сезон|part|часть|cour|s)[\s._-]*\d{1,2}$/i.test(lower)) return true;
  if (/^(?:19|20)\d{2}$/.test(lower)) return true;
  return false;
}

async function fileExists(p) {
  if (!p) return false;
  try {
    const stat = await fs.stat(p);
    return stat.isFile();
  } catch (e) {
    return false;
  }
}

async function dirExists(p) {
  if (!p) return false;
  try {
    const stat = await fs.stat(p);
    return stat.isDirectory();
  } catch (e) {
    return false;
  }
}

/**
 * Recursively collects ALL project.json, episode*.json, and media/subtitle files
 * across all nested subdirectories with symlink cycle protection.
 */
async function collectTreeRecursive(rootDir, options = {}) {
  const maxDepth = typeof options.maxDepth === 'number' ? options.maxDepth : 10;
  const maxDirs = typeof options.maxDirs === 'number' ? options.maxDirs : 6000;

  const result = {
    rootDir: path.resolve(rootDir),
    directoriesScanned: 0,
    projectJsonFiles: [], // { filePath, dirPath, data, depth }
    episodeJsonFiles: [], // { filePath, dirPath, name, data, depth }
    mediaFiles: [],       // { filePath, dirPath, name, ext, depth }
    parseErrors: [],      // { filePath, error }
    readErrors: [],       // { dirPath, error }
  };

  if (!(await dirExists(rootDir))) return result;

  const visitedRealPaths = new Set();

  async function walk(currentDir, depth) {
    if (depth > maxDepth || result.directoriesScanned >= maxDirs) return;

    let realDir;
    try {
      realDir = await fs.realpath(currentDir);
    } catch (_) {
      realDir = path.resolve(currentDir);
    }
    if (visitedRealPaths.has(realDir)) return;
    visitedRealPaths.add(realDir);

    result.directoriesScanned++;

    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch (err) {
      result.readErrors.push({ dirPath: currentDir, error: err.message });
      return;
    }

    const subDirs = [];

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase();
        if (HARD_SKIP_DIR_NAMES.has(lower)) continue;
        subDirs.push(fullPath);
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        if (isProjectJsonFilename(lower)) {
          const jsonRes = await readJsonSafe(fullPath);
          if (jsonRes.ok && jsonRes.data && typeof jsonRes.data === 'object' && !Array.isArray(jsonRes.data)) {
            result.projectJsonFiles.push({
              filePath: fullPath,
              dirPath: currentDir,
              data: jsonRes.data,
              depth,
            });
          } else {
            result.parseErrors.push({
              filePath: fullPath,
              error: jsonRes.error?.message || 'Invalid project JSON format',
            });
          }
        } else if (isEpisodeJsonFilename(lower)) {
          const jsonRes = await readJsonSafe(fullPath);
          if (jsonRes.ok && jsonRes.data && typeof jsonRes.data === 'object' && !Array.isArray(jsonRes.data)) {
            result.episodeJsonFiles.push({
              filePath: fullPath,
              dirPath: currentDir,
              name: entry.name,
              data: jsonRes.data,
              depth,
            });
          } else {
            result.parseErrors.push({
              filePath: fullPath,
              error: jsonRes.error?.message || 'Invalid episode JSON format',
            });
          }
        } else {
          const ext = path.extname(lower);
          if (VIDEO_EXTS.has(ext) || SUB_EXTS.has(ext)) {
            result.mediaFiles.push({
              filePath: fullPath,
              dirPath: currentDir,
              name: entry.name,
              ext,
              depth,
            });
          }
        }
      }
    }

    for (const sd of subDirs) {
      await walk(sd, depth + 1);
    }
  }

  await walk(path.resolve(rootDir), 0);
  return result;
}

/**
 * Finds the actual project directory on disk for a given project object.
 * Returns the folder path if found, or canonical default path.
 */
async function findProjectDirectory(baseDir, project) {
  if (!baseDir || !project) return null;
  const sanitizedTitle = sanitizeFolderName(project.title);
  const candidates = [];

  // Custom paths assigned to project
  const customDirs = [project.folderPath, project.folder, project.workingDir, project.customPath].filter(Boolean);
  for (const cd of customDirs) {
    if (path.isAbsolute(cd)) {
      candidates.push(cd);
    } else {
      candidates.push(path.join(baseDir, cd));
      candidates.push(path.join(baseDir, 'projects', cd));
    }
  }

  candidates.push(
    path.join(baseDir, sanitizedTitle),
    path.join(baseDir, project.id),
    path.join(baseDir, 'projects', project.id),
    path.join(baseDir, 'projects', sanitizedTitle)
  );

  if (project.originalTitle) {
    candidates.push(path.join(baseDir, sanitizeFolderName(project.originalTitle)));
  }

  for (const cand of candidates) {
    if (await dirExists(cand)) {
      return cand;
    }
  }

  // Normalized folder search inside baseDir and baseDir/projects
  const targetNorm = normalizeKey(sanitizedTitle);
  const targetOrigNorm = normalizeKey(project.originalTitle);
  const searchDirs = [baseDir, path.join(baseDir, 'projects')];
  for (const sd of searchDirs) {
    if (await dirExists(sd)) {
      const subEntries = await fs.readdir(sd, { withFileTypes: true }).catch(() => []);
      for (const se of subEntries) {
        if (se.isDirectory()) {
          const normName = normalizeKey(se.name);
          if (normName && (normName === targetNorm || (targetOrigNorm && normName === targetOrigNorm))) {
            return path.join(sd, se.name);
          }
        }
      }
    }
  }

  return path.join(baseDir, sanitizedTitle);
}

function pickPreferredMedia(files, kind) {
  if (!files || files.length === 0) return null;
  if (kind === 'video') {
    const rawVideo = files.find((v) => {
      const b = path.basename(v).toLowerCase();
      return b.startsWith('raw_video') || b.startsWith('raw_');
    });
    return rawVideo || files[0];
  }
  const mainSub = files.find((s) => {
    const b = path.basename(s).toLowerCase();
    return b.startsWith('subtitles') || b.startsWith('subs_');
  });
  return mainSub || files[0];
}

/**
 * Scans an individual episode folder (and nested metadata subfolders) for video, subs, and episode*.json
 */
async function scanEpisodeFolder(epFolder, epNum) {
  const result = {
    folderPath: epFolder,
    episodeJson: null,
    episodeJsonPath: null,
    episodeJsonTimestamp: 0,
    videoPath: null,
    subPath: null,
  };

  const tree = await collectTreeRecursive(epFolder, { maxDepth: 4, maxDirs: 200 });

  for (const ej of tree.episodeJsonFiles) {
    const lowerName = ej.name.toLowerCase();
    // Accept episode.json, episode_<num>.json, ep_<num>.json (including leading zeros)
    const numMatch = lowerName.match(/^(?:episode|ep)[._-]?0*(\d+)\.json$/);
    if (numMatch && epNum && Number(numMatch[1]) !== Number(epNum)) {
      // Only skip if this file explicitly names a different episode number
      // AND its own JSON payload doesn't match epNum
      if (!ej.data.number || Number(ej.data.number) !== Number(epNum)) {
        continue;
      }
    }

    const candTs = getEffectiveTimestamp(ej.data);
    if (!result.episodeJson) {
      result.episodeJson = ej.data;
      result.episodeJsonPath = ej.filePath;
      result.episodeJsonTimestamp = candTs;
    } else {
      const mergedRes = mergeEntityRecord(result.episodeJson, ej.data);
      result.episodeJson = mergedRes.merged;
      if (candTs > result.episodeJsonTimestamp || (candTs === result.episodeJsonTimestamp && lowerName === 'episode.json')) {
        result.episodeJsonPath = ej.filePath;
        result.episodeJsonTimestamp = Math.max(candTs, result.episodeJsonTimestamp);
      }
    }
  }

  for (const pe of tree.parseErrors) {
    log.warn(`[ProjectScanner] Error reading episode JSON in ${epFolder}:`, pe.filePath, pe.error);
  }

  const foundVideos = [];
  const foundSubs = [];
  for (const mf of tree.mediaFiles) {
    if (mf.depth > 1) continue; // Keep episode media close to the episode folder
    if (VIDEO_EXTS.has(mf.ext)) foundVideos.push(mf.filePath);
    else if (SUB_EXTS.has(mf.ext)) foundSubs.push(mf.filePath);
  }

  result.videoPath = pickPreferredMedia(foundVideos, 'video');
  result.subPath = pickPreferredMedia(foundSubs, 'sub');

  return result;
}

let isScanInProgress = false;

/**
 * Saves a single episode's individual episode.json atomically on disk.
 * Honors discovered episodeJsonPath / folderPath when available and NEVER downgrades a strictly newer on-disk JSON.
 */
async function saveEpisodeJsonOnDisk(baseDir, project, episode) {
  if (!baseDir || !project || !episode) return;
  try {
    const projectDir = await findProjectDirectory(baseDir, project);
    if (!projectDir) return;

    let epJsonPath = null;
    if (episode.episodeJsonPath && (await fileExists(episode.episodeJsonPath))) {
      epJsonPath = episode.episodeJsonPath;
    } else if (episode.folderPath && (await dirExists(episode.folderPath))) {
      epJsonPath = path.join(episode.folderPath, 'episode.json');
    } else {
      const folderName = sanitizeFolderName(`Episode_${episode.number}`);
      const epFolder = path.join(projectDir, folderName);
      await fs.mkdir(epFolder, { recursive: true });
      epJsonPath = path.join(epFolder, 'episode.json');
    }

    const { project: _p, episodeJsonPath: _epPath, folderPath: _fp, ...cleanEp } = episode;

    const existing = await readJsonSafe(epJsonPath);
    let dataToWrite = cleanEp;
    if (existing.ok && existing.data && typeof existing.data === 'object') {
      const diskTs = getEffectiveTimestamp(existing.data);
      const dbTs = getEffectiveTimestamp(cleanEp);
      if (diskTs > dbTs) {
        return;
      }
      const mergedRes = mergeEntityRecord(existing.data, cleanEp);
      dataToWrite = mergedRes.merged;
      if (isDeepEqualJson(existing.data, dataToWrite)) {
        return;
      }
    }

    await fs.mkdir(path.dirname(epJsonPath), { recursive: true });
    await writeFileAtomic(epJsonPath, JSON.stringify(dataToWrite, null, 2));
    log.info(`[ProjectScanner] Saved individual episode.json for Ep ${episode.number} at ${epJsonPath}`);
  } catch (err) {
    log.error(`[ProjectScanner] Failed to save episode.json for Ep ${episode?.number}:`, err);
  }
}

/**
 * Saves a project's metadata project.json atomically on disk.
 * Never silently downgrades a strictly newer project.json already present on disk.
 */
async function saveProjectJsonOnDisk(baseDir, project) {
  if (!baseDir || !project || !project.id) return;
  try {
    const projectDir = await findProjectDirectory(baseDir, project);
    if (!projectDir) return;
    await fs.mkdir(projectDir, { recursive: true });

    const projJsonPath = path.join(projectDir, 'project.json');
    const { episodes: _e, soundEngineer: _s, assignedDubbers: _a, ...cleanProj } = project;

    const existing = await readJsonSafe(projJsonPath);
    let dataToWrite = cleanProj;
    if (existing.ok && existing.data && typeof existing.data === 'object') {
      const diskTs = getEffectiveTimestamp(existing.data);
      const dbTs = getEffectiveTimestamp(cleanProj);
      if (diskTs > dbTs) {
        return;
      }
      const mergedRes = mergeEntityRecord(existing.data, cleanProj);
      dataToWrite = mergedRes.merged;
      if (isDeepEqualJson(existing.data, dataToWrite)) {
        return;
      }
    }

    await writeFileAtomic(projJsonPath, JSON.stringify(dataToWrite, null, 2));
    log.info(`[ProjectScanner] Saved project.json for "${project.title}" at ${projJsonPath}`);
  } catch (err) {
    log.error(`[ProjectScanner] Failed to save project.json for "${project?.title}":`, err);
  }
}

/**
 * Removes an episode's metadata file (and empty episode folder) on disk after explicit deletion
 * so ProjectScanner will never resurrect a deleted episode.
 */
async function removeEpisodeOnDisk(baseDir, project, episode) {
  if (!baseDir || !project || !episode) return;
  try {
    const projectDir = await findProjectDirectory(baseDir, project);
    if (!projectDir || !(await dirExists(projectDir))) return;

    const candidateFolderNames = new Set([
      sanitizeFolderName(`Episode_${episode.number}`),
      `Episode_${episode.number}`,
      `episode_${episode.number}`,
    ]);

    const entries = await fs.readdir(projectDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const lower = entry.name.toLowerCase();
      if (AUXILIARY_DIR_NAMES.has(lower)) continue;

      const epNum = looksLikeEpisodeDirName(entry.name)
        ? extractEpisodeNumber(entry.name, project.title, { strictOnly: true })
        : null;
      if (candidateFolderNames.has(entry.name) || epNum === episode.number) {
        const epFolder = path.join(projectDir, entry.name);
        const files = await fs.readdir(epFolder, { withFileTypes: true }).catch(() => []);
        for (const f of files) {
          if (!f.isFile()) continue;
          const lf = f.name.toLowerCase();
          if (isEpisodeJsonFilename(lf)) {
            await fs.unlink(path.join(epFolder, f.name)).catch(() => {});
          }
        }
        const remaining = await fs.readdir(epFolder).catch(() => []);
        if (remaining.length === 0) {
          await fs.rmdir(epFolder).catch(() => {});
        }
      }
    }
  } catch (err) {
    log.warn(`[ProjectScanner] Failed cleaning up disk metadata for deleted Ep ${episode?.number}:`, err.message);
  }
}

function buildDeletedLookup(deletedList) {
  return buildTombstoneLookup(deletedList);
}

function isEpisodeTombstoned(deletedLookup, projectId, epNum, epId, itemUpdatedAtMs = 0) {
  if (!deletedLookup) return false;
  return isEntityTombstoned(
    {
      id: epId,
      projectId,
      number: epNum,
      updatedAt: itemUpdatedAtMs > 0 ? new Date(itemUpdatedAtMs).toISOString() : undefined,
    },
    deletedLookup,
    true
  );
}

function mergeDiskMapEntry(diskMap, resolvedEpNum, incoming) {
  const prevDisk = diskMap.get(resolvedEpNum);
  if (!prevDisk) {
    diskMap.set(resolvedEpNum, { ...incoming });
    return;
  }

  let mergedJson = prevDisk.episodeJson || incoming.episodeJson;
  let chosenJsonPath = prevDisk.episodeJsonPath || incoming.episodeJsonPath;
  if (prevDisk.episodeJson && incoming.episodeJson) {
    const prevTs = getEffectiveTimestamp(prevDisk.episodeJson);
    const incTs = getEffectiveTimestamp(incoming.episodeJson);
    const mergedRes = mergeEntityRecord(prevDisk.episodeJson, incoming.episodeJson);
    mergedJson = mergedRes.merged;
    if (incTs > prevTs || (!prevDisk.episodeJsonPath && incoming.episodeJsonPath)) {
      chosenJsonPath = incoming.episodeJsonPath || prevDisk.episodeJsonPath;
    }
  }

  diskMap.set(resolvedEpNum, {
    folderPath: prevDisk.folderPath || incoming.folderPath,
    episodeJson: mergedJson,
    episodeJsonPath: chosenJsonPath,
    videoPath: prevDisk.videoPath || incoming.videoPath,
    subPath: prevDisk.subPath || incoming.subPath,
  });
}

function resolveEpisodeNumberFromRecordAndPath(epJson, dirPath, fileName, projectTitle, extractOpts) {
  if (epJson && typeof epJson.number === 'number' && Number.isFinite(epJson.number) && epJson.number > 0) {
    return epJson.number;
  }
  if (epJson && typeof epJson.number === 'string' && /^\d+$/.test(epJson.number.trim())) {
    const parsed = parseInt(epJson.number.trim(), 10);
    if (parsed > 0) return parsed;
  }
  if (fileName) {
    const m = String(fileName).toLowerCase().match(/^(?:episode|ep)[._-]?0*(\d+)\.json$/);
    if (m && m[1]) {
      const parsed = parseInt(m[1], 10);
      if (parsed > 0) return parsed;
    }
  }
  if (dirPath) {
    const baseName = path.basename(dirPath);
    const fromDir = extractEpisodeNumber(baseName, projectTitle, extractOpts);
    if (fromDir !== null) return fromDir;
    const parentName = path.basename(path.dirname(dirPath));
    if (AUXILIARY_DIR_NAMES.has(baseName.toLowerCase())) {
      return extractEpisodeNumber(parentName, projectTitle, extractOpts);
    }
  }
  return null;
}

/**
 * Reconciles a prepared diskMap of episodes for a single project into allEpisodes (strictly newest-wins).
 */
async function reconcileProjectDiskMap(baseDir, project, projectDir, diskMap, allEpisodes, deletedEpisodes = [], options = {}) {
  const stats = {
    episodesRestored: 0,
    episodesUpdated: 0,
    episodeJsonWritten: 0,
    skippedTombstoned: 0,
    statusChanges: [],
  };

  const ignoreTombstones = Boolean(options.ignoreTombstones);
  const skipDiskWrite = Boolean(options.skipDiskWrite);
  const deletedLookup = ignoreTombstones ? null : buildDeletedLookup(deletedEpisodes);

  let hasChanges = false;
  const projectEpisodes = allEpisodes.filter((e) => e && e.projectId === project.id);

  for (const [epNum, diskData] of diskMap.entries()) {
    const existingIdx = allEpisodes.findIndex((e) => e && e.projectId === project.id && Number(e.number) === Number(epNum));
    let existingEp = existingIdx !== -1 ? allEpisodes[existingIdx] : null;

    if (!existingEp) {
      if (!diskData.episodeJson && !diskData.videoPath && !diskData.subPath) {
        continue;
      }

      const baseJson = diskData.episodeJson || {};
      const diskUpdatedAtMs = getEffectiveTimestamp(baseJson);

      if (deletedLookup && isEpisodeTombstoned(deletedLookup, project.id, epNum, baseJson.id, diskUpdatedAtMs)) {
        log.info(`[ProjectScanner] Skipping deleted/tombstoned episode ${epNum} in project "${project.title}".`);
        stats.skippedTombstoned++;
        continue;
      }

      log.info(`[ProjectScanner] Restoring missing episode ${epNum} for project "${project.title}" from disk!`);
      const nowIso = new Date().toISOString();
      const { project: _p, ...cleanBaseJson } = baseJson;
      const newEp = {
        ...cleanBaseJson,
        id: cleanBaseJson.id && !allEpisodes.some((e) => e && e.id === cleanBaseJson.id && e.projectId !== project.id)
          ? cleanBaseJson.id
          : `ep_${project.id}_${epNum}_${Date.now()}_${Math.floor(Math.random() * 100)}`,
        projectId: project.id,
        number: epNum,
        status: cleanBaseJson.status || ((diskData.videoPath || diskData.subPath) ? 'ROLES' : 'UPLOAD'),
        deadline: cleanBaseJson.deadline ?? null,
        rawPath: diskData.videoPath || cleanBaseJson.rawPath || null,
        subPath: diskData.subPath || cleanBaseJson.subPath || null,
        isHardsub: cleanBaseJson.isHardsub !== undefined ? cleanBaseJson.isHardsub : (diskData.videoPath ? diskData.videoPath.toLowerCase().includes('hardsub') : false),
        assignments: Array.isArray(cleanBaseJson.assignments) ? cleanBaseJson.assignments : [],
        uploads: Array.isArray(cleanBaseJson.uploads) ? cleanBaseJson.uploads : [],
        statusHistory: Array.isArray(cleanBaseJson.statusHistory) && cleanBaseJson.statusHistory.length > 0
          ? cleanBaseJson.statusHistory
          : [{ status: cleanBaseJson.status || 'UPLOAD', timestamp: cleanBaseJson.createdAt || nowIso }],
        createdAt: cleanBaseJson.createdAt || nowIso,
        updatedAt: cleanBaseJson.updatedAt || cleanBaseJson.createdAt || nowIso,
      };

      allEpisodes.push(newEp);
      projectEpisodes.push(newEp);
      hasChanges = true;
      stats.episodesRestored++;
      existingEp = newEp;
    } else {
      const prevStatus = existingEp.status;
      let mergedEp = existingEp;
      let epChanged = false;

      if (diskData.episodeJson) {
        const { project: _p, projectId: _pid, ...cleanDiskEp } = diskData.episodeJson;
        const mergeRes = mergeEntityRecord(existingEp, cleanDiskEp, { preserveId: true });
        if (mergeRes.changed) {
          mergedEp = { ...mergeRes.merged, projectId: project.id, number: epNum };
          epChanged = true;
          if (prevStatus !== mergedEp.status) {
            stats.statusChanges.push({
              projectTitle: project.title,
              episodeNumber: epNum,
              from: prevStatus,
              to: mergedEp.status,
            });
          }
        }
      }

      const currentRawValid = mergedEp.rawPath
        ? (path.isAbsolute(mergedEp.rawPath) ? await fileExists(mergedEp.rawPath) : await fileExists(path.join(baseDir, mergedEp.rawPath)))
        : false;
      if (!currentRawValid && diskData.videoPath) {
        log.info(`[ProjectScanner] Updating missing rawPath for Ep ${epNum} -> ${diskData.videoPath}`);
        mergedEp = { ...mergedEp, rawPath: diskData.videoPath, updatedAt: mergedEp.updatedAt || new Date().toISOString() };
        epChanged = true;
      }

      const currentSubValid = mergedEp.subPath
        ? (path.isAbsolute(mergedEp.subPath) ? await fileExists(mergedEp.subPath) : await fileExists(path.join(baseDir, mergedEp.subPath)))
        : false;
      if (!currentSubValid && diskData.subPath) {
        log.info(`[ProjectScanner] Updating missing subPath for Ep ${epNum} -> ${diskData.subPath}`);
        mergedEp = { ...mergedEp, subPath: diskData.subPath, updatedAt: mergedEp.updatedAt || new Date().toISOString() };
        epChanged = true;
      }

      if (epChanged) {
        allEpisodes[existingIdx] = mergedEp;
        const projEpIdx = projectEpisodes.findIndex((e) => e.id === existingEp.id || Number(e.number) === Number(epNum));
        if (projEpIdx !== -1) projectEpisodes[projEpIdx] = mergedEp;
        hasChanges = true;
        stats.episodesUpdated++;
      }
    }
  }

  // Write individual episode.json atomically ONLY when missing or older than DB record
  if (!skipDiskWrite && projectDir && (await dirExists(projectDir))) {
    for (const ep of projectEpisodes) {
      try {
        const diskData = diskMap.get(Number(ep.number));
        const epJsonPath = diskData?.episodeJsonPath
          ? diskData.episodeJsonPath
          : path.join(diskData?.folderPath || path.join(projectDir, sanitizeFolderName(`Episode_${ep.number}`)), 'episode.json');
        const epFolder = path.dirname(epJsonPath);
        const { project: _p, ...cleanEp } = ep;

        const existingDiskJson = await readJsonSafe(epJsonPath);
        if (existingDiskJson.ok && existingDiskJson.data && typeof existingDiskJson.data === 'object') {
          const diskTs = getEffectiveTimestamp(existingDiskJson.data);
          const dbTs = getEffectiveTimestamp(cleanEp);
          if (diskTs > dbTs) {
            continue;
          }
          const finalMerge = mergeEntityRecord(existingDiskJson.data, cleanEp);
          if (isDeepEqualJson(existingDiskJson.data, finalMerge.merged)) {
            continue;
          }
          await writeFileAtomic(epJsonPath, JSON.stringify(finalMerge.merged, null, 2));
          stats.episodeJsonWritten++;
        } else {
          await fs.mkdir(epFolder, { recursive: true });
          await writeFileAtomic(epJsonPath, JSON.stringify(cleanEp, null, 2));
          stats.episodeJsonWritten++;
        }
      } catch (e) {
        log.error(`[ProjectScanner] Failed writing episode.json for Ep ${ep.number}:`, e.message);
      }
    }
  }

  return { hasChanges, updatedEpisodes: allEpisodes, stats };
}

/**
 * Scans project folder recursively for ALL nested episode subfolders/files and episode*.json,
 * restores missing episodes, reconciles strictly by newest timestamp (NEVER overwrites newer on-disk JSON),
 * updates missing/broken paths, and atomically writes missing/older episode.json files.
 */
async function scanAndRecoverProject(baseDir, project, allEpisodes, deletedEpisodes = [], options = {}) {
  const emptyStats = {
    episodesRestored: 0,
    episodesUpdated: 0,
    episodeJsonWritten: 0,
    skippedTombstoned: 0,
    statusChanges: [],
  };

  if (!baseDir || !project) {
    return { hasChanges: false, updatedEpisodes: allEpisodes, stats: emptyStats };
  }

  const projectDir = options.projectDir || (await findProjectDirectory(baseDir, project));
  if (!projectDir || !(await dirExists(projectDir))) {
    return { hasChanges: false, updatedEpisodes: allEpisodes, stats: emptyStats };
  }

  log.info(`[ProjectScanner] Recursively scanning project "${project.title}" at: ${projectDir}`);

  const extractOpts = { totalEpisodes: project.totalEpisodes || 0 };
  const knownProjectIds = options.knownProjectIds instanceof Set ? options.knownProjectIds : new Set([project.id]);
  const diskMap = new Map();

  const tree = await collectTreeRecursive(projectDir, { maxDepth: 8, maxDirs: 2000 });

  // 1. Collect ALL episode*.json files anywhere inside projectDir (including nested/renamed folders!)
  for (const ej of tree.episodeJsonFiles) {
    // Only skip if episode.json explicitly belongs to a DIFFERENT known existing project
    if (ej.data.projectId && ej.data.projectId !== project.id && knownProjectIds.has(ej.data.projectId)) {
      continue;
    }

    const resolvedEpNum = resolveEpisodeNumberFromRecordAndPath(
      ej.data,
      ej.dirPath,
      ej.name,
      project.title,
      extractOpts
    );
    if (!resolvedEpNum) continue;

    // Pair with media files sitting in the same folder (or parent folder if JSON is inside metadata/timing)
    const mediaSearchDir = AUXILIARY_DIR_NAMES.has(path.basename(ej.dirPath).toLowerCase())
      ? path.dirname(ej.dirPath)
      : ej.dirPath;
    const siblingVideos = [];
    const siblingSubs = [];
    for (const mf of tree.mediaFiles) {
      if (mf.dirPath === mediaSearchDir || mf.dirPath === ej.dirPath) {
        if (VIDEO_EXTS.has(mf.ext)) siblingVideos.push(mf.filePath);
        else if (SUB_EXTS.has(mf.ext)) siblingSubs.push(mf.filePath);
      }
    }

    mergeDiskMapEntry(diskMap, resolvedEpNum, {
      folderPath: mediaSearchDir,
      episodeJson: ej.data,
      episodeJsonPath: ej.filePath,
      videoPath: pickPreferredMedia(siblingVideos, 'video'),
      subPath: pickPreferredMedia(siblingSubs, 'sub'),
    });
  }

  // 2. Also discover episodes from bare video/subtitle files inside projectDir & valid episode folders
  // (Strictly skip auxiliary/working dirs, HLS/segment/clip fragments, and nested sub-assets.)
  for (const mf of tree.mediaFiles) {
    const resolved = resolveBareMediaEpisodeNumber(mf, projectDir, project);
    if (!resolved) continue;

    mergeDiskMapEntry(diskMap, resolved.epNum, {
      folderPath: resolved.folderPath,
      episodeJson: null,
      episodeJsonPath: null,
      videoPath: VIDEO_EXTS.has(mf.ext) ? mf.filePath : null,
      subPath: SUB_EXTS.has(mf.ext) ? mf.filePath : null,
    });
  }

  return await reconcileProjectDiskMap(baseDir, project, projectDir, diskMap, allEpisodes, deletedEpisodes, options);
}

/**
 * Helper to find the nearest ancestor directory that represents a known/discovered project root.
 */
function findNearestAncestorProject(fileDir, projectDirMap) {
  let best = null;
  let bestLen = -1;
  for (const [projDir, proj] of projectDirMap.entries()) {
    if (isInsideDir(projDir, fileDir)) {
      const len = projDir.length;
      if (len > bestLen) {
        best = { projDir, proj };
        bestLen = len;
      }
    }
  }
  return best;
}

/**
 * Infers a clean enclosing project folder for an orphaned episode*.json when no project.json exists.
 */
function inferProjectRootForOrphanedEpisode(epFileDir, scanRoot) {
  let dir = epFileDir;
  const resolvedRoot = path.resolve(scanRoot);

  // Walk up past auxiliary dirs (metadata/, timing/, etc.)
  if (AUXILIARY_DIR_NAMES.has(path.basename(dir).toLowerCase()) && isStrictDescendant(resolvedRoot, dir)) {
    dir = path.dirname(dir);
  }
  // Walk up past Episode_X / Ep_X directory
  if (looksLikeEpisodeDirName(path.basename(dir)) && isStrictDescendant(resolvedRoot, dir)) {
    dir = path.dirname(dir);
  }
  // Walk up past Season X / Part X container if there's a parent title folder
  if (looksLikeGenericContainerDirName(path.basename(dir)) && isStrictDescendant(resolvedRoot, dir)) {
    const parent = path.dirname(dir);
    if (isInsideDir(resolvedRoot, parent) && !looksLikeGenericContainerDirName(path.basename(parent))) {
      dir = parent;
    }
  }

  return dir;
}

/**
 * Main two-pass recursive function to scan ALL nested folders, ALL project.json files,
 * and ALL episode*.json files, placing everything into the right projects with newest-wins safety.
 */
async function scanAndRecoverAllProjects(getData, saveData, userDataPath, baseDir, options = {}) {
  if (isScanInProgress) {
    log.info('[ProjectScanner] Scan already in progress, skipping concurrent trigger.');
    return {
      busy: true,
      scannedDir: baseDir || '',
      directoriesScanned: 0,
      projectJsonsFound: 0,
      episodeJsonsFound: 0,
      nestedEpisodesMatched: 0,
      orphanedEpisodesRecovered: 0,
      projectsDiscovered: 0,
      projectsUpdated: 0,
      episodesRestored: 0,
      episodesUpdated: 0,
      episodeJsonWritten: 0,
      skippedTombstoned: 0,
      phantomEpisodesCleaned: 0,
      statusChanges: [],
      projectVsEpisodeMismatch: [],
      unmatchedFiles: [],
      parseErrors: [],
      errors: [],
    };
  }
  isScanInProgress = true;

  const summary = {
    scannedDir: '',
    directoriesScanned: 0,
    projectJsonsFound: 0,
    episodeJsonsFound: 0,
    nestedEpisodesMatched: 0,
    orphanedEpisodesRecovered: 0,
    projectsDiscovered: 0,
    projectsUpdated: 0,
    episodesRestored: 0,
    episodesUpdated: 0,
    episodeJsonWritten: 0,
    skippedTombstoned: 0,
    phantomEpisodesCleaned: 0,
    statusChanges: [],
    projectVsEpisodeMismatch: [],
    unmatchedFiles: [],
    parseErrors: [],
    errors: [],
  };

  try {
    const config = await getData('config.json').catch(() => ({}));
    const scanRoot = options.targetDir || baseDir || config?.baseDir || userDataPath;
    if (!scanRoot) return summary;
    const resolvedScanRoot = path.resolve(scanRoot);
    summary.scannedDir = resolvedScanRoot;

    const ignoreTombstones = Boolean(options.ignoreTombstones);
    const isCustomDir = Boolean(
      options.targetDir &&
      config?.baseDir &&
      path.resolve(options.targetDir) !== path.resolve(config.baseDir)
    );

    let projects = await getData('projects.json');
    if (!Array.isArray(projects)) projects = [];

    // Hydrate DB projects from protected domain stores BEFORE disk reconciliation
    const initialHydrated = await hydrateProjectsWithDomainStores(getData, saveData, projects, {
      persistProjectsIfChanged: false,
      protectArchiveStatus: true,
    });
    projects = initialHydrated.projects;
    let initialDomainHydrated = initialHydrated.projectsChanged;

    let episodes = await getData('episodes.json');
    if (!Array.isArray(episodes)) episodes = [];

    let deletedProjects = [];
    let deletedEpisodes = [];
    try {
      const dp = await getData('deleted_projects.json');
      if (Array.isArray(dp)) deletedProjects = dp;
    } catch (_) {}
    try {
      const de = await getData('deleted_episodes.json');
      if (Array.isArray(de)) deletedEpisodes = de;
    } catch (_) {}

    const deletedProjLookup = ignoreTombstones ? null : buildTombstoneLookup(deletedProjects);
    const deletedProjectTitles = new Set(
      ignoreTombstones
        ? []
        : deletedProjects.map((p) => normalizeKey(p?.title)).filter(Boolean)
    );

    // =========================================================================
    // PASS 1: Full recursive tree scan across ALL nested folders
    // =========================================================================
    const tree = await collectTreeRecursive(resolvedScanRoot, {
      maxDepth: options.maxDepth || 10,
      maxDirs: options.maxDirs || 6000,
    });

    summary.directoriesScanned = tree.directoriesScanned;
    summary.projectJsonsFound = tree.projectJsonFiles.length;
    summary.episodeJsonsFound = tree.episodeJsonFiles.length;
    summary.parseErrors = tree.parseErrors.map((e) => ({ filePath: e.filePath, error: e.error }));
    for (const re of tree.readErrors) {
      summary.errors.push(`${re.dirPath}: ${re.error}`);
    }

    let projectsChanged = Boolean(initialDomainHydrated);
    const knownClaimedIds = new Set(projects.map((p) => p && p.id).filter(Boolean));
    const projectDirMap = new Map(); // resolvedDirPath -> project object
    const projectById = new Map();
    const projectByNormTitle = new Map();

    const indexProject = (proj, dirPath = null) => {
      if (!proj || !proj.id) return;
      projectById.set(proj.id, proj);
      const nt = normalizeKey(proj.title);
      if (nt) projectByNormTitle.set(nt, proj);
      const ot = normalizeKey(proj.originalTitle);
      if (ot) projectByNormTitle.set(ot, proj);
      if (dirPath) {
        projectDirMap.set(path.resolve(dirPath), proj);
      }
    };

    for (const p of projects) {
      indexProject(p);
      if (p?.folderPath && isInsideDir(resolvedScanRoot, path.resolve(p.folderPath))) {
        projectDirMap.set(path.resolve(p.folderPath), p);
      }
    }

    // Sort project.json files oldest-first so newest updates win cleanly during sequential merge
    const sortedProjJsons = [...tree.projectJsonFiles].sort(
      (a, b) => getEffectiveTimestamp(a.data) - getEffectiveTimestamp(b.data)
    );

    // =========================================================================
    // PASS 2A: Reconcile & discover ALL projects from every discovered project.json
    // =========================================================================
    for (const pj of sortedProjJsons) {
      const diskProj = pj.data;
      const folderPath = path.resolve(pj.dirPath);
      const dirName = path.basename(folderPath);
      const normDirName = normalizeKey(dirName);
      const normDiskTitle = normalizeKey(diskProj.title);
      const normDiskOrig = normalizeKey(diskProj.originalTitle);

      const existingIdx = projects.findIndex((p) => {
        if (!p) return false;
        if (diskProj.id && p.id === diskProj.id) return true;
        if (p.id === dirName || p.title === dirName) return true;
        if (diskProj.title && p.title === diskProj.title) return true;
        const pNorm = normalizeKey(p.title);
        const pOrigNorm = normalizeKey(p.originalTitle);
        if (normDiskTitle && (pNorm === normDiskTitle || pOrigNorm === normDiskTitle)) return true;
        if (normDiskOrig && (pNorm === normDiskOrig || pOrigNorm === normDiskOrig)) return true;
        if (normDirName && pNorm && pNorm === normDirName) return true;
        return false;
      });

      if (existingIdx !== -1) {
        const { episodes: _e, soundEngineer: _s, assignedDubbers: _a, ...cleanDiskProj } = diskProj;
        const prevStatus = projects[existingIdx].status;
        const mergeRes = mergeEntityRecord(projects[existingIdx], cleanDiskProj, { preserveId: true });
        let candidateProj = mergeRes.changed ? mergeRes.merged : projects[existingIdx];

        // Ensure an overwritten/stale project.json on disk never wipes protected domain store fields
        const protectedRes = await protectProjectFromDomainStores(getData, candidateProj, knownClaimedIds);
        if (protectedRes.restoredFromDomain || mergeRes.changed) {
          projects[existingIdx] = protectedRes.project;
          if (!isDeepEqualJson(candidateProj, protectedRes.project) || mergeRes.changed) {
            projectsChanged = true;
            summary.projectsUpdated++;
          }
          if (prevStatus !== projects[existingIdx].status) {
            summary.statusChanges.push({
              projectTitle: projects[existingIdx].title || dirName,
              episodeNumber: null,
              from: prevStatus,
              to: projects[existingIdx].status,
            });
          }
        }
        indexProject(projects[existingIdx], folderPath);
        continue;
      }

      if (!ignoreTombstones && deletedProjLookup && isEntityTombstoned(diskProj, deletedProjLookup, false)) {
        summary.skippedTombstoned++;
        continue;
      }

      log.info(`[ProjectScanner] Discovered unindexed project from project.json at ${folderPath}`);
      const nowIso = new Date().toISOString();
      const { episodes: _e, soundEngineer: _s, assignedDubbers: _a, ...cleanDiskProj } = diskProj;
      const baseNewProj = {
        ...cleanDiskProj,
        id: cleanDiskProj.id || `proj_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
        title: cleanDiskProj.title || dirName,
        status: cleanDiskProj.status || 'IN_PROGRESS',
        releaseType: cleanDiskProj.releaseType || 'VOICEOVER',
        folderPath: cleanDiskProj.folderPath || folderPath,
        createdAt: cleanDiskProj.createdAt || nowIso,
        updatedAt: cleanDiskProj.updatedAt || cleanDiskProj.createdAt || nowIso,
      };
      const protectedNew = await protectProjectFromDomainStores(getData, baseNewProj, knownClaimedIds);
      const newProj = protectedNew.project;
      knownClaimedIds.add(newProj.id);
      projects.push(newProj);
      projectsChanged = true;
      summary.projectsDiscovered++;
      indexProject(newProj, folderPath);
    }

    // Also resolve existing DB project directories inside scanRoot (even if nested or missing project.json)
    for (const p of projects) {
      if (!p) continue;
      const alreadyMapped = Array.from(projectDirMap.values()).some((mp) => mp.id === p.id);
      if (alreadyMapped) continue;
      const foundDir = await findProjectDirectory(resolvedScanRoot, p);
      if (foundDir && (await dirExists(foundDir)) && isInsideDir(resolvedScanRoot, foundDir)) {
        projectDirMap.set(path.resolve(foundDir), p);
      }
    }

    // =========================================================================
    // PASS 2B: Assign EVERY discovered episode*.json to the right project!
    // (Never drops nested/renamed/orphaned episode JSONs even if project.json was overwritten!)
    // =========================================================================
    const epMapsByProjectId = new Map(); // projectId -> Map<epNum, diskEntry>
    const getOrCreateDiskMap = (projId) => {
      let m = epMapsByProjectId.get(projId);
      if (!m) {
        m = new Map();
        epMapsByProjectId.set(projId, m);
      }
      return m;
    };

    // Index media files by directory for O(1) sibling matching
    const mediaByDir = new Map();
    for (const mf of tree.mediaFiles) {
      let arr = mediaByDir.get(mf.dirPath);
      if (!arr) {
        arr = [];
        mediaByDir.set(mf.dirPath, arr);
      }
      arr.push(mf);
    }

    const sortedEpJsons = [...tree.episodeJsonFiles].sort(
      (a, b) => getEffectiveTimestamp(a.data) - getEffectiveTimestamp(b.data)
    );

    for (const ej of sortedEpJsons) {
      const epData = ej.data;
      let targetProj = null;
      let matchSource = '';

      const ancestorMatch = findNearestAncestorProject(ej.dirPath, projectDirMap);

      // Priority 1: Exact projectId match to an existing/discovered project
      if (epData.projectId && projectById.has(epData.projectId)) {
        targetProj = projectById.get(epData.projectId);
        matchSource = 'projectId';
      }

      // Priority 2: Nearest ancestor folder belonging to a known/discovered project
      // (Recovers episodes whose projectId was regenerated when the project was recreated!)
      if (!targetProj && ancestorMatch) {
        targetProj = ancestorMatch.proj;
        matchSource = 'ancestor';
      }

      // Priority 3: Match by episode.projectTitle or inferred enclosing folder name
      const inferredRoot = inferProjectRootForOrphanedEpisode(ej.dirPath, resolvedScanRoot);
      const inferredFolderName = path.basename(inferredRoot);
      if (!targetProj) {
        const candidates = [
          normalizeKey(epData.projectTitle),
          normalizeKey(epData.project?.title),
          normalizeKey(inferredFolderName),
        ].filter(Boolean);
        for (const c of candidates) {
          if (projectByNormTitle.has(c)) {
            targetProj = projectByNormTitle.get(c);
            matchSource = 'title';
            break;
          }
        }
      }

      // Priority 4: Auto-recover missing/overwritten parent project from enclosing folder!
      if (!targetProj) {
        const inferredTitle = String(epData.projectTitle || epData.project?.title || inferredFolderName || '').trim();
        const normInferred = normalizeKey(inferredTitle);

        if (inferredTitle && !looksLikeGenericContainerDirName(inferredTitle) && !looksLikeEpisodeDirName(inferredTitle)) {
          if (!ignoreTombstones && normInferred && deletedProjectTitles.has(normInferred)) {
            summary.skippedTombstoned++;
            continue;
          }
          if (!ignoreTombstones && epData.projectId && deletedProjLookup && isEntityTombstoned({ id: epData.projectId, updatedAt: epData.updatedAt }, deletedProjLookup, false)) {
            summary.skippedTombstoned++;
            continue;
          }

          const nowIso = new Date().toISOString();
          const rawRecoveredProj = {
            id: epData.projectId || `proj_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
            title: inferredTitle,
            status: 'IN_PROGRESS',
            releaseType: 'VOICEOVER',
            folderPath: inferredRoot,
            createdAt: epData.createdAt || nowIso,
            updatedAt: epData.updatedAt || epData.createdAt || nowIso,
          };
          const protectedRecovered = await protectProjectFromDomainStores(getData, rawRecoveredProj, knownClaimedIds);
          const newProj = protectedRecovered.project;
          knownClaimedIds.add(newProj.id);
          projects.push(newProj);
          projectsChanged = true;
          summary.projectsDiscovered++;
          indexProject(newProj, inferredRoot);
          targetProj = newProj;
          matchSource = 'recovered_parent';
        }
      }

      if (!targetProj) {
        summary.unmatchedFiles.push({
          filePath: ej.filePath,
          reason: 'Не удалось определить родительский проект по ID или имени папки',
        });
        continue;
      }

      const resolvedEpNum = resolveEpisodeNumberFromRecordAndPath(
        epData,
        ej.dirPath,
        ej.name,
        targetProj.title,
        { totalEpisodes: targetProj.totalEpisodes || 0 }
      );
      if (!resolvedEpNum) {
        summary.unmatchedFiles.push({
          filePath: ej.filePath,
          reason: 'В файле и имени папки отсутствует корректный номер серии',
        });
        continue;
      }

      // Do not resurrect unambiguously synthetic empty phantom episode.json records beyond totalEpisodes
      const targetProjDirForCheck = Array.from(projectDirMap.entries()).find(([, p]) => p.id === targetProj.id)?.[0] || null;
      if (isSyntheticPhantomEpisode({ ...epData, number: resolvedEpNum }, targetProj, targetProjDirForCheck)) {
        summary.phantomEpisodesCleaned++;
        if (!isCustomDir) {
          await fs.unlink(ej.filePath).catch(() => {});
          const rem = await fs.readdir(ej.dirPath).catch(() => ['keep']);
          if (rem.length === 0 && looksLikeEpisodeDirName(path.basename(ej.dirPath))) {
            await fs.rmdir(ej.dirPath).catch(() => {});
          }
        }
        continue;
      }

      if (ej.depth > 2 || matchSource !== 'projectId') {
        summary.nestedEpisodesMatched++;
      }
      if (matchSource === 'ancestor' || matchSource === 'title' || matchSource === 'recovered_parent') {
        summary.orphanedEpisodesRecovered++;
      }

      const mediaSearchDir = AUXILIARY_DIR_NAMES.has(path.basename(ej.dirPath).toLowerCase())
        ? path.dirname(ej.dirPath)
        : ej.dirPath;
      const nearbyMedia = [
        ...(mediaByDir.get(ej.dirPath) || []),
        ...(mediaSearchDir !== ej.dirPath ? mediaByDir.get(mediaSearchDir) || [] : []),
      ];
      const siblingVideos = nearbyMedia.filter((m) => VIDEO_EXTS.has(m.ext)).map((m) => m.filePath);
      const siblingSubs = nearbyMedia.filter((m) => SUB_EXTS.has(m.ext)).map((m) => m.filePath);

      mergeDiskMapEntry(getOrCreateDiskMap(targetProj.id), resolvedEpNum, {
        folderPath: mediaSearchDir,
        episodeJson: epData,
        episodeJsonPath: ej.filePath,
        videoPath: pickPreferredMedia(siblingVideos, 'video'),
        subPath: pickPreferredMedia(siblingSubs, 'sub'),
      });
    }

    // PASS 2C: Also attach bare media/subtitle files inside matched projects OR discover media-only project folders
    // (Strictly skip auxiliary/working dirs, HLS/segment/clip fragments, and nested sub-assets.)
    for (const mf of tree.mediaFiles) {
      const ancestorMatch = findNearestAncestorProject(mf.dirPath, projectDirMap);
      if (ancestorMatch) {
        const proj = ancestorMatch.proj;
        const projDir = ancestorMatch.projDir;
        const resolved = resolveBareMediaEpisodeNumber(mf, projDir, proj);
        if (resolved) {
          mergeDiskMapEntry(getOrCreateDiskMap(proj.id), resolved.epNum, {
            folderPath: resolved.folderPath,
            episodeJson: null,
            episodeJsonPath: null,
            videoPath: VIDEO_EXTS.has(mf.ext) ? mf.filePath : null,
            subPath: SUB_EXTS.has(mf.ext) ? mf.filePath : null,
          });
        }
        continue;
      }

      // Check if this media file sits inside an unindexed project folder (no project.json, no episode.json)
      if (path.resolve(mf.dirPath) === resolvedScanRoot) continue;
      if (isAuxiliaryPathSegment(mf.dirPath, resolvedScanRoot) || isLikelyNonEpisodeMediaFile(mf.name)) {
        continue;
      }
      const inferredRoot = inferProjectRootForOrphanedEpisode(mf.dirPath, resolvedScanRoot);
      const inferredName = path.basename(inferredRoot);
      if (
        !inferredName ||
        path.resolve(inferredRoot) === resolvedScanRoot ||
        looksLikeGenericContainerDirName(inferredName) ||
        looksLikeEpisodeDirName(inferredName) ||
        AUXILIARY_DIR_NAMES.has(inferredName.toLowerCase())
      ) {
        continue;
      }

      const normInferred = normalizeKey(inferredName);
      if (!ignoreTombstones && normInferred && deletedProjectTitles.has(normInferred)) {
        summary.skippedTombstoned++;
        continue;
      }

      let proj = projectByNormTitle.get(normInferred);
      if (!proj) {
        const candidateCheck = resolveBareMediaEpisodeNumber(mf, inferredRoot, { title: inferredName, totalEpisodes: 0 });
        if (!candidateCheck) continue;

        const nowIso = new Date().toISOString();
        const rawMediaProj = {
          id: `proj_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
          title: inferredName,
          status: 'IN_PROGRESS',
          releaseType: 'VOICEOVER',
          folderPath: inferredRoot,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        const protectedMedia = await protectProjectFromDomainStores(getData, rawMediaProj, knownClaimedIds);
        proj = protectedMedia.project;
        knownClaimedIds.add(proj.id);
        projects.push(proj);
        projectsChanged = true;
        summary.projectsDiscovered++;
        indexProject(proj, inferredRoot);
      }

      const resolved = resolveBareMediaEpisodeNumber(mf, inferredRoot, proj);
      if (resolved) {
        mergeDiskMapEntry(getOrCreateDiskMap(proj.id), resolved.epNum, {
          folderPath: resolved.folderPath,
          episodeJson: null,
          episodeJsonPath: null,
          videoPath: VIDEO_EXTS.has(mf.ext) ? mf.filePath : null,
          subPath: SUB_EXTS.has(mf.ext) ? mf.filePath : null,
        });
      }
    }

    if (projectsChanged) {
      log.info('[ProjectScanner] Saving newly discovered/updated projects to projects.json...');
      await saveData('projects.json', projects);
    }
    for (const p of projects) {
      await upsertProjectDomainStores(getData, saveData, p, { forceOverwrite: false });
    }

    // Reconcile every project's merged diskMap back into episodes.json (strictly newest-wins!)
    let overallEpisodeChanges = false;
    const projectDirById = new Map();
    for (const [dPath, p] of projectDirMap.entries()) {
      if (!projectDirById.has(p.id)) projectDirById.set(p.id, dPath);
    }

    for (const project of projects) {
      try {
        const diskMap = epMapsByProjectId.get(project.id) || new Map();
        const projectDir = projectDirById.get(project.id) || (await findProjectDirectory(resolvedScanRoot, project));

        // Safely prune unambiguously synthetic empty phantom episodes beyond project.totalEpisodes
        if (project && typeof project.totalEpisodes === 'number' && project.totalEpisodes > 0) {
          const keptEpisodes = [];
          const removedPhantoms = [];
          for (const ep of episodes) {
            if (ep && ep.projectId === project.id && isSyntheticPhantomEpisode(ep, project, projectDir)) {
              removedPhantoms.push(ep);
            } else {
              keptEpisodes.push(ep);
            }
          }
          if (removedPhantoms.length > 0) {
            episodes = keptEpisodes;
            overallEpisodeChanges = true;
            summary.phantomEpisodesCleaned += removedPhantoms.length;
            log.info(
              `[ProjectScanner] Cleaned ${removedPhantoms.length} synthetic phantom episode(s) in "${project.title}" (totalEpisodes=${project.totalEpisodes}).`
            );
            if (!isCustomDir && projectDir && (await dirExists(projectDir))) {
              for (const phantom of removedPhantoms) {
                diskMap.delete(Number(phantom.number));
                await removeEpisodeOnDisk(resolvedScanRoot, project, phantom).catch(() => {});
              }
            }
          }
        }

        const { hasChanges, updatedEpisodes, stats } = await reconcileProjectDiskMap(
          resolvedScanRoot,
          project,
          projectDir,
          diskMap,
          episodes,
          deletedEpisodes,
          { ignoreTombstones, skipDiskWrite: isCustomDir }
        );

        if (hasChanges) {
          overallEpisodeChanges = true;
          episodes = updatedEpisodes;
        }
        summary.episodesRestored += stats.episodesRestored;
        summary.episodesUpdated += stats.episodesUpdated;
        summary.episodeJsonWritten += stats.episodeJsonWritten;
        summary.skippedTombstoned += stats.skippedTombstoned;
        summary.statusChanges.push(...stats.statusChanges);

        // Detect project JSON vs newer episode JSON mismatch (overwritten stale project.json!)
        const projEps = episodes.filter((e) => e && e.projectId === project.id);
        if (projEps.length > 0) {
          const newestEpTs = Math.max(...projEps.map((e) => getEffectiveTimestamp(e)));
          const projTs = getEffectiveTimestamp(project);
          const allReleased = projEps.every((e) => e.status === 'RELEASED');
          const someReleased = projEps.some((e) => e.status === 'RELEASED');
          if (
            (project.status === 'PLANNED' || project.status === 'ON_HOLD' || (project.status === 'IN_PROGRESS' && allReleased)) &&
            newestEpTs > projTs &&
            someReleased
          ) {
            summary.projectVsEpisodeMismatch.push({
              projectId: project.id,
              projectTitle: project.title,
              projectStatus: project.status,
              episodeCount: projEps.length,
              newestEpisodeDate: new Date(newestEpTs).toISOString(),
              note: 'В проекте обнаружены более свежие серийные JSON со статусом RELEASED, чем текущий статус проектного JSON',
            });
          }
        }

        // Keep project.json updated on disk (primary baseDir only, non-destructive)
        if (!isCustomDir && projectDir && (await dirExists(projectDir))) {
          await saveProjectJsonOnDisk(resolvedScanRoot, project);
        }
      } catch (projErr) {
        log.error(`[ProjectScanner] Error scanning project "${project?.title}":`, projErr);
        summary.errors.push(`${project?.title || project?.id}: ${projErr.message}`);
      }
    }

    if (overallEpisodeChanges) {
      log.info('[ProjectScanner] Saving recovered episode data to episodes.json...');
      await saveData('episodes.json', episodes);
    }
  } catch (err) {
    log.error('[ProjectScanner] Error during scanAndRecoverAllProjects:', err);
    summary.errors.push(err.message);
  } finally {
    isScanInProgress = false;
  }

  return summary;
}

module.exports = {
  sanitizeFolderName,
  extractEpisodeNumber,
  isEpisodeJsonFilename,
  isProjectJsonFilename,
  isLikelyNonEpisodeMediaFile,
  isAuxiliaryPathSegment,
  isSyntheticPhantomEpisode,
  collectTreeRecursive,
  findProjectDirectory,
  saveEpisodeJsonOnDisk,
  saveProjectJsonOnDisk,
  removeEpisodeOnDisk,
  scanAndRecoverProject,
  scanAndRecoverAllProjects,
};
