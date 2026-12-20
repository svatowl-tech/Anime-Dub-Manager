const log = require('electron-log');
const {
  getEffectiveTimestamp,
  isDeepEqualJson,
  mergeEntityRecord,
} = require('../lib/dataMerge.cjs');

const DOMAIN_STORE_FILES = [
  'project_states.json',
  'project_aliases.json',
  'project_templates.json',
  'project_links.json',
];

const STATE_FIELDS = [
  'status',
  'archivedAt',
  'isArchived',
  'lastActiveEpisode',
  'totalEpisodes',
  'airedEpisodes',
  'isOngoing',
  'nextEpisodeDate',
  'deadline',
  'defaultEpisodeDeadlineDays',
  'defaultEpisodeDeadlineHour',
  'defaultEpisodeDeadlineMinute',
  'assignedDubberIds',
  'soundEngineerId',
];

const ALIAS_FIELDS = [
  'characterAliases',
  'nameStresses',
  'globalMapping',
  'characters',
];

const TEMPLATE_FIELDS = [
  'tgPostTemplate',
  'tgArticleTemplate',
  'vkPostTemplate',
  'finalTgPostTemplate',
  'linksTemplate',
  'startMessageTemplate',
  'soundEngineerMessageTemplate',
  'fixesMessageTemplate',
  'statusMessageTemplate',
  'defaultTemplateType',
  'coverSettings',
  'tgReleaseChannelId',
  'tgWorkGroupId',
  'tgStartTemplate',
  'tgReminderTemplate',
  'tgFixTemplate',
  'tgTrackReceivedTemplate',
  'autoTriggersConfig',
];

const LINK_FIELDS = [
  'links',
  'posterUrl',
  'synopsis',
  'typeAndSeason',
  'emoji',
  'releaseType',
  'anime365Id',
  'originalTitle',
  'year',
];

const BUCKET_DEFS = [
  { filename: 'project_states.json', fields: STATE_FIELDS, bucket: 'states' },
  { filename: 'project_aliases.json', fields: ALIAS_FIELDS, bucket: 'aliases' },
  { filename: 'project_templates.json', fields: TEMPLATE_FIELDS, bucket: 'templates' },
  { filename: 'project_links.json', fields: LINK_FIELDS, bucket: 'links' },
];

function normalizeTitleKey(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-z0-9а-я]/gi, '')
    .trim();
}

function isBlankOrEmptyJsonValue(val) {
  if (val === null || val === undefined) return true;
  if (typeof val === 'string') {
    const t = val.trim();
    return t === '' || t === '{}' || t === '[]' || t === 'null';
  }
  if (Array.isArray(val)) return val.length === 0;
  if (typeof val === 'object') return Object.keys(val).length === 0;
  return false;
}

function hasAnyPopulatedField(obj, fields) {
  if (!obj || typeof obj !== 'object') return false;
  return fields.some((f) => obj[f] !== undefined && !isBlankOrEmptyJsonValue(obj[f]));
}

function buildDomainRecordFromProject(project, fields, nowIso = new Date().toISOString()) {
  if (!project || !project.id) return null;
  const rec = {
    id: project.id,
    projectId: project.id,
    projectTitle: project.title || '',
    normalizedTitle: normalizeTitleKey(project.title),
    createdAt: project.createdAt || nowIso,
    updatedAt: project.updatedAt || nowIso,
  };
  for (const field of fields) {
    if (project[field] !== undefined) {
      rec[field] = project[field];
    }
  }
  return rec;
}

function findMatchingDomainRecord(records, project, claimedProjectIds = null) {
  if (!Array.isArray(records) || !project) return { record: null, matchedBy: null };

  if (project.id) {
    const byId = records.find((r) => r && (r.projectId === project.id || r.id === project.id));
    if (byId) return { record: byId, matchedBy: 'id' };
  }

  const normTitle = normalizeTitleKey(project.title);
  if (normTitle) {
    const candidates = records.filter((r) => {
      if (!r) return false;
      const rNorm = r.normalizedTitle || normalizeTitleKey(r.projectTitle);
      if (!rNorm || rNorm !== normTitle) return false;
      if (claimedProjectIds && r.projectId && claimedProjectIds.has(r.projectId)) {
        return false;
      }
      return true;
    });
    if (candidates.length > 0) {
      candidates.sort((a, b) => getEffectiveTimestamp(b) - getEffectiveTimestamp(a));
      return { record: candidates[0], matchedBy: 'title' };
    }
  }

  return { record: null, matchedBy: null };
}

function applyDomainBucketToProject(project, domainRec, fields, options = {}) {
  if (!project || !domainRec) return { project, changed: false };
  const matchedByTitle = options.matchedBy === 'title';
  const protectNonEmpty = options.protectNonEmpty !== false;
  const projTs = getEffectiveTimestamp(project);
  const storeTs = getEffectiveTimestamp(domainRec);

  const next = { ...project };
  let changed = false;

  for (const field of fields) {
    if (domainRec[field] === undefined) continue;
    const storeVal = domainRec[field];
    const projVal = next[field];

    if (isDeepEqualJson(projVal, storeVal)) continue;

    // 1. Domain store record is newer or equal timestamp -> authoritative
    if (storeTs > projTs || matchedByTitle) {
      // Never overwrite a populated project field with an empty store value
      if (isBlankOrEmptyJsonValue(storeVal) && !isBlankOrEmptyJsonValue(projVal)) {
        continue;
      }
      next[field] = storeVal;
      changed = true;
      continue;
    }

    // 2. If project has empty/default value while domain store has rich value, restore it
    if (protectNonEmpty && isBlankOrEmptyJsonValue(projVal) && !isBlankOrEmptyJsonValue(storeVal)) {
      next[field] = storeVal;
      changed = true;
      continue;
    }

    // 3. Special archive protection when matched by title or recovered disk project reset status
    if (
      field === 'status' &&
      options.protectArchiveStatus &&
      domainRec.status === 'COMPLETED' &&
      (projVal === 'ACTIVE' || projVal === 'IN_PROGRESS' || projVal === 'PLANNED' || !projVal)
    ) {
      next.status = 'COMPLETED';
      changed = true;
    }
  }

  return { project: next, changed };
}

async function loadAllDomainStores(getData) {
  const results = await Promise.all(
    BUCKET_DEFS.map(async (def) => {
      try {
        const list = await getData(def.filename);
        return [def.bucket, Array.isArray(list) ? list : []];
      } catch (_) {
        return [def.bucket, []];
      }
    })
  );
  return Object.fromEntries(results);
}

/**
 * Persists a single project's domain buckets (states, aliases, templates, links)
 * whenever the project or any of its settings are explicitly updated.
 */
async function upsertProjectDomainStores(getData, saveData, project, options = {}) {
  if (!project || !project.id || typeof getData !== 'function' || typeof saveData !== 'function') {
    return;
  }
  const nowIso = project.updatedAt || new Date().toISOString();
  const forceOverwrite = options.forceOverwrite !== false;

  await Promise.all(
    BUCKET_DEFS.map(async (def) => {
      try {
        const list = await getData(def.filename);
        const records = Array.isArray(list) ? [...list] : [];
        const incoming = buildDomainRecordFromProject(project, def.fields, nowIso);
        if (!incoming) return;

        const idx = records.findIndex((r) => r && (r.projectId === project.id || r.id === project.id));
        if (idx === -1) {
          records.push(incoming);
          await saveData(def.filename, records);
        } else {
          const existing = records[idx];
          let candidateRec;
          if (forceOverwrite) {
            // Preserve existing updatedAt during diff check so unchanged buckets are never rewritten
            candidateRec = {
              ...existing,
              ...incoming,
              createdAt: existing.createdAt || incoming.createdAt,
              updatedAt: existing.updatedAt || incoming.updatedAt,
            };
          } else {
            const mergedRes = mergeEntityRecord(existing, incoming, { preserveId: true });
            candidateRec = mergedRes.merged;
          }
          if (!isDeepEqualJson(existing, candidateRec)) {
            records[idx] = {
              ...candidateRec,
              updatedAt: forceOverwrite ? nowIso : candidateRec.updatedAt,
            };
            await saveData(def.filename, records);
          }
        }
      } catch (err) {
        log.warn(`[ProjectDomainStoreService] Failed upserting ${def.filename}:`, err.message);
      }
    })
  );
}

/**
 * Removes tombstoned/deleted project entries from domain stores?
 * No — keeping historical aliases/templates safely or allowing optional removal if explicitly purged.
 * Wait: on explicit project deletion we leave projects.json clean, and can optionally keep or prune.
 * Retaining domain records protects against accidental delete+rescan loss, while deleted_projects tombstone prevents ghost projects!
 */

/**
 * Hydrates a list of projects with protected domain stores.
 * Backfills domain stores automatically for any projects that don't have domain entries yet,
 * and repairs any project missing status/aliases/templates/links if domain store holds newer/richer data.
 */
async function hydrateProjectsWithDomainStores(getData, saveData, projects, options = {}) {
  if (!Array.isArray(projects) || projects.length === 0) {
    return { projects: Array.isArray(projects) ? projects : [], projectsChanged: false, storesBackfilled: false };
  }

  const stores = await loadAllDomainStores(getData);
  const claimedProjectIds = new Set(projects.map((p) => p && p.id).filter(Boolean));
  let projectsChanged = false;
  let storesBackfilled = false;
  const dirtyStores = new Set();

  const hydrated = projects.map((rawProj) => {
    if (!rawProj || !rawProj.id) return rawProj;
    let proj = { ...rawProj };

    for (const def of BUCKET_DEFS) {
      const records = stores[def.bucket];
      const { record, matchedBy } = findMatchingDomainRecord(records, proj, claimedProjectIds);

      if (record) {
        const applied = applyDomainBucketToProject(proj, record, def.fields, {
          matchedBy,
          protectNonEmpty: true,
          protectArchiveStatus: Boolean(options.protectArchiveStatus || matchedBy === 'title'),
        });
        if (applied.changed) {
          proj = applied.project;
          projectsChanged = true;
        }

        // If matched by title after ID change or project has newer fields, sync record back cleanly
        if (matchedBy === 'title') {
          const updatedRec = {
            ...record,
            id: proj.id,
            projectId: proj.id,
            projectTitle: proj.title || record.projectTitle,
            normalizedTitle: normalizeTitleKey(proj.title) || record.normalizedTitle,
          };
          for (const f of def.fields) {
            if (proj[f] !== undefined && !isBlankOrEmptyJsonValue(proj[f]) && isBlankOrEmptyJsonValue(updatedRec[f])) {
              updatedRec[f] = proj[f];
            }
          }
          const recIdx = records.indexOf(record);
          if (recIdx !== -1 && !isDeepEqualJson(record, updatedRec)) {
            records[recIdx] = updatedRec;
            dirtyStores.add(def.filename);
            storesBackfilled = true;
          }
        } else {
          const projTs = getEffectiveTimestamp(proj);
          const storeTs = getEffectiveTimestamp(record);
          if (projTs > storeTs || hasAnyPopulatedField(proj, def.fields)) {
            const incoming = buildDomainRecordFromProject(proj, def.fields, proj.updatedAt || record.updatedAt);
            const mergedRes = mergeEntityRecord(record, incoming, { preserveId: true });
            const recIdx = records.indexOf(record);
            if (recIdx !== -1 && mergedRes.changed) {
              records[recIdx] = mergedRes.merged;
              dirtyStores.add(def.filename);
              storesBackfilled = true;
            }
          }
        }
      } else {
        // Backfill missing domain store entry from existing project
        const incoming = buildDomainRecordFromProject(proj, def.fields, proj.updatedAt || proj.createdAt);
        if (incoming) {
          records.push(incoming);
          dirtyStores.add(def.filename);
          storesBackfilled = true;
        }
      }
    }

    return proj;
  });

  if (typeof saveData === 'function') {
    for (const def of BUCKET_DEFS) {
      if (dirtyStores.has(def.filename)) {
        await saveData(def.filename, stores[def.bucket]).catch((err) => {
          log.warn(`[ProjectDomainStoreService] Failed saving backfilled ${def.filename}:`, err.message);
        });
      }
    }
    if (projectsChanged && options.persistProjectsIfChanged) {
      await saveData('projects.json', hydrated).catch((err) => {
        log.warn('[ProjectDomainStoreService] Failed persisting hydrated projects.json:', err.message);
      });
    }
  }

  return { projects: hydrated, projectsChanged, storesBackfilled };
}

/**
 * Protects a single project (either newly discovered or being reconciled with an overwritten disk project.json)
 * using all 4 domain stores.
 */
async function protectProjectFromDomainStores(getData, project, existingProjectIds = new Set()) {
  if (!project) return { project, restoredFromDomain: false };
  const stores = await loadAllDomainStores(getData);
  let protectedProj = { ...project };
  let restoredFromDomain = false;

  for (const def of BUCKET_DEFS) {
    const { record, matchedBy } = findMatchingDomainRecord(stores[def.bucket], protectedProj, existingProjectIds);
    if (!record) continue;

    const applied = applyDomainBucketToProject(protectedProj, record, def.fields, {
      matchedBy,
      protectNonEmpty: true,
      protectArchiveStatus: true,
    });
    if (applied.changed) {
      protectedProj = applied.project;
      restoredFromDomain = true;
    }
  }

  return { project: protectedProj, restoredFromDomain };
}

module.exports = {
  DOMAIN_STORE_FILES,
  STATE_FIELDS,
  ALIAS_FIELDS,
  TEMPLATE_FIELDS,
  LINK_FIELDS,
  BUCKET_DEFS,
  normalizeTitleKey,
  buildDomainRecordFromProject,
  findMatchingDomainRecord,
  loadAllDomainStores,
  upsertProjectDomainStores,
  hydrateProjectsWithDomainStores,
  protectProjectFromDomainStores,
};
