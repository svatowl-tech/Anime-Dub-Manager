const { ipcMain, dialog } = require('electron');
const fs = require('fs');
const { wrapIpcHandler } = require('../lib/IpcWrapper.cjs');
const {
  upsertProjectDomainStores,
  hydrateProjectsWithDomainStores,
} = require('../services/ProjectDomainStoreService.cjs');

function registerProjectHandlers(getData, saveData, mainWindow) {
  // Generic CRUD handlers
  const entities = [
    { name: 'participant', filename: 'participants.json' },
    { name: 'project', filename: 'projects.json' }
  ];

  for (const { name, filename } of entities) {
    if (name !== 'project') {
      ipcMain.handle(`get-${name}s`, wrapIpcHandler(async () => {
        return await getData(filename);
      }));
    }

    ipcMain.handle(`save-${name}`, wrapIpcHandler(async (event, item) => {
      if (!item || !item.id) throw new Error(`Invalid ${name} data`);

      if (name === 'project' && (item.id === 'standalone' || String(item.id).startsWith('standalone'))) {
        return await getData(filename);
      }
      
      const items = await getData(filename);
      const index = items.findIndex((i) => i.id === item.id);
      
      let dataToSave = { ...item };
      dataToSave.updatedAt = new Date().toISOString();
      if (!dataToSave.createdAt) {
        dataToSave.createdAt = index !== -1 && items[index].createdAt ? items[index].createdAt : new Date().toISOString();
      }

      if (name === 'project') {
        const { episodes, soundEngineer, assignedDubbers, ...projectData } = item;
        dataToSave = {
          ...(index !== -1 ? items[index] : {}),
          ...projectData,
          updatedAt: new Date().toISOString(),
          createdAt: index !== -1 && items[index].createdAt ? items[index].createdAt : (projectData.createdAt || new Date().toISOString())
        };

        // If episodes were passed inside project, only persist new episodes that do not exist yet
        // and were not explicitly deleted (tombstoned). Existing episodes are authoritative via save-episode.
        if (Array.isArray(episodes) && episodes.length > 0) {
          try {
            const [allEpisodes, deletedEpisodes] = await Promise.all([
              getData('episodes.json'),
              getData('deleted_episodes.json').catch(() => [])
            ]);
            const deletedEpIds = new Set(Array.isArray(deletedEpisodes) ? deletedEpisodes.map(d => d && d.id).filter(Boolean) : []);
            const deletedEpNums = new Set(
              Array.isArray(deletedEpisodes)
                ? deletedEpisodes
                    .filter(d => d && d.projectId === item.id && typeof d.number === 'number')
                    .map(d => d.number)
                : []
            );
            let episodesModified = false;
            for (const ep of episodes) {
              if (!ep || !ep.id) continue;
              if (deletedEpIds.has(ep.id) || (typeof ep.number === 'number' && deletedEpNums.has(ep.number))) {
                continue;
              }
              const epIdx = allEpisodes.findIndex(
                e => e.id === ep.id || (e.projectId === item.id && typeof ep.number === 'number' && e.number === ep.number)
              );
              if (epIdx === -1) {
                allEpisodes.push({ ...ep, projectId: item.id, updatedAt: new Date().toISOString() });
                episodesModified = true;
              }
            }
            if (episodesModified) {
              await saveData('episodes.json', allEpisodes);
            }
          } catch (e) {
            console.error('Error persisting episodes from save-project:', e);
          }
        }

        // Keep assignedDubberIds in sync with any dubbers assigned in globalMapping or episodes
        if (Array.isArray(dataToSave.assignedDubberIds)) {
          const currentDubbers = new Set(dataToSave.assignedDubberIds);

          // 1. Sync globalMapping dubbers into assignedDubberIds
          if (dataToSave.globalMapping) {
            try {
              const mapping = typeof dataToSave.globalMapping === 'string' ? JSON.parse(dataToSave.globalMapping) : dataToSave.globalMapping;
              if (Array.isArray(mapping)) {
                mapping.forEach(m => {
                  if (m.dubberId && !currentDubbers.has(m.dubberId)) {
                    currentDubbers.add(m.dubberId);
                    dataToSave.assignedDubberIds.push(m.dubberId);
                  }
                });
              }
            } catch (e) {
              console.error('Error syncing globalMapping dubbers into assignedDubberIds:', e);
            }
          }

          // 2. Sync episode assignments into assignedDubberIds
          try {
            const allEpisodes = await getData('episodes.json');
            for (const ep of allEpisodes) {
              if (ep.projectId === item.id && Array.isArray(ep.assignments)) {
                for (const a of ep.assignments) {
                  if (a.dubberId && !currentDubbers.has(a.dubberId)) {
                    currentDubbers.add(a.dubberId);
                    dataToSave.assignedDubberIds.push(a.dubberId);
                  }
                  if (a.substituteId && !currentDubbers.has(a.substituteId)) {
                    currentDubbers.add(a.substituteId);
                    dataToSave.assignedDubberIds.push(a.substituteId);
                  }
                }
              }
            }
          } catch (e) {
            console.error('Error syncing episode dubbers into assignedDubberIds:', e);
          }
        }
      } else if (name === 'participant') {
        dataToSave = {
          ...(index !== -1 ? items[index] : {}),
          ...item,
          updatedAt: new Date().toISOString(),
          createdAt: index !== -1 && items[index].createdAt ? items[index].createdAt : (item.createdAt || new Date().toISOString())
        };
      }

      if (index !== -1) {
        items[index] = dataToSave;
      } else {
        items.push(dataToSave);
      }
      await saveData(filename, items);

      if (name === 'project') {
        await upsertProjectDomainStores(getData, saveData, dataToSave, { forceOverwrite: true });

        try {
          const deletedProjects = await getData('deleted_projects.json');
          if (Array.isArray(deletedProjects) && deletedProjects.length > 0) {
            const nextDeleted = deletedProjects.filter(d => d && d.id !== dataToSave.id);
            if (nextDeleted.length !== deletedProjects.length) {
              await saveData('deleted_projects.json', nextDeleted);
            }
          }
        } catch (_) {}

        try {
          const config = await getData('config.json');
          const baseDir = config?.baseDir || require('electron').app.getPath('userData');
          const ProjectScanner = require('../lib/ProjectScanner.cjs');
          await ProjectScanner.saveProjectJsonOnDisk(baseDir, dataToSave);
        } catch (e) {
          console.error('[save-project] Error saving project.json on disk:', e.message);
        }
      }

      return items;
    }));

    ipcMain.handle(`delete-${name}`, wrapIpcHandler(async (event, id) => {
      if (!id) throw new Error(`Invalid ${name} ID`);
      const items = await getData(filename);
      const targetItem = items.find((i) => i.id === id) || null;
      const filtered = items.filter((i) => i.id !== id);
      await saveData(filename, filtered);

      if (name === 'project' && targetItem) {
        const deletedAt = new Date().toISOString();
        try {
          const deletedProjects = await getData('deleted_projects.json');
          const nextDeletedProj = Array.isArray(deletedProjects) ? deletedProjects.filter(d => d && d.id !== id) : [];
          nextDeletedProj.push({ id: targetItem.id, title: targetItem.title, deletedAt });
          await saveData('deleted_projects.json', nextDeletedProj.slice(-200));
        } catch (_) {}

        try {
          const allEpisodes = await getData('episodes.json');
          const projectEps = allEpisodes.filter(ep => ep.projectId === id);
          if (projectEps.length > 0) {
            const remainingEps = allEpisodes.filter(ep => ep.projectId !== id);
            await saveData('episodes.json', remainingEps);

            const deletedEpisodes = await getData('deleted_episodes.json');
            const nextDeletedEps = Array.isArray(deletedEpisodes) ? [...deletedEpisodes] : [];
            for (const ep of projectEps) {
              if (!nextDeletedEps.some(d => d && d.id === ep.id)) {
                nextDeletedEps.push({ id: ep.id, projectId: ep.projectId, number: ep.number, deletedAt });
              }
            }
            await saveData('deleted_episodes.json', nextDeletedEps.slice(-500));
          }
        } catch (e) {
          console.error('Error cascading project delete to episodes:', e);
        }
      }

      return filtered;
    }));
  }

  const uploadSizeCache = new Map();
  const UPLOAD_SIZE_TTL_MS = 10 * 60 * 1000;

  async function resolveUploadSizeCachedAsync(uploadPath) {
    if (!uploadPath) return undefined;
    const now = Date.now();
    const cached = uploadSizeCache.get(uploadPath);
    if (cached && now - cached.ts < UPLOAD_SIZE_TTL_MS) {
      return cached.size ?? undefined;
    }

    let resolvedSize = null;
    try {
      const stat = await fs.promises.stat(uploadPath);
      if (stat && typeof stat.size === 'number') {
        resolvedSize = stat.size;
      }
    } catch (_) {
      resolvedSize = null;
    }

    uploadSizeCache.set(uploadPath, { size: resolvedSize, ts: now });
    return resolvedSize ?? undefined;
  }

  async function resolveUploadSizesMap(episodesList) {
    const missingPaths = new Set();
    const now = Date.now();
    const resultMap = new Map();
    if (!Array.isArray(episodesList)) return resultMap;

    for (const ep of episodesList) {
      for (const u of (ep && ep.uploads) || []) {
        if (!u || !u.path || (typeof u.size === 'number' && u.size > 0)) continue;
        const cached = uploadSizeCache.get(u.path);
        if (cached && now - cached.ts < UPLOAD_SIZE_TTL_MS) {
          if (cached.size !== null) resultMap.set(u.path, cached.size);
        } else {
          missingPaths.add(u.path);
        }
      }
    }

    const pathsArr = Array.from(missingPaths);
    const CONCURRENCY = 6;
    for (let i = 0; i < pathsArr.length; i += CONCURRENCY) {
      const batch = pathsArr.slice(i, i + CONCURRENCY);
      const stats = await Promise.all(
        batch.map(async (p) => [p, await resolveUploadSizeCachedAsync(p)])
      );
      for (const [p, sz] of stats) {
        if (typeof sz === 'number' && sz > 0) {
          resultMap.set(p, sz);
        }
      }
    }

    return resultMap;
  }

  let getProjectsInFlight = null;

  // Optimized get-projects handler with O(1) indexing and async upload size caching
  ipcMain.handle('get-projects', wrapIpcHandler(async () => {
    if (getProjectsInFlight) {
      return await getProjectsInFlight;
    }

    getProjectsInFlight = (async () => {
      const [rawProjects, episodes, participants] = await Promise.all([
        getData('projects.json'),
        getData('episodes.json'),
        getData('participants.json')
      ]);

      const [{ projects }, resolvedSizes] = await Promise.all([
        hydrateProjectsWithDomainStores(getData, saveData, rawProjects, {
          persistProjectsIfChanged: true,
          protectArchiveStatus: true,
        }),
        resolveUploadSizesMap(episodes),
      ]);

      const participantMap = new Map();
      if (Array.isArray(participants)) {
        for (const p of participants) {
          if (p && p.id) participantMap.set(p.id, p);
        }
      }

      let episodesNeedPersist = false;
      const episodesByProject = new Map();
      if (Array.isArray(episodes)) {
        for (const ep of episodes) {
          if (!ep || !ep.projectId) continue;
          let list = episodesByProject.get(ep.projectId);
          if (!list) {
            list = [];
            episodesByProject.set(ep.projectId, list);
          }
          list.push(ep);
        }
      }

      const hydratedProjects = (projects || []).map(project => {
        const rawEpisodes = (episodesByProject.get(project.id) || [])
          .slice()
          .sort((a, b) => (a.number || 0) - (b.number || 0));
        const projectEpisodes = rawEpisodes.map(ep => {
          const assignments = (ep.assignments || []).map(assignment => {
            const dubber = assignment.dubberId ? participantMap.get(assignment.dubberId) : undefined;
            const substitute = assignment.substituteId ? participantMap.get(assignment.substituteId) : undefined;
            return { ...assignment, dubber, substitute };
          });
          const uploads = (ep.uploads || []).map(upload => {
            const uploadedBy = upload.uploadedById ? participantMap.get(upload.uploadedById) : undefined;
            let size = upload.size;
            if (!size && upload.path) {
              const resolved = resolvedSizes.get(upload.path);
              if (typeof resolved === 'number' && resolved > 0) {
                size = resolved;
                upload.size = resolved;
                episodesNeedPersist = true;
              }
            }
            return { ...upload, uploadedBy, ...(size !== undefined ? { size } : {}) };
          });
          return { ...ep, assignments, uploads };
        });

        const soundEngineer = project.soundEngineerId ? participantMap.get(project.soundEngineerId) : undefined;
        const assignedDubbers = (project.assignedDubberIds || [])
          .map(id => participantMap.get(id))
          .filter(Boolean);

        return { ...project, episodes: projectEpisodes, soundEngineer, assignedDubbers };
      });

      if (episodesNeedPersist && Array.isArray(episodes)) {
        saveData('episodes.json', episodes).catch(() => {});
      }

      return hydratedProjects;
    })().finally(() => {
      getProjectsInFlight = null;
    });

    return await getProjectsInFlight;
  }));

  // Dedicated scan-projects handler (non-destructive newest-wins revalidation & recovery)
  ipcMain.handle('scan-projects', wrapIpcHandler(async (event, options = {}) => {
    const ProjectScanner = require('../lib/ProjectScanner.cjs');
    const config = await getData('config.json');
    const userDataPath = require('electron').app.getPath('userData');
    const baseDir = config?.baseDir || userDataPath;
    const scanOpts = {
      targetDir: options && typeof options.targetDir === 'string' && options.targetDir.trim()
        ? options.targetDir.trim()
        : undefined,
      ignoreTombstones: Boolean(options && options.ignoreTombstones),
    };
    return await ProjectScanner.scanAndRecoverAllProjects(getData, saveData, userDataPath, baseDir, scanOpts);
  }));

  // Custom get-project handler by ID with O(1) indexing and async upload size caching
  ipcMain.handle('get-project', wrapIpcHandler(async (event, projectId) => {
    const [rawProjects, episodes, participants] = await Promise.all([
      getData('projects.json'),
      getData('episodes.json'),
      getData('participants.json')
    ]);

    const { projects } = await hydrateProjectsWithDomainStores(getData, saveData, rawProjects, {
      persistProjectsIfChanged: true,
      protectArchiveStatus: true,
    });

    const project = (projects || []).find(p => p.id === projectId);
    if (!project) throw new Error('Project not found');

    const rawProjectEpisodes = (episodes || [])
      .filter(ep => ep.projectId === project.id)
      .sort((a, b) => (a.number || 0) - (b.number || 0));

    const resolvedSizes = await resolveUploadSizesMap(rawProjectEpisodes);

    const participantMap = new Map();
    if (Array.isArray(participants)) {
      for (const p of participants) {
        if (p && p.id) participantMap.set(p.id, p);
      }
    }

    const projectEpisodes = rawProjectEpisodes.map(ep => {
      const assignments = (ep.assignments || []).map(assignment => {
        const dubber = assignment.dubberId ? participantMap.get(assignment.dubberId) : undefined;
        const substitute = assignment.substituteId ? participantMap.get(assignment.substituteId) : undefined;
        return { ...assignment, dubber, substitute };
      });
      const uploads = (ep.uploads || []).map(upload => {
        const uploadedBy = upload.uploadedById ? participantMap.get(upload.uploadedById) : undefined;
        const size = upload.size || (upload.path ? resolvedSizes.get(upload.path) : undefined);
        return { ...upload, uploadedBy, ...(size !== undefined ? { size } : {}) };
      });
      return { ...ep, assignments, uploads };
    });

    const soundEngineer = project.soundEngineerId ? participantMap.get(project.soundEngineerId) : undefined;
    const assignedDubbers = (project.assignedDubberIds || [])
      .map(id => participantMap.get(id))
      .filter(Boolean);

    return { ...project, episodes: projectEpisodes, soundEngineer, assignedDubbers };
  }));

  // Import participants
  ipcMain.handle('import-participants', wrapIpcHandler(async (event, imported) => {
    if (!Array.isArray(imported)) throw new Error('Invalid participants data');
    await saveData('participants.json', imported);
    return true;
  }));
}

module.exports = { registerProjectHandlers };
