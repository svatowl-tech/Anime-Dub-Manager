const fs = require('fs/promises');
const path = require('path');

const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000; // 24h tolerance for clock differences
const MTIME_TOLERANCE_MS = 1500;

const LOCAL_ONLY_CONFIG_KEYS = new Set([
  'baseDir',
  'ffmpegPath',
  'youtubeCookiesPath',
  'useNvenc',
  'gpuIndex',
  'yandexToken',
  'syncEnabled',
  'isFirstSync',
  'transformersModelDownloaded',
]);

const FILL_IF_EMPTY_CONFIG_KEYS = new Set([
  'hfToken',
  'openRouterKey',
  'yandexClientId',
  'yandexClientSecret',
  'telegramBotToken',
  'curatorTelegramChatId',
  'curatorTelegramBotPolling',
  'aiProvider',
  'translationModel',
]);

// Fields that should not be silently wiped out by null/empty values from another copy
const PRESERVE_IF_EMPTY_SCALAR_KEYS = new Set([
  'rawPath',
  'subPath',
  'yandexUrl',
  'tgPostLink',
  'vkPostLink',
  'deadline',
  'airingDate',
  'posterUrl',
  'synopsis',
  'links',
  'globalMapping',
  'characterAliases',
  'nameStresses',
  'characters',
  'typeAndSeason',
  'coverSettings',
  'tgPostTemplate',
  'vkPostTemplate',
  'finalTgPostTemplate',
  'linksTemplate',
  'startMessageTemplate',
  'soundEngineerMessageTemplate',
  'fixesMessageTemplate',
  'statusMessageTemplate',
  'folderPath',
  'folder',
  'workingDir',
  'customPath',
]);

const PRESERVE_IF_EMPTY_ARRAY_KEYS = new Set([
  'assignments',
  'uploads',
  'assignedDubberIds',
  'roles',
]);

function parseValidTimestamp(value, allowFuture = false) {
  if (value === null || value === undefined || value === '') return 0;
  let ms = 0;
  if (typeof value === 'number') {
    ms = value;
  } else {
    ms = new Date(value).getTime();
  }
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  if (!allowFuture && ms > Date.now() + MAX_FUTURE_SKEW_MS) return 0;
  return ms;
}

function getEffectiveTimestamp(item, options = {}) {
  if (!item || typeof item !== 'object') return 0;
  const allowFuture = Boolean(options.allowFuture);
  let maxTs = 0;

  const candidates = [item.updatedAt, item.deletedAt, item.createdAt];
  for (const c of candidates) {
    const t = parseValidTimestamp(c, allowFuture);
    if (t > maxTs) maxTs = t;
  }

  if (Array.isArray(item.statusHistory)) {
    for (const h of item.statusHistory) {
      if (h && h.timestamp) {
        const t = parseValidTimestamp(h.timestamp, allowFuture);
        if (t > maxTs) maxTs = t;
      }
    }
  }

  if (Array.isArray(item.uploads)) {
    for (const u of item.uploads) {
      if (u && u.createdAt) {
        const t = parseValidTimestamp(u.createdAt, allowFuture);
        if (t > maxTs) maxTs = t;
      }
    }
  }

  return maxTs;
}

function getEarliestCreatedAt(a, b) {
  const ta = parseValidTimestamp(a);
  const tb = parseValidTimestamp(b);
  if (ta > 0 && tb > 0) return ta <= tb ? a : b;
  if (ta > 0) return a;
  if (tb > 0) return b;
  return a || b || undefined;
}

function isEmptyValue(val) {
  if (val === null || val === undefined) return true;
  if (typeof val === 'string' && val.trim() === '') return true;
  return false;
}

function mergeStatusHistory(historyA, historyB) {
  const arrA = Array.isArray(historyA) ? historyA : [];
  const arrB = Array.isArray(historyB) ? historyB : [];
  if (arrA.length === 0 && arrB.length === 0) return undefined;

  const seen = new Set();
  const combined = [];

  for (const entry of [...arrA, ...arrB]) {
    if (!entry || typeof entry !== 'object' || !entry.status) continue;
    const ts = parseValidTimestamp(entry.timestamp, true);
    const key = `${entry.status}::${ts || String(entry.timestamp || '')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push({ ...entry });
  }

  combined.sort((x, y) => {
    const tx = parseValidTimestamp(x.timestamp, true);
    const ty = parseValidTimestamp(y.timestamp, true);
    return tx - ty;
  });

  return combined;
}

/**
 * Merges two entity records strictly prioritizing the latest effective timestamp.
 * On equal timestamps, local record keeps precedence for scalar fields (including status)
 * while still preserving non-empty fields/arrays from the other record.
 */
function mergeEntityRecord(localItem, remoteItem, options = {}) {
  if (!localItem && !remoteItem) return { merged: null, source: 'none', changed: false };
  if (!localItem) return { merged: { ...remoteItem }, source: 'remote', changed: true };
  if (!remoteItem) return { merged: { ...localItem }, source: 'local', changed: false };

  const localTs = getEffectiveTimestamp(localItem, options);
  const remoteTs = getEffectiveTimestamp(remoteItem, options);

  let winner;
  let loser;
  let source;

  if (remoteTs > localTs) {
    winner = remoteItem;
    loser = localItem;
    source = 'remote';
  } else if (localTs > remoteTs) {
    winner = localItem;
    loser = remoteItem;
    source = 'local';
  } else {
    // Equal timestamp: never let remote silently flip local scalar fields/status
    winner = localItem;
    loser = remoteItem;
    source = 'tie';
  }

  const merged = { ...loser, ...winner };

  // Preserve non-empty scalar fields when winner has null/undefined/empty string
  for (const key of PRESERVE_IF_EMPTY_SCALAR_KEYS) {
    if (isEmptyValue(winner[key]) && !isEmptyValue(loser[key])) {
      merged[key] = loser[key];
    }
  }

  // On exact tie, fill any other missing scalar field from loser
  if (source === 'tie') {
    for (const key of Object.keys(loser)) {
      if (isEmptyValue(winner[key]) && !isEmptyValue(loser[key])) {
        merged[key] = loser[key];
      }
    }
  }

  // Preserve non-empty arrays when winner's array is missing or empty
  for (const key of PRESERVE_IF_EMPTY_ARRAY_KEYS) {
    const winArr = winner[key];
    const loseArr = loser[key];
    if ((!Array.isArray(winArr) || winArr.length === 0) && Array.isArray(loseArr) && loseArr.length > 0) {
      merged[key] = loseArr;
    }
  }

  // Merge statusHistory chronologically so no history entries are ever lost
  const mergedHistory = mergeStatusHistory(localItem.statusHistory, remoteItem.statusHistory);
  if (mergedHistory) {
    merged.statusHistory = mergedHistory;
  }

  // Preserve earliest createdAt
  const earliestCreated = getEarliestCreatedAt(localItem.createdAt, remoteItem.createdAt);
  if (earliestCreated) {
    merged.createdAt = earliestCreated;
  }

  // Keep highest valid updatedAt
  const maxTs = Math.max(localTs, remoteTs);
  if (maxTs > 0) {
    const winnerUpdatedTs = parseValidTimestamp(winner.updatedAt);
    const loserUpdatedTs = parseValidTimestamp(loser.updatedAt);
    if (winnerUpdatedTs >= maxTs) {
      merged.updatedAt = winner.updatedAt;
    } else if (loserUpdatedTs >= maxTs) {
      merged.updatedAt = loser.updatedAt;
    } else {
      merged.updatedAt = new Date(maxTs).toISOString();
    }
  }

  // Preserve caller's preferred id if requested (e.g. matching episode by projectId+number)
  if (options.preserveId && localItem.id) {
    merged.id = localItem.id;
  }

  const changed = !isDeepEqualJson(localItem, merged);
  return { merged, source, changed, localTs, remoteTs };
}

/**
 * Merges config.json while strictly protecting device-specific paths and credentials.
 */
function mergeConfigRecord(localConfig, remoteConfig) {
  const local = localConfig && typeof localConfig === 'object' ? localConfig : {};
  const remote = remoteConfig && typeof remoteConfig === 'object' ? remoteConfig : {};

  const localTs = parseValidTimestamp(local.updatedAt);
  const remoteTs = parseValidTimestamp(remote.updatedAt);
  const remoteIsNewer = remoteTs > localTs;

  const merged = { ...local };

  for (const key of Object.keys(remote)) {
    const remoteVal = remote[key];
    const localVal = local[key];

    if (LOCAL_ONLY_CONFIG_KEYS.has(key)) {
      // Never overwrite an existing local device-specific value from remote/baseDir
      if (localVal === undefined || localVal === null || localVal === '') {
        // Keep baseDir/tokens strictly local unless completely absent AND not a machine path override
        if (key === 'baseDir' || key === 'ffmpegPath' || key === 'youtubeCookiesPath') {
          continue;
        }
        if (localVal === undefined) {
          merged[key] = remoteVal;
        }
      }
      continue;
    }

    if (FILL_IF_EMPTY_CONFIG_KEYS.has(key)) {
      if (isEmptyValue(localVal) && !isEmptyValue(remoteVal)) {
        merged[key] = remoteVal;
      } else if (remoteIsNewer && !isEmptyValue(remoteVal)) {
        merged[key] = remoteVal;
      }
      continue;
    }

    if (remoteIsNewer) {
      merged[key] = remoteVal;
    } else if (localVal === undefined) {
      merged[key] = remoteVal;
    }
  }

  if (remoteTs > localTs && remote.updatedAt) {
    merged.updatedAt = remote.updatedAt;
  }

  const changed = !isDeepEqualJson(local, merged);
  return { merged, changed };
}

function buildTombstoneLookup(deletedList) {
  const byId = new Map();
  const byProjAndNum = new Map();
  if (!Array.isArray(deletedList)) return { byId, byProjAndNum };
  for (const item of deletedList) {
    if (!item) continue;
    const ts = parseValidTimestamp(item.deletedAt);
    if (ts <= 0) continue;
    if (item.id) {
      const prev = byId.get(item.id) || 0;
      if (ts > prev) byId.set(item.id, ts);
    }
    if (item.projectId && typeof item.number === 'number') {
      const key = `${item.projectId}::${item.number}`;
      const prev = byProjAndNum.get(key) || 0;
      if (ts > prev) byProjAndNum.set(key, ts);
    }
  }
  return { byId, byProjAndNum };
}

function isItemTombstoned(item, lookup, isEpisode = false) {
  if (!item || !lookup) return false;
  const itemTs = getEffectiveTimestamp(item);
  if (item.id && lookup.byId.has(item.id)) {
    const delTs = lookup.byId.get(item.id);
    if (delTs >= itemTs) return true;
  }
  if (isEpisode && item.projectId && typeof item.number === 'number') {
    const key = `${item.projectId}::${item.number}`;
    if (lookup.byProjAndNum.has(key)) {
      const delTs = lookup.byProjAndNum.get(key);
      if (delTs >= itemTs) return true;
    }
  }
  return false;
}

function mergeEntityLists(localList, remoteList, tombstones = [], options = {}) {
  const isEpisode = Boolean(options.isEpisode);
  const isProject = Boolean(options.isProject);
  const isTombstoneList = Boolean(options.isTombstoneList);
  const ignoreTombstones = Boolean(options.ignoreTombstones);

  const merged = Array.isArray(localList) ? localList.filter(Boolean).map((x) => ({ ...x })) : [];
  const incoming = Array.isArray(remoteList) ? remoteList : [];
  const tombLookup = (!ignoreTombstones && (isEpisode || isProject)) ? buildTombstoneLookup(tombstones) : null;

  const stats = {
    added: 0,
    updatedFromRemote: 0,
    keptLocalNewer: 0,
    skippedTombstoned: 0,
    prunedLocalTombstoned: 0,
  };
  let changed = false;

  for (const remoteItem of incoming) {
    if (!remoteItem || !remoteItem.id) continue;

    if (tombLookup && isItemTombstoned(remoteItem, tombLookup, isEpisode)) {
      stats.skippedTombstoned++;
      continue;
    }

    let existingIndex = merged.findIndex((item) => item && item.id === remoteItem.id);
    let matchedByProjNum = false;
    if (existingIndex === -1 && isEpisode && remoteItem.projectId && typeof remoteItem.number === 'number') {
      existingIndex = merged.findIndex(
        (item) => item && item.projectId === remoteItem.projectId && item.number === remoteItem.number
      );
      matchedByProjNum = existingIndex !== -1;
    }

    if (existingIndex === -1) {
      merged.push({ ...remoteItem });
      stats.added++;
      changed = true;
    } else {
      const localItem = merged[existingIndex];
      if (isTombstoneList) {
        const localDel = parseValidTimestamp(localItem.deletedAt);
        const remoteDel = parseValidTimestamp(remoteItem.deletedAt);
        if (remoteDel > localDel) {
          merged[existingIndex] = { ...localItem, ...remoteItem };
          stats.updatedFromRemote++;
          changed = true;
        } else {
          stats.keptLocalNewer++;
        }
        continue;
      }

      const res = mergeEntityRecord(localItem, remoteItem, { preserveId: matchedByProjNum });
      if (res.source === 'remote') {
        stats.updatedFromRemote++;
      } else {
        stats.keptLocalNewer++;
      }
      if (res.changed) {
        merged[existingIndex] = res.merged;
        changed = true;
      }
    }
  }

  let finalMerged = merged;
  if (tombLookup) {
    finalMerged = merged.filter((item) => !isItemTombstoned(item, tombLookup, isEpisode));
    if (finalMerged.length !== merged.length) {
      stats.prunedLocalTombstoned = merged.length - finalMerged.length;
      changed = true;
    }
  }

  return { merged: finalMerged, changed, stats };
}

function isDeepEqualJson(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!isDeepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!isDeepEqualJson(a[key], b[key])) return false;
  }
  return true;
}

/**
 * Compares freshness of a local file/JSON against a remote JSON/modified timestamp.
 * Returns 'local_newer' | 'remote_newer' | 'equal'.
 */
function compareFreshness({ localJson = null, remoteJson = null, localMtimeMs = 0, remoteMtimeMs = 0 }) {
  const localTs = localJson ? getEffectiveTimestamp(localJson) : 0;
  const remoteTs = remoteJson ? getEffectiveTimestamp(remoteJson) : 0;

  if (localTs > 0 || remoteTs > 0) {
    if (localTs > remoteTs) return 'local_newer';
    if (remoteTs > localTs) return 'remote_newer';
    return 'equal';
  }

  if (localMtimeMs > 0 || remoteMtimeMs > 0) {
    if (localMtimeMs > remoteMtimeMs + MTIME_TOLERANCE_MS) return 'local_newer';
    if (remoteMtimeMs > localMtimeMs + MTIME_TOLERANCE_MS) return 'remote_newer';
    return 'equal';
  }

  return 'equal';
}

async function readJsonSafe(filePath) {
  try {
    const stat = await fs.stat(filePath);
    const content = await fs.readFile(filePath, 'utf-8');
    const data = JSON.parse(content);
    return { ok: true, data, stat, error: null };
  } catch (error) {
    return { ok: false, data: null, stat: null, error };
  }
}

async function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;

  try {
    await fs.writeFile(tempPath, content, 'utf-8');
    let renameSuccess = false;
    let retries = 5;
    while (!renameSuccess && retries > 0) {
      try {
        await fs.rename(tempPath, filePath);
        renameSuccess = true;
      } catch (renameErr) {
        if (
          (renameErr.code === 'EPERM' || renameErr.code === 'EBUSY' || renameErr.code === 'EACCES') &&
          retries > 1
        ) {
          retries--;
          await new Promise((resolve) => setTimeout(resolve, 60));
        } else {
          throw renameErr;
        }
      }
    }
  } catch (err) {
    await fs.unlink(tempPath).catch(() => {});
    throw err;
  }
}

module.exports = {
  LOCAL_ONLY_CONFIG_KEYS,
  MTIME_TOLERANCE_MS,
  parseValidTimestamp,
  getEffectiveTimestamp,
  mergeStatusHistory,
  mergeEntityRecord,
  mergeConfigRecord,
  buildTombstoneLookup,
  isItemTombstoned,
  mergeEntityLists,
  isDeepEqualJson,
  compareFreshness,
  readJsonSafe,
  writeFileAtomic,
};
