const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const log = require('electron-log');
const DataManager = require('../lib/DataManager.cjs');
const { readJsonSafe, writeFileAtomic } = require('../lib/dataMerge.cjs');
const {
  ALIAS_FIELDS,
  TEMPLATE_FIELDS,
  normalizeTitleKey,
} = require('./ProjectDomainStoreService.cjs');

const SNAPSHOT_FILES = DataManager.ALL_MANAGED_FILES || [
  'deleted_projects.json',
  'deleted_episodes.json',
  'participants.json',
  'project_states.json',
  'project_aliases.json',
  'project_templates.json',
  'project_links.json',
  'projects.json',
  'episodes.json',
  'config.json',
];

const LOCAL_SNAPSHOTS_DIRNAME = 'shutdown-snapshots';
const BASEDIR_SNAPSHOTS_DIRNAME = '_ADM_Snapshots';
const ALERT_STATE_FILENAME = 'snapshot_alert_state.json';

function isNonEmptyFieldVal(val) {
  if (val === null || val === undefined) return false;
  if (typeof val === 'string') {
    const t = val.trim();
    return t !== '' && t !== '{}' && t !== '[]' && t !== 'null';
  }
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.keys(val).length > 0;
  return true;
}

function getSnapshotRoots(userDataPath, baseDir = null) {
  const roots = [];
  if (userDataPath) {
    roots.push({
      kind: 'local',
      label: 'ПК / Сервер (userData)',
      dir: path.join(path.resolve(userDataPath), LOCAL_SNAPSHOTS_DIRNAME),
    });
  }
  if (baseDir && String(baseDir).trim()) {
    const resolvedBase = path.resolve(String(baseDir).trim());
    const resolvedLocal = userDataPath ? path.resolve(userDataPath) : '';
    if (resolvedBase !== resolvedLocal) {
      roots.push({
        kind: 'baseDir',
        label: 'Рабочая папка (_ADM_Snapshots)',
        dir: path.join(resolvedBase, BASEDIR_SNAPSHOTS_DIRNAME),
      });
    }
  }
  return roots;
}

function computeDatasetCounts(fileMap) {
  const projects = Array.isArray(fileMap['projects.json']) ? fileMap['projects.json'] : [];
  const episodes = Array.isArray(fileMap['episodes.json']) ? fileMap['episodes.json'] : [];
  const participants = Array.isArray(fileMap['participants.json']) ? fileMap['participants.json'] : [];
  const states = Array.isArray(fileMap['project_states.json']) ? fileMap['project_states.json'] : [];
  const aliases = Array.isArray(fileMap['project_aliases.json']) ? fileMap['project_aliases.json'] : [];
  const templates = Array.isArray(fileMap['project_templates.json']) ? fileMap['project_templates.json'] : [];

  const archivedSet = new Set();
  const aliasSet = new Set();
  const templateSet = new Set();

  for (const p of projects) {
    if (!p || !p.id) continue;
    const key = p.id || normalizeTitleKey(p.title);
    if (p.status === 'COMPLETED' || p.isArchived || p.archivedAt) {
      archivedSet.add(key);
    }
    if (ALIAS_FIELDS.some((f) => isNonEmptyFieldVal(p[f]))) {
      aliasSet.add(key);
    }
    if (TEMPLATE_FIELDS.some((f) => isNonEmptyFieldVal(p[f]))) {
      templateSet.add(key);
    }
  }

  for (const st of states) {
    if (!st) continue;
    const key = st.projectId || st.id;
    if (key && (st.status === 'COMPLETED' || st.isArchived || st.archivedAt)) {
      archivedSet.add(key);
    }
  }

  for (const al of aliases) {
    if (!al) continue;
    const key = al.projectId || al.id;
    if (key && ALIAS_FIELDS.some((f) => isNonEmptyFieldVal(al[f]))) {
      aliasSet.add(key);
    }
  }

  for (const tpl of templates) {
    if (!tpl) continue;
    const key = tpl.projectId || tpl.id;
    if (key && TEMPLATE_FIELDS.some((f) => isNonEmptyFieldVal(tpl[f]))) {
      templateSet.add(key);
    }
  }

  return {
    projects: projects.length,
    archivedProjects: archivedSet.size,
    episodes: episodes.length,
    participants: participants.length,
    aliasesCount: aliasSet.size,
    templatesCount: templateSet.size,
  };
}

async function readManagedFilesForSnapshot({ dataManager, getData, userDataPath, baseDir }) {
  if (dataManager && typeof dataManager.flushAllSaveQueues === 'function') {
    await dataManager.flushAllSaveQueues();
  }

  const parsedMap = {};
  const rawContents = {};

  for (const filename of SNAPSHOT_FILES) {
    let loaded = null;
    const localPath = userDataPath ? path.join(userDataPath, filename) : null;
    const basePath = baseDir ? path.join(baseDir, filename) : null;

    if (localPath) {
      const res = await readJsonSafe(localPath);
      if (res.ok) {
        loaded = res.data;
      }
    }
    if (loaded === null && basePath && basePath !== localPath) {
      const res = await readJsonSafe(basePath);
      if (res.ok) {
        loaded = res.data;
      }
    }
    if (loaded === null && typeof getData === 'function') {
      try {
        const val = await getData(filename);
        if (val !== null && val !== undefined) {
          loaded = val;
        }
      } catch (_) {}
    }

    if (loaded !== null && loaded !== undefined) {
      parsedMap[filename] = loaded;
      rawContents[filename] = JSON.stringify(loaded, null, 2);
    }
  }

  return { parsedMap, rawContents };
}

async function rotateSnapshotsInRoot(rootDir, limits = { shutdown: 15, manual: 20, 'pre-restore': 10 }) {
  try {
    const entries = await fs.readdir(rootDir, { withFileTypes: true }).catch(() => []);
    const byTrigger = { shutdown: [], manual: [], 'pre-restore': [] };

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.tmp_')) continue;
      const snapDir = path.join(rootDir, entry.name);
      const manifestRes = await readJsonSafe(path.join(snapDir, 'manifest.json'));
      const trigger = manifestRes.ok && manifestRes.data?.trigger
        ? manifestRes.data.trigger
        : (entry.name.includes('_manual') ? 'manual' : (entry.name.includes('_pre-restore') ? 'pre-restore' : 'shutdown'));

      if (!byTrigger[trigger]) byTrigger[trigger] = [];
      byTrigger[trigger].push({
        name: entry.name,
        dir: snapDir,
        createdAt: manifestRes.ok ? manifestRes.data?.createdAt || entry.name : entry.name,
      });
    }

    for (const [trig, list] of Object.entries(byTrigger)) {
      const keep = typeof limits[trig] === 'number' ? limits[trig] : 15;
      if (list.length <= keep) continue;
      list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      for (const oldSnap of list.slice(keep)) {
        await fs.rm(oldSnap.dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch (err) {
    log.warn(`[ShutdownSnapshotService] Failed rotating snapshots in ${rootDir}:`, err.message);
  }
}

async function createSnapshot({
  dataManager = null,
  getData = null,
  userDataPath,
  baseDir = null,
  trigger = 'shutdown',
  platform = process.platform,
  keepShutdownCount = 15,
} = {}) {
  if (!userDataPath) throw new Error('userDataPath is required for snapshots');

  let resolvedBaseDir = baseDir;
  if (!resolvedBaseDir && typeof getData === 'function') {
    const cfg = await getData('config.json').catch(() => ({}));
    resolvedBaseDir = cfg?.baseDir || null;
  }

  const { parsedMap, rawContents } = await readManagedFilesForSnapshot({
    dataManager,
    getData,
    userDataPath,
    baseDir: resolvedBaseDir,
  });

  const fileNames = Object.keys(rawContents);
  if (fileNames.length === 0) {
    return { skipped: true, reason: 'no_data_files', locations: [] };
  }

  const now = new Date();
  const createdAt = now.toISOString();
  const safeTs = createdAt.replace(/[:.]/g, '-');
  const snapshotId = `${safeTs}_${trigger}`;
  const counts = computeDatasetCounts(parsedMap);

  const fileMeta = {};
  for (const fname of fileNames) {
    const content = rawContents[fname];
    const hash = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
    fileMeta[fname] = {
      size: Buffer.byteLength(content, 'utf8'),
      sha256: hash,
    };
  }

  const manifest = {
    version: 1,
    snapshotId,
    createdAt,
    trigger,
    platform,
    counts,
    files: fileMeta,
  };
  const manifestJson = JSON.stringify(manifest, null, 2);

  const roots = getSnapshotRoots(userDataPath, resolvedBaseDir);
  const writtenLocations = [];

  for (const root of roots) {
    const tempDir = path.join(root.dir, `.tmp_${snapshotId}_${process.pid}`);
    const finalDir = path.join(root.dir, snapshotId);
    try {
      await fs.mkdir(tempDir, { recursive: true });
      for (const fname of fileNames) {
        await fs.writeFile(path.join(tempDir, fname), rawContents[fname], 'utf8');
      }
      await fs.writeFile(path.join(tempDir, 'manifest.json'), manifestJson, 'utf8');

      await fs.rm(finalDir, { recursive: true, force: true }).catch(() => {});
      await fs.rename(tempDir, finalDir);
      await rotateSnapshotsInRoot(root.dir, {
        shutdown: keepShutdownCount,
        manual: 20,
        'pre-restore': 10,
      });

      writtenLocations.push({
        kind: root.kind,
        label: root.label,
        path: finalDir,
      });
    } catch (err) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      log.error(`[ShutdownSnapshotService] Failed writing snapshot to ${root.dir}:`, err.message);
    }
  }

  log.info(
    `[ShutdownSnapshotService] Created ${trigger} snapshot ${snapshotId} (projects=${counts.projects}, archived=${counts.archivedProjects}, episodes=${counts.episodes}, aliases=${counts.aliasesCount}) at ${writtenLocations.length} location(s).`
  );

  return {
    snapshotId,
    createdAt,
    trigger,
    platform,
    counts,
    files: Object.keys(fileMeta),
    locations: writtenLocations,
  };
}

async function listSnapshots({ userDataPath, baseDir = null, getData = null } = {}) {
  if (!userDataPath) return [];
  let resolvedBaseDir = baseDir;
  if (!resolvedBaseDir && typeof getData === 'function') {
    const cfg = await getData('config.json').catch(() => ({}));
    resolvedBaseDir = cfg?.baseDir || null;
  }

  const roots = getSnapshotRoots(userDataPath, resolvedBaseDir);
  const byId = new Map();

  for (const root of roots) {
    const entries = await fs.readdir(root.dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.tmp_')) continue;
      const snapDir = path.join(root.dir, entry.name);
      const manifestRes = await readJsonSafe(path.join(snapDir, 'manifest.json'));
      if (!manifestRes.ok || !manifestRes.data) continue;

      const m = manifestRes.data;
      const id = m.snapshotId || entry.name;
      const existing = byId.get(id) || {
        snapshotId: id,
        createdAt: m.createdAt || '',
        trigger: m.trigger || 'shutdown',
        platform: m.platform || '',
        counts: m.counts || {},
        fileCount: m.files ? Object.keys(m.files).length : 0,
        hasLocal: false,
        hasBaseDir: false,
        localPath: null,
        baseDirPath: null,
      };

      if (root.kind === 'local') {
        existing.hasLocal = true;
        existing.localPath = snapDir;
      } else if (root.kind === 'baseDir') {
        existing.hasBaseDir = true;
        existing.baseDirPath = snapDir;
      }
      byId.set(id, existing);
    }
  }

  return Array.from(byId.values()).sort((a, b) =>
    String(b.createdAt).localeCompare(String(a.createdAt))
  );
}

async function readAlertState(userDataPath) {
  if (!userDataPath) return {};
  const res = await readJsonSafe(path.join(userDataPath, ALERT_STATE_FILENAME));
  return res.ok && res.data && typeof res.data === 'object' ? res.data : {};
}

async function dismissAnomalyAlert({ userDataPath, snapshotId }) {
  if (!userDataPath || !snapshotId) return false;
  const alertPath = path.join(userDataPath, ALERT_STATE_FILENAME);
  await writeFileAtomic(
    alertPath,
    JSON.stringify({ dismissedSnapshotId: snapshotId, dismissedAt: new Date().toISOString() }, null, 2)
  );
  return true;
}

async function checkStartupAnomalies({ getData, userDataPath, baseDir = null } = {}) {
  if (!userDataPath || typeof getData !== 'function') {
    return { hasAnomaly: false, reasons: [], latestSnapshot: null };
  }

  const snapshots = await listSnapshots({ userDataPath, baseDir, getData });
  if (!snapshots.length) {
    return { hasAnomaly: false, reasons: [], latestSnapshot: null };
  }

  const latest =
    snapshots.find((s) => s.trigger === 'shutdown' || s.trigger === 'manual') || snapshots[0];

  const alertState = await readAlertState(userDataPath);
  if (alertState.dismissedSnapshotId === latest.snapshotId) {
    return {
      hasAnomaly: false,
      dismissed: true,
      reasons: [],
      latestSnapshot: latest,
    };
  }

  const currentMap = {};
  for (const fname of ['projects.json', 'episodes.json', 'participants.json', 'project_states.json', 'project_aliases.json', 'project_templates.json', 'project_links.json']) {
    currentMap[fname] = await getData(fname).catch(() => []);
  }
  const currentCounts = computeDatasetCounts(currentMap);
  const prevCounts = latest.counts || {};
  const reasons = [];

  if ((prevCounts.projects || 0) > 0 && currentCounts.projects < prevCounts.projects) {
    reasons.push(`Проекты: ${currentCounts.projects} вместо ${prevCounts.projects}`);
  }
  if ((prevCounts.episodes || 0) > 0 && currentCounts.episodes < prevCounts.episodes) {
    reasons.push(`Серии: ${currentCounts.episodes} вместо ${prevCounts.episodes}`);
  }
  if ((prevCounts.archivedProjects || 0) > 0 && currentCounts.archivedProjects < prevCounts.archivedProjects) {
    reasons.push(`Архивных проектов: ${currentCounts.archivedProjects} вместо ${prevCounts.archivedProjects}`);
  }
  if ((prevCounts.aliasesCount || 0) > 0 && currentCounts.aliasesCount < prevCounts.aliasesCount) {
    reasons.push(`Алиасы и ударения: ${currentCounts.aliasesCount} вместо ${prevCounts.aliasesCount}`);
  }
  if ((prevCounts.templatesCount || 0) > 0 && currentCounts.templatesCount < prevCounts.templatesCount) {
    reasons.push(`Шаблоны проектов: ${currentCounts.templatesCount} вместо ${prevCounts.templatesCount}`);
  }

  return {
    hasAnomaly: reasons.length > 0,
    reasons,
    currentCounts,
    snapshotCounts: prevCounts,
    latestSnapshot: latest,
  };
}

async function restoreSnapshot({
  snapshotId,
  dataManager = null,
  getData = null,
  saveData = null,
  userDataPath,
  baseDir = null,
} = {}) {
  if (!snapshotId || !userDataPath) {
    throw new Error('Missing snapshotId or userDataPath');
  }

  const snapshots = await listSnapshots({ userDataPath, baseDir, getData });
  const target = snapshots.find((s) => s.snapshotId === snapshotId);
  if (!target) {
    throw new Error(`Снимок ${snapshotId} не найден`);
  }

  const sourceDir = target.localPath || target.baseDirPath;
  if (!sourceDir) {
    throw new Error(`Папка снимка ${snapshotId} недоступна`);
  }

  // 1. Validate all JSON files in the snapshot BEFORE touching live DB files
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  const validatedPayloads = {};

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'manifest.json') continue;
    const res = await readJsonSafe(path.join(sourceDir, entry.name));
    if (!res.ok || res.data === null || res.data === undefined) {
      throw new Error(`Файл снимка ${entry.name} повреждён или невалиден`);
    }
    validatedPayloads[entry.name] = res.data;
  }

  if (Object.keys(validatedPayloads).length === 0) {
    throw new Error('В выбранном снимке отсутствуют JSON-файлы базы данных');
  }

  // Preserve valid current machine-local baseDir/ffmpegPath if snapshot's path does not exist on this OS
  if (validatedPayloads['config.json'] && typeof getData === 'function') {
    try {
      const currentCfg = (await getData('config.json')) || {};
      const snapCfg = { ...validatedPayloads['config.json'] };
      if (currentCfg.baseDir && snapCfg.baseDir && currentCfg.baseDir !== snapCfg.baseDir) {
        const snapBaseExists = await fs.stat(snapCfg.baseDir).then((s) => s.isDirectory()).catch(() => false);
        const curBaseExists = await fs.stat(currentCfg.baseDir).then((s) => s.isDirectory()).catch(() => false);
        if (!snapBaseExists && curBaseExists) {
          snapCfg.baseDir = currentCfg.baseDir;
        }
      }
      if (!snapCfg.baseDir && currentCfg.baseDir) {
        snapCfg.baseDir = currentCfg.baseDir;
      }
      validatedPayloads['config.json'] = snapCfg;
    } catch (_) {}
  }

  // 2. Create pre-restore safety snapshot of current state before overwriting
  await createSnapshot({
    dataManager,
    getData,
    userDataPath,
    baseDir,
    trigger: 'pre-restore',
  }).catch((err) => {
    log.warn('[ShutdownSnapshotService] Pre-restore safety snapshot skipped:', err.message);
  });

  if (dataManager && typeof dataManager.flushAllSaveQueues === 'function') {
    await dataManager.flushAllSaveQueues();
  }

  const effectiveBaseDir =
    validatedPayloads['config.json']?.baseDir ||
    baseDir ||
    (typeof getData === 'function' ? (await getData('config.json').catch(() => ({})))?.baseDir : null);

  // 3. Atomically write all validated files to userDataPath and effectiveBaseDir
  const restoredFiles = [];
  for (const [fname, payload] of Object.entries(validatedPayloads)) {
    const jsonStr = JSON.stringify(payload, null, 2);
    await writeFileAtomic(path.join(userDataPath, fname), jsonStr);
    if (effectiveBaseDir && path.resolve(effectiveBaseDir) !== path.resolve(userDataPath)) {
      await writeFileAtomic(path.join(effectiveBaseDir, fname), jsonStr).catch((err) => {
        log.warn(`[ShutdownSnapshotService] Could not sync restored ${fname} to baseDir:`, err.message);
      });
    }
    restoredFiles.push(fname);
  }

  if (dataManager) {
    if (typeof dataManager.clearCache === 'function') {
      dataManager.clearCache();
    }
    if (effectiveBaseDir) {
      dataManager.baseDir = effectiveBaseDir;
    }
  } else if (typeof saveData === 'function') {
    for (const [fname, payload] of Object.entries(validatedPayloads)) {
      await saveData(fname, payload).catch(() => {});
    }
  }

  // Dismiss current alert after successful restore
  await dismissAnomalyAlert({ userDataPath, snapshotId }).catch(() => {});

  const counts = computeDatasetCounts(validatedPayloads);
  log.info(`[ShutdownSnapshotService] Restored snapshot ${snapshotId} (${restoredFiles.length} files).`);

  return {
    success: true,
    snapshotId,
    restoredFiles,
    counts,
  };
}

module.exports = {
  SNAPSHOT_FILES,
  LOCAL_SNAPSHOTS_DIRNAME,
  BASEDIR_SNAPSHOTS_DIRNAME,
  getSnapshotRoots,
  computeDatasetCounts,
  createSnapshot,
  listSnapshots,
  checkStartupAnomalies,
  dismissAnomalyAlert,
  restoreSnapshot,
};
