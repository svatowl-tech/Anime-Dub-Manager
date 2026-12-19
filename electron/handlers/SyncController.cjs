const YandexDiskService = require('../services/YandexDiskService.cjs');
const log = require('electron-log');
const path = require('path');
const fs = require('fs/promises');
const { wrapIpcHandler } = require('../lib/IpcWrapper.cjs');

const {
  MTIME_TOLERANCE_MS,
  parseValidTimestamp,
  mergeEntityRecord,
  mergeConfigRecord,
  mergeEntityLists,
  compareFreshness,
  readJsonSafe,
  writeFileAtomic,
} = require('../lib/dataMerge.cjs');

const MEDIA_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.avi', '.mov', '.ts', '.webm',
  '.m4a', '.wav', '.flac', '.mp3', '.ogg', '.aac', '.opus'
]);

const SYNC_JSON_FILES = [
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

function createSyncOperations({ getData, saveData, dataPath, getYandexService }) {
  async function createPreSyncBackup(file) {
    try {
      const localPath = path.join(dataPath, file);
      await fs.access(localPath);
      const backupDir = path.join(dataPath, 'backups');
      await fs.mkdir(backupDir, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      await fs.copyFile(localPath, path.join(backupDir, `${file}.${ts}.presync.bak`));
    } catch (_) {
      // Ignore if file doesn't exist yet
    }
  }

  async function downloadAtomic(yandexService, token, remotePath, targetLocalPath) {
    const tempPath = `${targetLocalPath}.${process.pid}.${Date.now()}.download.tmp`;
    try {
      await yandexService.downloadFile(token, remotePath, tempPath);
      await fs.mkdir(path.dirname(targetLocalPath), { recursive: true });
      await fs.rename(tempPath, targetLocalPath);
    } catch (err) {
      await fs.unlink(tempPath).catch(() => {});
      throw err;
    }
  }

  async function mergeJsonPairForFile(file, localData, remoteData) {
    if (file === 'config.json') {
      const { merged, changed } = mergeConfigRecord(localData, remoteData);
      return { merged, changed, stats: null };
    }

    const isEpisode = file === 'episodes.json';
    const isProject = file === 'projects.json';
    const isTombstoneList = file === 'deleted_episodes.json' || file === 'deleted_projects.json';

    let tombList = [];
    if (isEpisode || isProject) {
      const tombFile = isEpisode ? 'deleted_episodes.json' : 'deleted_projects.json';
      tombList = await getData(tombFile).catch(() => []);
    }

    return mergeEntityLists(
      Array.isArray(localData) ? localData : [],
      Array.isArray(remoteData) ? remoteData : [],
      tombList,
      { isEpisode, isProject, isTombstoneList }
    );
  }

  async function pushDirSafe(yandexService, token, localDir, remoteDir, deadlineTs = Date.now() + 45000, stats = { uploaded: 0, skippedRemoteNewer: 0, skippedUnchanged: 0 }) {
    if (Date.now() > deadlineTs) return stats;
    await yandexService.ensureFolder(token, remoteDir);

    // Fetch remote directory listing once per folder to compare timestamps safely
    const remoteItemsByName = new Map();
    try {
      const remoteMeta = await yandexService.getFileMeta(token, remoteDir);
      if (remoteMeta && remoteMeta._embedded && Array.isArray(remoteMeta._embedded.items)) {
        for (const rItem of remoteMeta._embedded.items) {
          if (rItem && rItem.name) remoteItemsByName.set(rItem.name, rItem);
        }
      }
    } catch (e) {
      log.warn(`[SyncController] Could not read remote meta for ${remoteDir}:`, e.message);
    }

    const items = await fs.readdir(localDir, { withFileTypes: true }).catch(() => []);

    for (const item of items) {
      if (Date.now() > deadlineTs) break;
      const localPath = path.join(localDir, item.name);
      const remotePath = `${remoteDir}/${item.name}`;

      if (item.isDirectory()) {
        if (item.name.toLowerCase() === '_adm_snapshots') continue;
        await pushDirSafe(yandexService, token, localPath, remotePath, deadlineTs, stats);
      } else if (item.isFile()) {
        const ext = path.extname(item.name).toLowerCase();
        if (MEDIA_EXTENSIONS.has(ext)) continue;

        try {
          const localStat = await fs.stat(localPath);
          const remoteItem = remoteItemsByName.get(item.name);

          if (!remoteItem) {
            await yandexService.uploadFile(token, localPath, remotePath);
            stats.uploaded++;
            continue;
          }

          const remoteMtimeMs = parseValidTimestamp(remoteItem.modified, true);
          const lowerName = item.name.toLowerCase();

          // For episode.json / project.json, never let a stale local file overwrite a newer remote JSON
          if (lowerName === 'episode.json' || lowerName === 'project.json' || /^episode_\d+\.json$/.test(lowerName)) {
            if (remoteMtimeMs > 0 && localStat.mtimeMs + MTIME_TOLERANCE_MS < remoteMtimeMs) {
              const tempRemote = `${localPath}.${process.pid}.${Date.now()}.remote.tmp`;
              try {
                await yandexService.downloadFile(token, remotePath, tempRemote);
                const [localRes, remoteRes] = await Promise.all([
                  readJsonSafe(localPath),
                  readJsonSafe(tempRemote),
                ]);
                if (localRes.ok && remoteRes.ok) {
                  const mergeRes = mergeEntityRecord(localRes.data, remoteRes.data);
                  if (mergeRes.source === 'remote') {
                    // Remote is genuinely newer: update local and skip overwriting remote
                    await writeFileAtomic(localPath, JSON.stringify(mergeRes.merged, null, 2));
                    stats.skippedRemoteNewer++;
                    continue;
                  }
                  if (mergeRes.changed) {
                    await writeFileAtomic(localPath, JSON.stringify(mergeRes.merged, null, 2));
                  }
                } else {
                  stats.skippedRemoteNewer++;
                  continue;
                }
              } finally {
                await fs.unlink(tempRemote).catch(() => {});
              }
            } else if (typeof remoteItem.size === 'number' && remoteItem.size === localStat.size && Math.abs(localStat.mtimeMs - remoteMtimeMs) <= MTIME_TOLERANCE_MS) {
              stats.skippedUnchanged++;
              continue;
            }
          } else {
            // Non-metadata files: never overwrite strictly newer remote files
            if (remoteMtimeMs > 0 && remoteMtimeMs > localStat.mtimeMs + MTIME_TOLERANCE_MS) {
              stats.skippedRemoteNewer++;
              continue;
            }
            if (typeof remoteItem.size === 'number' && remoteItem.size === localStat.size && Math.abs(localStat.mtimeMs - remoteMtimeMs) <= MTIME_TOLERANCE_MS) {
              stats.skippedUnchanged++;
              continue;
            }
          }

          await yandexService.uploadFile(token, localPath, remotePath);
          stats.uploaded++;
        } catch (e) {
          log.error(`Sync push error for ${item.name}:`, e.message);
        }
      }
    }

    return stats;
  }

  async function doCloudPush() {
    const config = await getData('config.json');
    if (!config?.yandexToken) throw new Error('Yandex Disk not connected');

    const yandexService = await getYandexService();
    const results = [];

    // 1. Merge-before-push for data JSONs so a stale machine can NEVER overwrite newer cloud data
    await yandexService.ensureFolder(config.yandexToken, 'disk:/AnimeDubManagerData');
    for (const file of SYNC_JSON_FILES) {
      const localPath = path.join(dataPath, file);
      const remotePath = `disk:/AnimeDubManagerData/${file}`;
      const tempPath = `${localPath}.${process.pid}.${Date.now()}.pushcheck.tmp`;
      try {
        await fs.access(localPath);
      } catch (_) {
        results.push({ file, status: 'skipped' });
        continue;
      }

      try {
        const localRes = await readJsonSafe(localPath);
        if (!localRes.ok) {
          results.push({ file, status: 'skipped_invalid_local' });
          continue;
        }

        const remoteMeta = await yandexService.getFileMeta(config.yandexToken, remotePath);
        let shouldUpload = true;
        let mergedFromRemote = false;

        if (remoteMeta) {
          try {
            await yandexService.downloadFile(config.yandexToken, remotePath, tempPath);
            const remoteRes = await readJsonSafe(tempPath);
            if (remoteRes.ok) {
              const mergeRes = await mergeJsonPairForFile(file, localRes.data, remoteRes.data);
              if (mergeRes.changed) {
                // Cloud had newer/extra records: save merged result locally first!
                await createPreSyncBackup(file);
                await saveData(file, mergeRes.merged);
                mergedFromRemote = true;
              }

              // Check if local/merged actually has anything newer than remote
              if (file === 'config.json') {
                const remoteCfgCheck = mergeConfigRecord(remoteRes.data, mergeRes.merged);
                shouldUpload = remoteCfgCheck.changed;
              } else {
                const isEpisode = file === 'episodes.json';
                const isProject = file === 'projects.json';
                const isTombstoneList = file === 'deleted_episodes.json' || file === 'deleted_projects.json';
                const remoteDiff = mergeEntityLists(
                  Array.isArray(remoteRes.data) ? remoteRes.data : [],
                  Array.isArray(mergeRes.merged) ? mergeRes.merged : [],
                  [],
                  { isEpisode, isProject, isTombstoneList, ignoreTombstones: true }
                );
                shouldUpload = remoteDiff.changed;
              }
            }
          } finally {
            await fs.unlink(tempPath).catch(() => {});
          }
        }

        if (shouldUpload) {
          await yandexService.uploadFile(config.yandexToken, localPath, remotePath);
          results.push({ file, status: mergedFromRemote ? 'merged_and_pushed' : 'pushed' });
        } else {
          results.push({ file, status: mergedFromRemote ? 'pulled_newer_from_cloud' : 'up_to_date' });
        }
      } catch (e) {
        log.error(`[SyncController] Error pushing ${file}:`, e.message);
        results.push({ file, status: 'error: ' + e.message });
      }
    }

    // 2. Sync projects in baseDir (newest-wins, never overwriting newer remote files)
    if (config.baseDir) {
      try {
        const pushStats = await pushDirSafe(yandexService, config.yandexToken, config.baseDir, 'disk:/AnimeDubManagerProjects', Date.now() + 40000);
        results.push({ folder: 'projects', status: 'pushed', ...pushStats });
      } catch (e) {
        log.error('Failed to sync projects:', e);
        results.push({ folder: 'projects', status: 'failed: ' + e.message });
      }
    }

    return results;
  }

  async function doCloudPull(options = {}) {
    const config = await getData('config.json');
    if (!config?.yandexToken) throw new Error('Yandex Disk not connected');

    const yandexService = await getYandexService();
    const results = [];
    const isLightweight = Boolean(options && options.lightweight && !config.isFirstSync);
    const pullDeadline = Date.now() + (isLightweight ? 15000 : 45000);

    // 1. Pull JSONs (tombstones first so deleted items are never resurrected)
    for (const file of SYNC_JSON_FILES) {
      if (Date.now() > pullDeadline) break;
      const localPath = path.join(dataPath, file);
      const remotePath = `disk:/AnimeDubManagerData/${file}`;
      const tempPath = `${localPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        const meta = await yandexService.getFileMeta(config.yandexToken, remotePath);
        if (!meta) continue;

        await yandexService.downloadFile(config.yandexToken, remotePath, tempPath);

        try {
          const remoteRes = await readJsonSafe(tempPath);
          if (!remoteRes.ok) {
            throw new Error(`Invalid remote JSON for ${file}: ${remoteRes.error?.message || 'parse error'}`);
          }
          const remoteData = remoteRes.data;

          let localData;
          const localRes = await readJsonSafe(localPath);
          if (localRes.ok) {
            localData = localRes.data;
          } else {
            localData = file === 'config.json' ? {} : [];
          }

          const mergeRes = await mergeJsonPairForFile(file, localData, remoteData);

          if (mergeRes.changed) {
            await createPreSyncBackup(file);
            await saveData(file, mergeRes.merged);
          }

          results.push({
            file,
            status: mergeRes.changed ? 'pulled_and_merged' : 'up_to_date',
            ...(mergeRes.stats ? { stats: mergeRes.stats } : {}),
          });
        } catch (mergeErr) {
          // NEVER overwrite local data on merge/parse failure!
          log.error(`[SyncController] Safe merge error for ${file} (local data preserved):`, mergeErr);
          results.push({ file, status: 'error: ' + mergeErr.message });
        } finally {
          await fs.unlink(tempPath).catch(() => {});
        }
      } catch (e) {
        results.push({ file, status: 'error: ' + e.message });
      }
    }

    // 2. Pull Projects (newest-wins per file — never overwrite newer local files!)
    let downloadedFilesCount = 0;
    let skippedLocalNewerCount = 0;
    let mergedJsonFilesCount = 0;

    if (!isLightweight && config.baseDir && Date.now() < pullDeadline) {
      try {
        await fs.mkdir(config.baseDir, { recursive: true });

        async function pullDirRecursive(remotePath, localPath) {
          if (Date.now() > pullDeadline) return;
          const meta = await yandexService.getFileMeta(config.yandexToken, remotePath);
          if (!meta || !meta._embedded || !meta._embedded.items) return;

          for (const item of meta._embedded.items) {
            if (Date.now() > pullDeadline) break;
            const itemRemotePath = item.path;
            const itemLocalPath = path.join(localPath, item.name);

            if (item.type === 'dir') {
              if (item.name && item.name.toLowerCase() === '_adm_snapshots') continue;
              await fs.mkdir(itemLocalPath, { recursive: true });
              await pullDirRecursive(itemRemotePath, itemLocalPath);
            } else {
              const ext = path.extname(item.name).toLowerCase();
              if (MEDIA_EXTENSIONS.has(ext)) continue;

              try {
                const localStat = await fs.stat(itemLocalPath).catch(() => null);
                const remoteMtimeMs = parseValidTimestamp(item.modified, true);

                // Brand new file locally: download atomically
                if (!localStat) {
                  await downloadAtomic(yandexService, config.yandexToken, itemRemotePath, itemLocalPath);
                  downloadedFilesCount++;
                  continue;
                }

                // Skip strictly unchanged file (same size and same mtime within tolerance)
                if (
                  typeof item.size === 'number' &&
                  localStat.size === item.size &&
                  remoteMtimeMs > 0 &&
                  Math.abs(localStat.mtimeMs - remoteMtimeMs) <= MTIME_TOLERANCE_MS
                ) {
                  continue;
                }

                const lowerName = item.name.toLowerCase();
                if (lowerName === 'episode.json' || lowerName === 'project.json' || /^episode_\d+\.json$/.test(lowerName)) {
                  const tempRemote = `${itemLocalPath}.${process.pid}.${Date.now()}.tmp`;
                  try {
                    await yandexService.downloadFile(config.yandexToken, itemRemotePath, tempRemote);
                    const [localJsonRes, remoteJsonRes] = await Promise.all([
                      readJsonSafe(itemLocalPath),
                      readJsonSafe(tempRemote),
                    ]);

                    if (localJsonRes.ok && remoteJsonRes.ok && localJsonRes.data && remoteJsonRes.data) {
                      const mergeRes = mergeEntityRecord(localJsonRes.data, remoteJsonRes.data);
                      if (mergeRes.changed) {
                        await writeFileAtomic(itemLocalPath, JSON.stringify(mergeRes.merged, null, 2));
                        mergedJsonFilesCount++;
                      } else {
                        skippedLocalNewerCount++;
                      }
                    } else if (!localJsonRes.ok && remoteJsonRes.ok) {
                      await fs.rename(tempRemote, itemLocalPath);
                      downloadedFilesCount++;
                    } else {
                      skippedLocalNewerCount++;
                    }
                  } finally {
                    await fs.unlink(tempRemote).catch(() => {});
                  }
                } else if (ext === '.json') {
                  const tempRemote = `${itemLocalPath}.${process.pid}.${Date.now()}.tmp`;
                  try {
                    await yandexService.downloadFile(config.yandexToken, itemRemotePath, tempRemote);
                    const [localJsonRes, remoteJsonRes] = await Promise.all([
                      readJsonSafe(itemLocalPath),
                      readJsonSafe(tempRemote),
                    ]);
                    if (remoteJsonRes.ok) {
                      const freshness = compareFreshness({
                        localJson: localJsonRes.ok ? localJsonRes.data : null,
                        remoteJson: remoteJsonRes.data,
                        localMtimeMs: localStat.mtimeMs,
                        remoteMtimeMs,
                      });
                      if (!localJsonRes.ok || freshness === 'remote_newer') {
                        await fs.rename(tempRemote, itemLocalPath);
                        downloadedFilesCount++;
                      } else {
                        skippedLocalNewerCount++;
                      }
                    }
                  } finally {
                    await fs.unlink(tempRemote).catch(() => {});
                  }
                } else {
                  // Subtitles/text/other files: NEVER overwrite a newer local file with an older remote file
                  if (remoteMtimeMs > 0 && localStat.mtimeMs > remoteMtimeMs + MTIME_TOLERANCE_MS) {
                    skippedLocalNewerCount++;
                    continue;
                  }
                  if (remoteMtimeMs === 0 && typeof item.size === 'number' && localStat.size === item.size) {
                    continue;
                  }
                  await downloadAtomic(yandexService, config.yandexToken, itemRemotePath, itemLocalPath);
                  downloadedFilesCount++;
                }
              } catch (e) {
                log.error(`Failed to safely pull ${item.name}:`, e.message);
              }
            }
          }
        }

        await pullDirRecursive('disk:/AnimeDubManagerProjects', config.baseDir);
        const totalUpdated = downloadedFilesCount + mergedJsonFilesCount;
        results.push({
          folder: 'projects',
          status: totalUpdated > 0 ? 'pulled' : 'up_to_date',
          count: totalUpdated,
          downloaded: downloadedFilesCount,
          mergedJson: mergedJsonFilesCount,
          skippedLocalNewer: skippedLocalNewerCount,
        });

        // Reconcile newly pulled/merged episode.json/project.json back into DB safely
        if (totalUpdated > 0) {
          try {
            const ProjectScanner = require('../lib/ProjectScanner.cjs');
            await ProjectScanner.scanAndRecoverAllProjects(getData, saveData, dataPath, config.baseDir);
          } catch (scanErr) {
            log.warn('[SyncController] Post-pull scan warning:', scanErr.message);
          }
        }
      } catch (e) {
        log.error('Failed to pull projects:', e);
        results.push({ folder: 'projects', status: 'failed: ' + e.message });
      }
    }

    if (config.isFirstSync) {
      const latestCfg = (await getData('config.json').catch(() => config)) || config;
      await saveData('config.json', { ...latestCfg, isFirstSync: false });
    }

    return results;
  }

  return { doCloudPush, doCloudPull, pushDirSafe };
}

function registerSyncHandlers(getData, saveData, dataPath) {
  const { ipcMain, app } = require('electron');
  async function getYandexService() {
    const config = await getData('config.json');
    const clientId = config?.yandexClientId || process.env.YANDEX_CLIENT_ID || 'ba2d620516e94f91b713e1afaa74283e';
    const clientSecret = config?.yandexClientSecret || process.env.YANDEX_CLIENT_SECRET || 'd7bf8221a1a74aeea750887581de5ea6';
    
    if (!clientId || !clientSecret) {
      throw new Error('Yandex Client ID or Secret is not configured in settings.');
    }

    return new YandexDiskService(
      clientId,
      clientSecret,
      'https://oauth.yandex.ru/verification_code'
    );
  }

  ipcMain.handle('yandex-get-auth-url', wrapIpcHandler(async () => {
    const yandexService = await getYandexService();
    return await yandexService.getAuthUrl();
  }));

  ipcMain.handle('yandex-exchange-token', wrapIpcHandler(async (event, { code }) => {
    const yandexService = await getYandexService();
    const tokenData = await yandexService.exchangeCodeForToken(code);
    const config = await getData('config.json') || {};
    await saveData('config.json', { ...config, yandexToken: tokenData.access_token, syncEnabled: true, isFirstSync: true });
    return true;
  }));

  ipcMain.handle('yandex-disconnect', wrapIpcHandler(async () => {
    const config = await getData('config.json') || {};
    const { yandexToken, syncEnabled, ...rest } = config;
    await saveData('config.json', rest);
    return true;
  }));

  ipcMain.handle('cloud-sync-status', wrapIpcHandler(async () => {
    const config = await getData('config.json');
    return {
      connected: !!config?.yandexToken,
      enabled: !!config?.syncEnabled,
    };
  }));

  const { doCloudPush, doCloudPull } = createSyncOperations({
    getData,
    saveData,
    dataPath,
    getYandexService,
  });

  app.doCloudPush = doCloudPush;
  ipcMain.handle('cloud-push', wrapIpcHandler(doCloudPush));
  ipcMain.handle('cloud-pull', wrapIpcHandler(async (event, options = {}) => {
    return await doCloudPull(options);
  }));

  // New Handlers for Extended Yandex Disk API
  ipcMain.handle('yandex-get-disk-info', wrapIpcHandler(async () => {
    const config = await getData('config.json');
    if (!config?.yandexToken) throw new Error('Yandex Disk not connected');
    const yandexService = await getYandexService();
    return await yandexService.getDiskInfo(config.yandexToken);
  }));

  ipcMain.handle('yandex-get-flat-files', wrapIpcHandler(async (event, { limit, offset, media_type }) => {
    const config = await getData('config.json');
    if (!config?.yandexToken) throw new Error('Yandex Disk not connected');
    const yandexService = await getYandexService();
    return await yandexService.getFlatFilesList(config.yandexToken, limit, offset, media_type);
  }));

  ipcMain.handle('yandex-copy-resource', wrapIpcHandler(async (event, { from, toPath, overwrite }) => {
    const config = await getData('config.json');
    if (!config?.yandexToken) throw new Error('Yandex Disk not connected');
    const yandexService = await getYandexService();
    return await yandexService.copyResource(config.yandexToken, from, toPath, overwrite);
  }));

  ipcMain.handle('yandex-move-resource', wrapIpcHandler(async (event, { from, toPath, overwrite }) => {
    const config = await getData('config.json');
    if (!config?.yandexToken) throw new Error('Yandex Disk not connected');
    const yandexService = await getYandexService();
    return await yandexService.moveResource(config.yandexToken, from, toPath, overwrite);
  }));

  ipcMain.handle('yandex-delete-resource', wrapIpcHandler(async (event, { remotePath, permanently }) => {
    const config = await getData('config.json');
    if (!config?.yandexToken) throw new Error('Yandex Disk not connected');
    const yandexService = await getYandexService();
    return await yandexService.deleteResource(config.yandexToken, remotePath, permanently);
  }));

  ipcMain.handle('yandex-create-folder', wrapIpcHandler(async (event, { remotePath }) => {
    const config = await getData('config.json');
    if (!config?.yandexToken) throw new Error('Yandex Disk not connected');
    const yandexService = await getYandexService();
    return await yandexService.createFolder(config.yandexToken, remotePath);
  }));

  ipcMain.handle('yandex-publish-resource', wrapIpcHandler(async (event, { remotePath }) => {
    const config = await getData('config.json');
    if (!config?.yandexToken) throw new Error('Yandex Disk not connected');
    const yandexService = await getYandexService();
    return await yandexService.publishResource(config.yandexToken, remotePath);
  }));

  ipcMain.handle('yandex-unpublish-resource', wrapIpcHandler(async (event, { remotePath }) => {
    const config = await getData('config.json');
    if (!config?.yandexToken) throw new Error('Yandex Disk not connected');
    const yandexService = await getYandexService();
    return await yandexService.unpublishResource(config.yandexToken, remotePath);
  }));

  ipcMain.handle('yandex-get-public-meta', wrapIpcHandler(async (event, { publicKey, relativePath }) => {
    const yandexService = await getYandexService();
    return await yandexService.getPublicResourceMeta(publicKey, relativePath);
  }));

  ipcMain.handle('yandex-download-public-resource', wrapIpcHandler(async (event, { publicKey, relativePath, fileName }) => {
    const targetLocalPath = path.join(dataPath, fileName || 'download');
    const yandexService = await getYandexService();
    await yandexService.downloadPublicResource(publicKey, relativePath, targetLocalPath);
    return targetLocalPath;
  }));

  ipcMain.handle('yandex-save-public-resource', wrapIpcHandler(async (event, { publicKey, relativePath, saveName }) => {
    const config = await getData('config.json');
    if (!config?.yandexToken) throw new Error('Yandex Disk not connected');
    const yandexService = await getYandexService();
    return await yandexService.savePublicResourceToDisk(config.yandexToken, publicKey, relativePath, saveName);
  }));
}

module.exports = { registerSyncHandlers, createSyncOperations };
