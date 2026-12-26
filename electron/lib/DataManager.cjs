const fs = require('fs/promises');
const path = require('path');
const { z } = require('zod');
const log = require('electron-log');
const ProjectScanner = require('./ProjectScanner.cjs');
const {
  getEffectiveTimestamp,
  mergeConfigRecord,
  mergeEntityLists,
  writeFileAtomic,
} = require('./dataMerge.cjs');

// Zod Schemas for validation
const ParticipantSchema = z.object({
  id: z.string(),
  nickname: z.string(),
  telegram: z.string().optional().nullable(),
  tgChannel: z.string().optional().nullable(),
  vkLink: z.string().optional().nullable(),
  roles: z.array(z.string()).optional(),
  filenameAliases: z.array(z.string()).optional(),
}).passthrough();

const RoleAssignmentSchema = z.object({
  id: z.string().optional().default(() => Math.random().toString(36).substring(2, 9)),
  episodeId: z.string().optional().nullable(),
  characterName: z.string().optional().default(''),
  dubberId: z.string().optional().nullable().default(''),
  dubber: z.any().optional().nullable(),
  substituteId: z.string().optional().nullable(),
  substitute: z.any().optional().nullable(),
  status: z.string().optional().default('PENDING'),
  comments: z.string().optional().nullable(),
  lineCount: z.number().optional().nullable(),
  isMain: z.boolean().optional().nullable(),
}).passthrough();

const UploadedFileSchema = z.object({
  id: z.string().optional().default(() => Math.random().toString(36).substring(2, 9)),
  episodeId: z.string().optional().nullable(),
  assignmentId: z.string().optional().nullable(),
  type: z.enum(["DUBBER_FILE", "FIXES", "SOUND_ENGINEER_FILE"]).or(z.string()),
  path: z.string().optional().default(''),
  uploadedById: z.string().optional().nullable().default(''),
  uploadedBy: z.any().optional().nullable(),
  role: z.string().optional().nullable(),
  createdAt: z.string().optional().nullable(),
}).passthrough();

const EpisodeSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  number: z.number(),
  status: z.string().optional().default("UPLOAD"),
  airingDate: z.string().optional().nullable(),
  deadline: z.string().optional().nullable(),
  rawPath: z.string().optional().nullable(),
  subPath: z.string().optional().nullable(),
  isHardsub: z.boolean().optional().nullable(),
  yandexUrl: z.string().optional().nullable(),
  tgPostTemplate: z.string().optional().nullable(),
  vkPostTemplate: z.string().optional().nullable(),
  finalTgPostTemplate: z.string().optional().nullable(),
  linksTemplate: z.string().optional().nullable(),
  startMessageTemplate: z.string().optional().nullable(),
  soundEngineerMessageTemplate: z.string().optional().nullable(),
  fixesMessageTemplate: z.string().optional().nullable(),
  statusMessageTemplate: z.string().optional().nullable(),
  tgPostLink: z.string().optional().nullable(),
  vkPostLink: z.string().optional().nullable(),
  assignments: z.array(RoleAssignmentSchema).optional().default([]),
  uploads: z.array(UploadedFileSchema).optional().default([]),
  statusHistory: z.array(z.any()).optional().nullable(),
  coverSettings: z.string().optional().nullable(),
  createdAt: z.string().optional().nullable(),
  updatedAt: z.string().optional().nullable(),
}).passthrough();

const ProjectSchema = z.object({
  id: z.string(),
  title: z.string(),
  originalTitle: z.string().optional().nullable(),
  status: z.string().optional().default("ACTIVE"),
  lastActiveEpisode: z.number().optional().default(1),
  totalEpisodes: z.number().optional().default(12),
  assignedDubberIds: z.array(z.string()).optional().default([]),
  soundEngineerId: z.string().optional().nullable(),
  releaseType: z.string().optional().nullable(),
  emoji: z.string().optional().nullable(),
  isOngoing: z.boolean().optional().nullable(),
  synopsis: z.string().optional().nullable(),
  posterUrl: z.string().optional().nullable(),
  links: z.string().optional().nullable(),
  globalMapping: z.string().optional().nullable(),
  characterAliases: z.string().optional().nullable(),
  nameStresses: z.string().optional().nullable(),
  characters: z.string().optional().nullable(),
  typeAndSeason: z.string().optional().nullable(),
  coverSettings: z.string().optional().nullable(),
  tgPostTemplate: z.string().optional().nullable(),
  vkPostTemplate: z.string().optional().nullable(),
  finalTgPostTemplate: z.string().optional().nullable(),
  linksTemplate: z.string().optional().nullable(),
  startMessageTemplate: z.string().optional().nullable(),
  soundEngineerMessageTemplate: z.string().optional().nullable(),
  fixesMessageTemplate: z.string().optional().nullable(),
  statusMessageTemplate: z.string().optional().nullable(),
  nextEpisodeDate: z.string().optional().nullable(),
  createdAt: z.string().optional().nullable(),
  updatedAt: z.string().optional().nullable(),
}).passthrough();

const ConfigSchema = z.object({
  baseDir: z.string().optional().nullable(),
  ffmpegPath: z.string().optional().nullable(),
  useNvenc: z.boolean().optional().nullable(),
  gpuIndex: z.string().optional().nullable(),
  openRouterKey: z.string().optional().nullable(),
  yandexToken: z.string().optional().nullable(),
  syncEnabled: z.boolean().optional().nullable(),
}).passthrough();

const TombstoneSchema = z.object({
  id: z.string(),
  projectId: z.string().optional().nullable(),
  number: z.number().optional().nullable(),
  title: z.string().optional().nullable(),
  deletedAt: z.string(),
}).passthrough();

const ProjectDomainRecordSchema = z.object({
  id: z.string(),
  projectId: z.string().optional(),
  projectTitle: z.string().optional().nullable(),
  normalizedTitle: z.string().optional().nullable(),
  createdAt: z.string().optional().nullable(),
  updatedAt: z.string().optional().nullable(),
}).passthrough();

const ALL_MANAGED_FILES = [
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

const Schemas = {
  'participants.json': z.array(ParticipantSchema),
  'project_states.json': z.array(ProjectDomainRecordSchema),
  'project_aliases.json': z.array(ProjectDomainRecordSchema),
  'project_templates.json': z.array(ProjectDomainRecordSchema),
  'project_links.json': z.array(ProjectDomainRecordSchema),
  'projects.json': z.array(ProjectSchema),
  'episodes.json': z.array(EpisodeSchema),
  'deleted_episodes.json': z.array(TombstoneSchema),
  'deleted_projects.json': z.array(TombstoneSchema),
  'config.json': ConfigSchema,
};

function cloneFast(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch (_) {}
  }
  return JSON.parse(JSON.stringify(value));
}

class DataManager {
  constructor(userDataPath, options = {}) {
    this.userDataPath = userDataPath;
    this.backupPath = path.join(userDataPath, 'backups');
    this.saveQueues = new Map();
    this.cache = new Map();
    this.lastSavedJson = new Map();
    this.lastRollingBackupAt = new Map();
    this.rollingBackupThrottleMs =
      typeof options.rollingBackupThrottleMs === 'number' && options.rollingBackupThrottleMs > 0
        ? options.rollingBackupThrottleMs
        : 0;
    this.revision = 0;
    this.baseDir = null;
  }

  getRevision() {
    return this.revision;
  }

  /**
   * Helper to extract valid effective timestamp from entity
   */
  getItemTimestamp(item) {
    return getEffectiveTimestamp(item);
  }

  /**
   * Initialize DataManager (create necessary directories)
   */
  async init() {
    try {
      await fs.mkdir(this.backupPath, { recursive: true });
      log.info('DataManager initialized. Backup path:', this.backupPath);
      
      // Load config to fetch baseDir
      const config = await this.getData('config.json');
      if (config && config.baseDir) {
        this.baseDir = config.baseDir;
        log.info('DataManager: Loaded baseDir config on startup:', this.baseDir);
        await this.syncAndLoadFromBaseDir();
      }
    } catch (e) {
      log.error('Failed to initialize DataManager:', e);
    }
  }

  async syncAndLoadFromBaseDir() {
    if (!this.baseDir) return;
    try {
      await fs.mkdir(this.baseDir, { recursive: true });
      const files = ALL_MANAGED_FILES;
      
      for (const file of files) {
        const localPath = path.join(this.userDataPath, file);
        const folderPath = path.join(this.baseDir, file);
        
        let folderData = null;
        try {
          const folderContent = await fs.readFile(folderPath, 'utf-8');
          folderData = JSON.parse(folderContent);
        } catch (e) {
          // Folder copy doesn't exist yet, or is invalid
        }
        
        let localData = null;
        try {
          const localContent = await fs.readFile(localPath, 'utf-8');
          localData = JSON.parse(localContent);
        } catch (e) {
          // Local copy doesn't exist yet
        }
        
        if (folderData) {
          if (file === 'config.json') {
            const { merged, changed } = mergeConfigRecord(localData, folderData);
            if (!localData || changed) {
              await this.createBackup(file, 'presync');
              await this.saveData(file, merged);
            }
          } else {
            const isEpisode = file === 'episodes.json';
            const isProject = file === 'projects.json';
            const isTombstoneList = file === 'deleted_episodes.json' || file === 'deleted_projects.json';
            let tombList = [];
            if (isEpisode || isProject) {
              const tombFile = isEpisode ? 'deleted_episodes.json' : 'deleted_projects.json';
              tombList = await this.getData(tombFile).catch(() => []);
            }

            const { merged, changed, stats } = mergeEntityLists(
              Array.isArray(localData) ? localData : [],
              Array.isArray(folderData) ? folderData : [],
              tombList,
              { isEpisode, isProject, isTombstoneList }
            );

            if (!localData || changed) {
              if (localData && changed) {
                await this.createBackup(file, 'presync');
              }
              await this.saveData(file, merged);
              log.info(
                `DataManager: Merged ${file} from baseDir (added=${stats.added}, updated=${stats.updatedFromRemote}, keptLocal=${stats.keptLocalNewer})`
              );
            } else {
              // Ensure baseDir receives newer local data if local is ahead
              const folderDiff = mergeEntityLists(
                Array.isArray(folderData) ? folderData : [],
                merged,
                tombList,
                { isEpisode, isProject, isTombstoneList }
              );
              if (folderDiff.changed) {
                const targetFolderPath = path.join(this.baseDir, file);
                await writeFileAtomic(targetFolderPath, JSON.stringify(merged, null, 2));
                log.info(`DataManager: Updated stale baseDir ${file} with newer local data.`);
              }
            }
          }
        } else if (localData) {
          // If no folder data but local data exists, sync it to the folder
          await this.saveData(file, localData);
        }
      }
      log.info('DataManager: Successfully synced local databases with working directory:', this.baseDir);

      // Perform initial project scan and recovery (non-destructive, newest-wins)
      await ProjectScanner.scanAndRecoverAllProjects(
        (file) => this.getData(file),
        (file, data) => this.saveData(file, data),
        this.userDataPath,
        this.baseDir
      );
    } catch (err) {
      log.error('DataManager: Failed during syncAndLoadFromBaseDir:', err);
    }
  }

  /**
   * Read data from JSON file with fast in-memory cache and backup recovery fallback
   */
  async getData(filename) {
    if (this.cache.has(filename)) {
      return cloneFast(this.cache.get(filename));
    }

    const filePath = path.join(this.userDataPath, filename);
    try {
      const dataStr = await fs.readFile(filePath, 'utf-8');
      const parsed = JSON.parse(dataStr);
      this.cache.set(filename, parsed);
      this.lastSavedJson.set(filename, JSON.stringify(parsed, null, 2));
      return cloneFast(parsed);
    } catch (e) {
      // Fallback 1: Try reading from working directory (baseDir) if configured
      if (this.baseDir) {
        try {
          const folderFilePath = path.join(this.baseDir, filename);
          const folderDataStr = await fs.readFile(folderFilePath, 'utf-8');
          const parsed = JSON.parse(folderDataStr);
          this.cache.set(filename, parsed);
          this.lastSavedJson.set(filename, JSON.stringify(parsed, null, 2));
          // Restore local copy
          await fs.writeFile(filePath, folderDataStr, 'utf-8').catch(() => {});
          log.info(`[DataManager] Recovered ${filename} from working directory (${this.baseDir})`);
          return cloneFast(parsed);
        } catch (baseDirErr) {}
      }

      // Fallback 2: Try recovering from most recent backup
      try {
        const backupFiles = await fs.readdir(this.backupPath).catch(() => []);
        const matched = backupFiles
          .filter(f => f.startsWith(filename) && f.endsWith('.bak'))
          .sort()
          .reverse();
        if (matched.length > 0) {
          const newestBackupPath = path.join(this.backupPath, matched[0]);
          const backupDataStr = await fs.readFile(newestBackupPath, 'utf-8');
          const parsed = JSON.parse(backupDataStr);
          this.cache.set(filename, parsed);
          this.lastSavedJson.set(filename, JSON.stringify(parsed, null, 2));
          await fs.writeFile(filePath, backupDataStr, 'utf-8').catch(() => {});
          log.warn(`[DataManager] Recovered ${filename} from backup: ${matched[0]}`);
          return cloneFast(parsed);
        }
      } catch (backupErr) {}

      log.warn(`[DataManager] File ${filename} not found. Returning default.`);
      const defaultVal = filename.endsWith('s.json') ? [] : (filename === 'config.json' ? {} : null);
      this.cache.set(filename, defaultVal);
      return defaultVal;
    }
  }

  /**
   * Save data to JSON file using immediate cache update and serialized Atomic Write pattern
   */
  async saveData(filename, data) {
    // Immediately update in-memory cache so subsequent reads are instantaneous and fresh
    const clonedData = cloneFast(data);
    this.cache.set(filename, clonedData);
    this.revision += 1;

    if (!this.saveQueues.has(filename)) {
      this.saveQueues.set(filename, Promise.resolve());
    }

    const queue = this.saveQueues.get(filename);
    const newQueue = queue
      .then(() => this._performSave(filename, clonedData))
      .catch((err) => {
        log.error(`[DataManager] Error in save queue for ${filename}:`, err);
        return this._performSave(filename, clonedData);
      });
    this.saveQueues.set(filename, newQueue);
    return newQueue;
  }

  /**
   * Wait for all pending serialized save operations across all files to settle.
   */
  async flushAllSaveQueues() {
    const pending = Array.from(this.saveQueues.values());
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  }

  /**
   * Clear in-memory JSON cache (e.g. after restoring from a snapshot).
   */
  clearCache() {
    this.cache.clear();
    this.lastSavedJson.clear();
    this.revision += 1;
  }

  async _performSave(filename, data) {
    const filePath = path.join(this.userDataPath, filename);

    try {
      // 1. Validate data against Zod schema
      if (Schemas[filename]) {
        Schemas[filename].parse(data);
      }

      const json = JSON.stringify(data, null, 2);

      // Fast path: skip backup and redundant disk writes when serialized content is identical
      if (this.lastSavedJson.get(filename) === json) {
        const exists = await fs.access(filePath).then(() => true, () => false);
        if (exists) {
          return;
        }
      }

      // 2. Guard against sudden catastrophic shrink on core lists
      if ((filename === 'projects.json' || filename === 'episodes.json') && Array.isArray(data)) {
        try {
          const prevStr = await fs.readFile(filePath, 'utf-8');
          const prevArr = JSON.parse(prevStr);
          if (Array.isArray(prevArr) && prevArr.length >= 3 && data.length < prevArr.length * 0.5) {
            await this.createBackup(filename, 'preshrink');
            log.warn(
              `[DataManager] Large shrink detected for ${filename} (${prevArr.length} -> ${data.length}). Saved extra preshrink backup.`
            );
          }
        } catch (_) {}
      }

      // 3. Create rolling + daily backup before overwriting (throttled for rapid saves)
      await this.createBackup(filename, null, { throttle: true });

      // 4. Atomic Write to userDataPath
      await writeFileAtomic(filePath, json);
      this.lastSavedJson.set(filename, json);
      
      log.info(`DataManager: Successfully saved ${filename} atomically.`);

      // If config.json is saved, update internal baseDir reference dynamically
      if (filename === 'config.json') {
        this.baseDir = data ? data.baseDir : null;
        log.info('DataManager: Dynamically updated baseDir to:', this.baseDir);
      }
      
      // If baseDir is configured, duplicate/sync the file atomically (prevents torn writes with Yandex.Disk)
      if (this.baseDir) {
        try {
          const targetFolderPath = path.join(this.baseDir, filename);
          await writeFileAtomic(targetFolderPath, json);
          log.info(`DataManager: Atomically synced ${filename} to working directory: ${targetFolderPath}`);
        } catch (syncErr) {
          log.error(`DataManager: Failed to sync ${filename} to working directory:`, syncErr);
        }
      }
    } catch (e) {
      log.error(`DataManager: Failed to save ${filename}:`, e);
      throw e;
    }
  }

  /**
   * Create a timestamped backup (+ daily snapshot) of the file.
   * Optional tag: 'presync' | 'preshrink' | null.
   */
  async createBackup(filename, tag = null, options = {}) {
    const filePath = path.join(this.userDataPath, filename);
    try {
      await fs.access(filePath);
      await fs.mkdir(this.backupPath, { recursive: true });

      const now = new Date();
      const nowMs = now.getTime();
      const iso = now.toISOString();
      const timestamp = iso.replace(/[:.]/g, '-');
      const dateStr = iso.slice(0, 10);

      if (tag) {
        const taggedBackup = path.join(this.backupPath, `${filename}.${timestamp}.${tag}.bak`);
        await fs.copyFile(filePath, taggedBackup);
        await this.rotateTaggedBackups(filename, tag, 15);
        return;
      }

      if (options && options.throttle) {
        const lastAt = this.lastRollingBackupAt.get(filename) || 0;
        if (nowMs - lastAt < this.rollingBackupThrottleMs) {
          return;
        }
      }

      const backupFile = path.join(this.backupPath, `${filename}.${timestamp}.bak`);
      await fs.copyFile(filePath, backupFile);
      this.lastRollingBackupAt.set(filename, nowMs);

      // Keep one daily snapshot per day for long-term recovery (up to 30 days)
      const dailyFile = path.join(this.backupPath, `${filename}.${dateStr}.daily.bak`);
      try {
        await fs.access(dailyFile);
      } catch (_) {
        await fs.copyFile(filePath, dailyFile);
      }

      await this.rotateBackups(filename);
    } catch (e) {
      // File doesn't exist yet, skip backup
    }
  }

  async rotateTaggedBackups(filename, tag, keepCount = 15) {
    try {
      const files = await fs.readdir(this.backupPath);
      const suffix = `.${tag}.bak`;
      const matched = files
        .filter((f) => f.startsWith(`${filename}.`) && f.endsWith(suffix))
        .sort()
        .reverse();
      if (matched.length > keepCount) {
        for (const file of matched.slice(keepCount)) {
          await fs.unlink(path.join(this.backupPath, file)).catch(() => {});
        }
      }
    } catch (e) {
      log.error(`DataManager: Failed to rotate ${tag} backups for ${filename}:`, e);
    }
  }

  /**
   * Keep last 30 rolling backups and last 30 daily snapshots for a specific file
   */
  async rotateBackups(filename) {
    try {
      const files = await fs.readdir(this.backupPath);
      const rolling = files
        .filter(
          (f) =>
            f.startsWith(`${filename}.`) &&
            f.endsWith('.bak') &&
            !f.endsWith('.daily.bak') &&
            !f.endsWith('.presync.bak') &&
            !f.endsWith('.preshrink.bak')
        )
        .sort()
        .reverse();

      if (rolling.length > 30) {
        for (const file of rolling.slice(30)) {
          await fs.unlink(path.join(this.backupPath, file)).catch(() => {});
        }
      }

      const daily = files
        .filter((f) => f.startsWith(`${filename}.`) && f.endsWith('.daily.bak'))
        .sort()
        .reverse();

      if (daily.length > 30) {
        for (const file of daily.slice(30)) {
          await fs.unlink(path.join(this.backupPath, file)).catch(() => {});
        }
      }
    } catch (e) {
      log.error(`DataManager: Failed to rotate backups for ${filename}:`, e);
    }
  }
}

DataManager.ALL_MANAGED_FILES = ALL_MANAGED_FILES;
module.exports = DataManager;
