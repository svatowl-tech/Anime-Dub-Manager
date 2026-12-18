import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dataMerge = require('../electron/lib/dataMerge.cjs');
const ProjectScanner = require('../electron/lib/ProjectScanner.cjs');
const DataManager = require('../electron/lib/DataManager.cjs');
const { createSyncOperations } = require('../electron/handlers/SyncController.cjs');

let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'adm-recovery-test-'));
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('dataMerge newest-wins rules', () => {
  it('picks strictly newer updatedAt record regardless of direction', () => {
    const older = {
      id: 'ep1',
      projectId: 'p1',
      number: 1,
      status: 'RECORDING',
      yandexUrl: 'https://disk.yandex.ru/old',
      assignments: [{ id: 'a1', characterName: 'Hero', dubberId: 'd1', status: 'PENDING' }],
      updatedAt: '2026-08-01T10:00:00.000Z',
    };
    const newer = {
      id: 'ep1',
      projectId: 'p1',
      number: 1,
      status: 'RELEASED',
      yandexUrl: 'https://disk.yandex.ru/new',
      assignments: [],
      updatedAt: '2026-12-01T10:00:00.000Z',
    };

    const resA = dataMerge.mergeEntityRecord(older, newer);
    expect(resA.source).toBe('remote');
    expect(resA.merged.status).toBe('RELEASED');
    expect(resA.merged.yandexUrl).toBe('https://disk.yandex.ru/new');
    // Non-empty array preserved when winner has empty array
    expect(resA.merged.assignments).toHaveLength(1);

    const resB = dataMerge.mergeEntityRecord(newer, older);
    expect(resB.source).toBe('local');
    expect(resB.merged.status).toBe('RELEASED');
    expect(resB.merged.yandexUrl).toBe('https://disk.yandex.ru/new');
  });

  it('uses statusHistory timestamp when updatedAt is missing or stale', () => {
    const staleLocal = {
      id: 'ep2',
      projectId: 'p1',
      number: 2,
      status: 'UPLOAD',
      statusHistory: [{ status: 'UPLOAD', timestamp: '2026-08-01T00:00:00.000Z' }],
      updatedAt: '2026-08-01T00:00:00.000Z',
    };
    const newerByHistory = {
      id: 'ep2',
      projectId: 'p1',
      number: 2,
      status: 'RELEASED',
      statusHistory: [
        { status: 'UPLOAD', timestamp: '2026-08-01T00:00:00.000Z' },
        { status: 'RELEASED', timestamp: '2026-12-10T12:00:00.000Z' },
      ],
      updatedAt: '2026-08-01T00:00:00.000Z',
    };

    const res = dataMerge.mergeEntityRecord(staleLocal, newerByHistory);
    expect(res.source).toBe('remote');
    expect(res.merged.status).toBe('RELEASED');
    expect(res.merged.statusHistory).toHaveLength(2);
    expect(res.merged.updatedAt).toBe('2026-12-10T12:00:00.000Z');
  });

  it('keeps local scalar fields on exact timestamp tie while preserving richer fields', () => {
    const ts = '2026-11-15T12:00:00.000Z';
    const local = { id: 'ep1', status: 'RELEASED', rawPath: '', updatedAt: ts };
    const remote = { id: 'ep1', status: 'UPLOAD', rawPath: '/video/ep1.mkv', updatedAt: ts };

    const res = dataMerge.mergeEntityRecord(local, remote);
    expect(res.source).toBe('tie');
    expect(res.merged.status).toBe('RELEASED');
    expect(res.merged.rawPath).toBe('/video/ep1.mkv');
  });

  it('protects device-specific config keys during mergeConfigRecord', () => {
    const localCfg = {
      baseDir: 'D:\\LocalProjects',
      ffmpegPath: 'C:\\ffmpeg\\ffmpeg.exe',
      useNvenc: true,
      gpuIndex: '1',
      yandexToken: 'local-token',
      updatedAt: '2026-09-01T00:00:00.000Z',
    };
    const remoteCfg = {
      baseDir: 'E:\\OtherMachineProjects',
      ffmpegPath: '/usr/bin/ffmpeg',
      useNvenc: false,
      gpuIndex: '0',
      yandexToken: 'old-token',
      hfToken: 'hf_shared_token',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const { merged } = dataMerge.mergeConfigRecord(localCfg, remoteCfg);
    expect(merged.baseDir).toBe('D:\\LocalProjects');
    expect(merged.ffmpegPath).toBe('C:\\ffmpeg\\ffmpeg.exe');
    expect(merged.useNvenc).toBe(true);
    expect(merged.gpuIndex).toBe('1');
    expect(merged.yandexToken).toBe('local-token');
    expect(merged.hfToken).toBe('hf_shared_token');
  });

  it('respects tombstones for older items but lets strictly newer edits win', () => {
    const tombstones = [{ id: 'ep_del', projectId: 'p1', number: 3, deletedAt: '2026-10-01T00:00:00.000Z' }];
    const oldEp = { id: 'ep_del', projectId: 'p1', number: 3, status: 'UPLOAD', updatedAt: '2026-09-01T00:00:00.000Z' };
    const recreatedEp = { id: 'ep_del', projectId: 'p1', number: 3, status: 'MIXING', updatedAt: '2026-11-01T00:00:00.000Z' };

    const resOld = dataMerge.mergeEntityLists([], [oldEp], tombstones, { isEpisode: true });
    expect(resOld.merged).toHaveLength(0);
    expect(resOld.stats.skippedTombstoned).toBe(1);

    const resNew = dataMerge.mergeEntityLists([], [recreatedEp], tombstones, { isEpisode: true });
    expect(resNew.merged).toHaveLength(1);
    expect(resNew.merged[0].status).toBe('MIXING');
  });
});

describe('ProjectScanner non-destructive recovery', () => {
  it('recovers newer episode.json status/fields into stale DB and never overwrites newer episode.json on disk', async () => {
    const baseDir = path.join(tmpRoot, 'projects');
    const userDataDir = path.join(tmpRoot, 'userData');
    const projDir = path.join(baseDir, 'TestAnime');
    const ep1Dir = path.join(projDir, 'Episode_1');
    const ep2Dir = path.join(projDir, 'Episode_2');
    await fs.mkdir(ep1Dir, { recursive: true });
    await fs.mkdir(ep2Dir, { recursive: true });
    await fs.mkdir(userDataDir, { recursive: true });

    const newerEp1Json = {
      id: 'ep_1',
      projectId: 'proj_1',
      number: 1,
      status: 'RELEASED',
      yandexUrl: 'https://disk.yandex.ru/ep1-final',
      tgPostLink: 'https://t.me/channel/101',
      vkPostLink: 'https://vk.com/wall-1_101',
      assignments: [{ id: 'a1', characterName: 'Lead', dubberId: 'd1', status: 'RECORDED' }],
      uploads: [],
      statusHistory: [
        { status: 'UPLOAD', timestamp: '2026-08-01T00:00:00.000Z' },
        { status: 'RELEASED', timestamp: '2026-12-05T18:00:00.000Z' },
      ],
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-12-05T18:00:00.000Z',
    };
    const missingEp2Json = {
      id: 'ep_2',
      projectId: 'proj_1',
      number: 2,
      status: 'MIXING',
      airingDate: '2026-12-08T12:00:00.000Z',
      tgPostLink: 'https://t.me/channel/102',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-08T15:00:00.000Z',
    };

    await fs.writeFile(path.join(ep1Dir, 'episode.json'), JSON.stringify(newerEp1Json, null, 2));
    await fs.writeFile(path.join(ep2Dir, 'episode.json'), JSON.stringify(missingEp2Json, null, 2));

    const db: Record<string, any> = {
      'config.json': { baseDir },
      'projects.json': [{ id: 'proj_1', title: 'TestAnime', status: 'ACTIVE', totalEpisodes: 12 }],
      'episodes.json': [
        {
          id: 'ep_1',
          projectId: 'proj_1',
          number: 1,
          status: 'UPLOAD',
          assignments: [],
          uploads: [],
          statusHistory: [{ status: 'UPLOAD', timestamp: '2026-08-01T00:00:00.000Z' }],
          createdAt: '2026-08-01T00:00:00.000Z',
          updatedAt: '2026-08-01T00:00:00.000Z',
        },
      ],
      'deleted_projects.json': [],
      'deleted_episodes.json': [],
    };

    const getData = async (f: string) => JSON.parse(JSON.stringify(db[f] ?? []));
    const saveData = async (f: string, d: any) => {
      db[f] = JSON.parse(JSON.stringify(d));
    };

    const summary = await ProjectScanner.scanAndRecoverAllProjects(getData, saveData, userDataDir, baseDir);

    expect(summary.episodesUpdated).toBe(1);
    expect(summary.episodesRestored).toBe(1);
    expect(summary.statusChanges).toContainEqual({
      projectTitle: 'TestAnime',
      episodeNumber: 1,
      from: 'UPLOAD',
      to: 'RELEASED',
    });

    const ep1After = db['episodes.json'].find((e: any) => e.number === 1);
    expect(ep1After.status).toBe('RELEASED');
    expect(ep1After.yandexUrl).toBe('https://disk.yandex.ru/ep1-final');
    expect(ep1After.tgPostLink).toBe('https://t.me/channel/101');
    expect(ep1After.assignments).toHaveLength(1);

    const ep2After = db['episodes.json'].find((e: any) => e.number === 2);
    expect(ep2After.status).toBe('MIXING');
    expect(ep2After.airingDate).toBe('2026-12-08T12:00:00.000Z');
    expect(ep2After.tgPostLink).toBe('https://t.me/channel/102');
    // Original updatedAt preserved
    expect(ep2After.updatedAt).toBe('2026-12-08T15:00:00.000Z');

    // Disk episode.json remains intact with RELEASED status
    const ep1DiskAfter = JSON.parse(await fs.readFile(path.join(ep1Dir, 'episode.json'), 'utf-8'));
    expect(ep1DiskAfter.status).toBe('RELEASED');
  });

  it('discovers unindexed projects from project.json preserving full metadata and supports custom read-only targetDir', async () => {
    const baseDir = path.join(tmpRoot, 'primary');
    const customDir = path.join(tmpRoot, 'backup_drive');
    const userDataDir = path.join(tmpRoot, 'userData');
    const projDir = path.join(customDir, 'MyLostAnime');
    const ep1Dir = path.join(projDir, 'Episode_1');
    await fs.mkdir(baseDir, { recursive: true });
    await fs.mkdir(ep1Dir, { recursive: true });
    await fs.mkdir(userDataDir, { recursive: true });

    await fs.writeFile(
      path.join(projDir, 'project.json'),
      JSON.stringify({
        id: 'proj_lost',
        title: 'My Lost Anime',
        status: 'COMPLETED',
        releaseType: 'RECAST',
        totalEpisodes: 24,
        updatedAt: '2026-12-10T00:00:00.000Z',
      })
    );
    await fs.writeFile(
      path.join(ep1Dir, 'episode.json'),
      JSON.stringify({
        id: 'ep_lost_1',
        projectId: 'proj_lost',
        number: 1,
        status: 'RELEASED',
        updatedAt: '2026-12-11T00:00:00.000Z',
      })
    );

    const db: Record<string, any> = {
      'config.json': { baseDir },
      'projects.json': [],
      'episodes.json': [],
      'deleted_projects.json': [],
      'deleted_episodes.json': [],
    };

    const summary = await ProjectScanner.scanAndRecoverAllProjects(
      async (f: string) => JSON.parse(JSON.stringify(db[f] ?? [])),
      async (f: string, d: any) => {
        db[f] = JSON.parse(JSON.stringify(d));
      },
      userDataDir,
      baseDir,
      { targetDir: customDir }
    );

    expect(summary.projectsDiscovered).toBe(1);
    expect(summary.episodesRestored).toBe(1);
    expect(db['projects.json'][0].id).toBe('proj_lost');
    expect(db['projects.json'][0].status).toBe('COMPLETED');
    expect(db['projects.json'][0].releaseType).toBe('RECAST');
    expect(db['episodes.json'][0].status).toBe('RELEASED');
    // Custom folder was not written into
    expect(summary.episodeJsonWritten).toBe(0);
  });

  it('merges duplicate episode.json and episode_1.json by newest timestamp instead of filename order', async () => {
    const baseDir = path.join(tmpRoot, 'projects');
    const ep1Dir = path.join(baseDir, 'Show', 'Episode_1');
    await fs.mkdir(ep1Dir, { recursive: true });

    await fs.writeFile(
      path.join(ep1Dir, 'episode.json'),
      JSON.stringify({
        id: 'e1',
        projectId: 'p1',
        number: 1,
        status: 'RELEASED',
        updatedAt: '2026-12-15T00:00:00.000Z',
      })
    );
    await fs.writeFile(
      path.join(ep1Dir, 'episode_1.json'),
      JSON.stringify({
        id: 'e1',
        projectId: 'p1',
        number: 1,
        status: 'UPLOAD',
        updatedAt: '2026-08-01T00:00:00.000Z',
      })
    );

    const { updatedEpisodes } = await ProjectScanner.scanAndRecoverProject(
      baseDir,
      { id: 'p1', title: 'Show', totalEpisodes: 12 },
      [],
      [],
      { skipDiskWrite: true }
    );

    expect(updatedEpisodes).toHaveLength(1);
    expect(updatedEpisodes[0].status).toBe('RELEASED');
  });
});

describe('DataManager backups and newest-wins baseDir sync', () => {
  it('keeps >5 rolling backups plus daily snapshot and preserves newer local data over stale baseDir', async () => {
    const userDataDir = path.join(tmpRoot, 'userData');
    const baseDir = path.join(tmpRoot, 'baseDir');
    await fs.mkdir(userDataDir, { recursive: true });
    await fs.mkdir(baseDir, { recursive: true });

    // Local has newer RELEASED status, baseDir has stale UPLOAD status
    await fs.writeFile(
      path.join(userDataDir, 'config.json'),
      JSON.stringify({ baseDir, useNvenc: true })
    );
    await fs.writeFile(
      path.join(baseDir, 'config.json'),
      JSON.stringify({ baseDir: 'Z:\\WrongPath', useNvenc: false })
    );
    await fs.writeFile(
      path.join(userDataDir, 'episodes.json'),
      JSON.stringify([
        { id: 'ep1', projectId: 'p1', number: 1, status: 'RELEASED', updatedAt: '2026-12-15T00:00:00.000Z' },
      ])
    );
    await fs.writeFile(
      path.join(baseDir, 'episodes.json'),
      JSON.stringify([
        { id: 'ep1', projectId: 'p1', number: 1, status: 'UPLOAD', updatedAt: '2026-08-01T00:00:00.000Z' },
      ])
    );

    const dm = new DataManager(userDataDir);
    await dm.init();

    const eps = await dm.getData('episodes.json');
    expect(eps[0].status).toBe('RELEASED');

    const cfg = await dm.getData('config.json');
    expect(cfg.baseDir).toBe(baseDir);
    expect(cfg.useNvenc).toBe(true);

    // baseDir episodes.json should be brought forward to RELEASED atomically
    const baseEps = JSON.parse(await fs.readFile(path.join(baseDir, 'episodes.json'), 'utf-8'));
    expect(baseEps[0].status).toBe('RELEASED');

    // Trigger 8 saves to prove >5 rolling backups + daily backup are retained
    for (let i = 0; i < 8; i++) {
      await dm.saveData('episodes.json', [
        { id: 'ep1', projectId: 'p1', number: 1, status: 'RELEASED', updatedAt: new Date(Date.now() + i * 1000).toISOString() },
      ]);
      await new Promise((r) => setTimeout(r, 5));
    }
    const backupFiles = await fs.readdir(path.join(userDataDir, 'backups'));
    const rolling = backupFiles.filter((f) => f.startsWith('episodes.json.') && f.endsWith('.bak') && !f.endsWith('.daily.bak') && !f.endsWith('.presync.bak') && !f.endsWith('.preshrink.bak'));
    const daily = backupFiles.filter((f) => f.startsWith('episodes.json.') && f.endsWith('.daily.bak'));
    expect(rolling.length).toBeGreaterThan(5);
    expect(daily.length).toBe(1);
  });
});

describe('SyncController safe cloud-pull and cloud-push', () => {
  it('never overwrites newer local episode.json with older remote file even when sizes differ, and never wipes DB on corrupted remote JSON', async () => {
    const dataPath = path.join(tmpRoot, 'data');
    const baseDir = path.join(tmpRoot, 'projects');
    const ep1Dir = path.join(baseDir, 'Show', 'Episode_1');
    await fs.mkdir(dataPath, { recursive: true });
    await fs.mkdir(ep1Dir, { recursive: true });

    const localEpJson = {
      id: 'ep1',
      projectId: 'p1',
      number: 1,
      status: 'RELEASED',
      tgPostLink: 'https://t.me/my_super_long_channel_link/999',
      updatedAt: '2026-12-15T12:00:00.000Z',
    };
    const remoteEpJsonStale = {
      id: 'ep1',
      projectId: 'p1',
      number: 1,
      status: 'UPLOAD',
      updatedAt: '2026-08-01T12:00:00.000Z',
    };

    const db: Record<string, any> = {
      'config.json': { baseDir, yandexToken: 'tok', syncEnabled: true },
      'projects.json': [{ id: 'p1', title: 'Show', status: 'ACTIVE', updatedAt: '2026-12-15T12:00:00.000Z' }],
      'episodes.json': [localEpJson],
      'participants.json': [],
      'deleted_projects.json': [],
      'deleted_episodes.json': [],
    };
    for (const [f, d] of Object.entries(db)) {
      await fs.writeFile(path.join(dataPath, f), JSON.stringify(d, null, 2));
    }
    await fs.writeFile(path.join(ep1Dir, 'episode.json'), JSON.stringify(localEpJson, null, 2));

    const remoteFiles: Record<string, { content: string; modified: string }> = {
      'disk:/AnimeDubManagerData/episodes.json': {
        content: '{ BROKEN JSON !!!',
        modified: '2026-12-16T00:00:00.000Z',
      },
      'disk:/AnimeDubManagerProjects/Show/Episode_1/episode.json': {
        content: JSON.stringify(remoteEpJsonStale, null, 2),
        modified: '2026-08-01T12:00:00.000Z',
      },
    };

    const mockYandex = {
      async ensureFolder() {},
      async uploadFile() {
        throw new Error('should not upload during pull');
      },
      async getFileMeta(_t: string, p: string) {
        if (p === 'disk:/AnimeDubManagerProjects') {
          return { _embedded: { items: [{ name: 'Show', type: 'dir', path: 'disk:/AnimeDubManagerProjects/Show' }] } };
        }
        if (p === 'disk:/AnimeDubManagerProjects/Show') {
          return { _embedded: { items: [{ name: 'Episode_1', type: 'dir', path: 'disk:/AnimeDubManagerProjects/Show/Episode_1' }] } };
        }
        if (p === 'disk:/AnimeDubManagerProjects/Show/Episode_1') {
          const rf = remoteFiles['disk:/AnimeDubManagerProjects/Show/Episode_1/episode.json'];
          return {
            _embedded: {
              items: [
                {
                  name: 'episode.json',
                  type: 'file',
                  path: 'disk:/AnimeDubManagerProjects/Show/Episode_1/episode.json',
                  size: Buffer.byteLength(rf.content),
                  modified: rf.modified,
                },
              ],
            },
          };
        }
        if (remoteFiles[p]) {
          return { path: p, size: Buffer.byteLength(remoteFiles[p].content), modified: remoteFiles[p].modified };
        }
        return null;
      },
      async downloadFile(_t: string, remotePath: string, localDest: string) {
        const rf = remoteFiles[remotePath];
        if (!rf) throw new Error(`Missing mock file: ${remotePath}`);
        await fs.writeFile(localDest, rf.content, 'utf-8');
        return true;
      },
    };

    const ops = createSyncOperations({
      getData: async (f: string) => JSON.parse(JSON.stringify(db[f] ?? [])),
      saveData: async (f: string, d: any) => {
        db[f] = JSON.parse(JSON.stringify(d));
        await fs.writeFile(path.join(dataPath, f), JSON.stringify(d, null, 2));
      },
      dataPath,
      getYandexService: async () => mockYandex,
    });

    const pullRes = await ops.doCloudPull({ lightweight: false });

    // Local DB episodes.json must NOT be wiped on broken remote JSON
    expect(db['episodes.json'][0].status).toBe('RELEASED');
    const epFileResult = pullRes.find((r: any) => r.file === 'episodes.json');
    expect(epFileResult?.status).toContain('error:');

    // Local episode.json on disk must NOT be overwritten by older smaller remote JSON
    const diskEp = JSON.parse(await fs.readFile(path.join(ep1Dir, 'episode.json'), 'utf-8'));
    expect(diskEp.status).toBe('RELEASED');
    expect(diskEp.tgPostLink).toBe('https://t.me/my_super_long_channel_link/999');
  });

  it('merges newer cloud data before push so a stale PC cannot poison Yandex.Disk', async () => {
    const dataPath = path.join(tmpRoot, 'data');
    await fs.mkdir(dataPath, { recursive: true });

    const staleLocalEp = {
      id: 'ep1',
      projectId: 'p1',
      number: 1,
      status: 'UPLOAD',
      updatedAt: '2026-08-01T00:00:00.000Z',
    };
    const newerCloudEp = {
      id: 'ep1',
      projectId: 'p1',
      number: 1,
      status: 'RELEASED',
      updatedAt: '2026-12-16T00:00:00.000Z',
    };

    const db: Record<string, any> = {
      'config.json': { yandexToken: 'tok', syncEnabled: true },
      'projects.json': [],
      'episodes.json': [staleLocalEp],
      'participants.json': [],
      'deleted_projects.json': [],
      'deleted_episodes.json': [],
    };
    for (const [f, d] of Object.entries(db)) {
      await fs.writeFile(path.join(dataPath, f), JSON.stringify(d, null, 2));
    }

    const uploadedPaths: string[] = [];
    const mockYandex = {
      async ensureFolder() {},
      async getFileMeta(_t: string, p: string) {
        if (p === 'disk:/AnimeDubManagerData/episodes.json') {
          return { path: p, size: 120, modified: '2026-12-16T00:00:00.000Z' };
        }
        return null;
      },
      async downloadFile(_t: string, p: string, dest: string) {
        if (p === 'disk:/AnimeDubManagerData/episodes.json') {
          await fs.writeFile(dest, JSON.stringify([newerCloudEp], null, 2));
          return true;
        }
        throw new Error(`Unexpected download: ${p}`);
      },
      async uploadFile(_t: string, _local: string, remote: string) {
        uploadedPaths.push(remote);
        return true;
      },
    };

    const ops = createSyncOperations({
      getData: async (f: string) => JSON.parse(JSON.stringify(db[f] ?? [])),
      saveData: async (f: string, d: any) => {
        db[f] = JSON.parse(JSON.stringify(d));
        await fs.writeFile(path.join(dataPath, f), JSON.stringify(d, null, 2));
      },
      dataPath,
      getYandexService: async () => mockYandex,
    });

    const pushRes = await ops.doCloudPush();
    // Stale local episodes.json must NOT have been uploaded over newer cloud copy
    expect(uploadedPaths).not.toContain('disk:/AnimeDubManagerData/episodes.json');
    // And local DB must have been upgraded to the newer cloud status!
    expect(db['episodes.json'][0].status).toBe('RELEASED');
    const epStatus = pushRes.find((r: any) => r.file === 'episodes.json');
    expect(epStatus?.status).toBe('pulled_newer_from_cloud');
  });
});
