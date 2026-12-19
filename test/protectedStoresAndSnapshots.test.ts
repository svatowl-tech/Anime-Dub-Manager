import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ProjectDomainStoreService = require('../electron/services/ProjectDomainStoreService.cjs');
const ProjectScanner = require('../electron/lib/ProjectScanner.cjs');
const ShutdownSnapshotService = require('../electron/services/ShutdownSnapshotService.cjs');

let tmpRoot: string;
let userDataPath: string;
let baseDir: string;

function makeMemoryStore(initial: Record<string, any> = {}) {
  const store: Record<string, any> = { ...initial };
  return {
    store,
    getData: async (name: string) =>
      store[name] !== undefined ? JSON.parse(JSON.stringify(store[name])) : null,
    saveData: async (name: string, data: any) => {
      store[name] = JSON.parse(JSON.stringify(data));
    },
  };
}

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'adm-protected-stores-'));
  userDataPath = path.join(tmpRoot, 'userData');
  baseDir = path.join(tmpRoot, 'library');
  await fs.mkdir(userDataPath, { recursive: true });
  await fs.mkdir(baseDir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('ProjectDomainStoreService & ProjectScanner protection', () => {
  it('preserves archived status, aliases, stresses, templates, and links when disk project.json has stale defaults', async () => {
    const projectDir = path.join(baseDir, 'Solo_Leveling');
    await fs.mkdir(path.join(projectDir, 'Episode_1'), { recursive: true });

    // Stale overwritten disk project.json (as happens when metadata is re-created or reverted)
    await fs.writeFile(
      path.join(projectDir, 'project.json'),
      JSON.stringify({
        id: 'proj-new-uuid-after-recreate',
        title: 'Solo Leveling',
        status: 'ACTIVE',
        characterAliases: '{}',
        nameStresses: '{}',
        globalMapping: '[]',
        links: '{}',
        updatedAt: '2026-12-19T12:00:00.000Z',
      }),
      'utf8'
    );

    const mem = makeMemoryStore({
      'projects.json': [],
      'episodes.json': [],
      'deleted_projects.json': [],
      'deleted_episodes.json': [],
      'config.json': { baseDir },
    });

    // Existing protected domain stores saved previously before library rescan
    await ProjectDomainStoreService.upsertProjectDomainStores(mem.getData, mem.saveData, {
      id: 'proj-old-uuid',
      title: 'Solo Leveling',
      status: 'COMPLETED',
      isArchived: true,
      archivedAt: '2026-12-15T10:00:00.000Z',
      characterAliases: JSON.stringify({ 'Jinwoo': 'Сон Джин-Ву' }),
      nameStresses: JSON.stringify({ 'Джин-Ву': 'Джин-ВУ́' }),
      globalMapping: JSON.stringify([{ characterName: 'Сон Джин-Ву', dubberId: 'd-1', isMain: true }]),
      startMessageTemplate: 'CUSTOM START {title} {yandexSection}',
      soundEngineerMessageTemplate: 'CUSTOM SE {yandexUrl}',
      links: JSON.stringify({ anime365: 'https://anime365.test/1' }),
      posterUrl: 'https://cdn.test/poster.jpg',
      updatedAt: '2026-12-18T18:00:00.000Z',
    });

    const scanRes = await ProjectScanner.scanAndRecoverAllProjects(
      mem.getData,
      mem.saveData,
      baseDir
    );

    expect(scanRes.projectsDiscovered).toBe(1);
    const recoveredProjects = await mem.getData('projects.json');
    expect(recoveredProjects).toHaveLength(1);
    const recovered = recoveredProjects[0];

    expect(recovered.status).toBe('COMPLETED');
    expect(recovered.isArchived).toBe(true);
    expect(recovered.archivedAt).toBe('2026-12-15T10:00:00.000Z');
    expect(JSON.parse(recovered.characterAliases)).toEqual({ 'Jinwoo': 'Сон Джин-Ву' });
    expect(JSON.parse(recovered.nameStresses)).toEqual({ 'Джин-Ву': 'Джин-ВУ́' });
    expect(JSON.parse(recovered.globalMapping)).toHaveLength(1);
    expect(recovered.startMessageTemplate).toBe('CUSTOM START {title} {yandexSection}');
    expect(recovered.soundEngineerMessageTemplate).toBe('CUSTOM SE {yandexUrl}');
    expect(JSON.parse(recovered.links)).toEqual({ anime365: 'https://anime365.test/1' });
    expect(recovered.posterUrl).toBe('https://cdn.test/poster.jpg');
  });

  it('skips _ADM_Snapshots directory during recursive folder scan', async () => {
    const snapshotsProjectMirror = path.join(baseDir, '_ADM_Snapshots', '2026-12-19_shutdown');
    await fs.mkdir(snapshotsProjectMirror, { recursive: true });
    await fs.writeFile(
      path.join(snapshotsProjectMirror, 'project.json'),
      JSON.stringify({ id: 'ghost-snap-proj', title: 'Should Not Be Scanned' }),
      'utf8'
    );

    const mem = makeMemoryStore({
      'projects.json': [],
      'episodes.json': [],
    });

    await ProjectScanner.scanAndRecoverAllProjects(mem.getData, mem.saveData, baseDir);
    const projects = await mem.getData('projects.json');
    expect(projects).toEqual([]);
  });
});

describe('ShutdownSnapshotService dual-location backups & 1-click restore', () => {
  it('writes snapshots to both userData and baseDir/_ADM_Snapshots, rotates to 15 shutdown copies, detects anomalies, and restores all stores', async () => {
    const initialFiles: Record<string, any> = {
      'config.json': { baseDir, yandexToken: 'ya-token-123' },
      'participants.json': [{ id: 'p-1', nickname: 'Actor1', telegram: '@actor1' }],
      'projects.json': [
        {
          id: 'proj-1',
          title: 'Bleach',
          status: 'COMPLETED',
          isArchived: true,
          characterAliases: '{"Ichigo":"Ичиго"}',
          updatedAt: '2026-12-19T10:00:00.000Z',
        },
        {
          id: 'proj-2',
          title: 'Dandadan',
          status: 'ACTIVE',
          updatedAt: '2026-12-19T10:00:00.000Z',
        },
      ],
      'episodes.json': [
        { id: 'ep-1', projectId: 'proj-1', number: 1, status: 'RELEASED' },
        { id: 'ep-2', projectId: 'proj-2', number: 1, status: 'RECORDING' },
      ],
      'project_states.json': [
        { id: 'proj-1', projectId: 'proj-1', status: 'COMPLETED', isArchived: true },
        { id: 'proj-2', projectId: 'proj-2', status: 'ACTIVE', isArchived: false },
      ],
      'project_aliases.json': [
        { id: 'proj-1', projectId: 'proj-1', characterAliases: '{"Ichigo":"Ичиго"}' },
      ],
      'project_templates.json': [
        { id: 'proj-1', projectId: 'proj-1', startMessageTemplate: 'START {yandexSection}' },
      ],
      'project_links.json': [
        { id: 'proj-1', projectId: 'proj-1', links: '{"tg":"https://t.me/test"}' },
      ],
      'deleted_projects.json': [],
      'deleted_episodes.json': [],
    };

    for (const [fname, content] of Object.entries(initialFiles)) {
      await fs.writeFile(path.join(userDataPath, fname), JSON.stringify(content, null, 2), 'utf8');
    }

    const mem = makeMemoryStore(initialFiles);

    const created = await ShutdownSnapshotService.createSnapshot({
      getData: mem.getData,
      userDataPath,
      baseDir,
      trigger: 'shutdown',
      keepShutdownCount: 15,
    });

    expect(created.locations).toHaveLength(2);
    expect(created.counts.projects).toBe(2);
    expect(created.counts.archivedProjects).toBe(1);
    expect(created.counts.aliasesCount).toBe(1);
    expect(created.counts.templatesCount).toBe(1);

    const listBeforeDamage = await ShutdownSnapshotService.listSnapshots({ userDataPath, baseDir });
    expect(listBeforeDamage).toHaveLength(1);
    expect(listBeforeDamage[0].hasLocal).toBe(true);
    expect(listBeforeDamage[0].hasBaseDir).toBe(true);

    // Simulate data loss / accidental reset after restart
    mem.store['projects.json'] = [];
    mem.store['episodes.json'] = [];
    mem.store['project_states.json'] = [];
    mem.store['project_aliases.json'] = [];
    mem.store['project_templates.json'] = [];

    const anomaly = await ShutdownSnapshotService.checkStartupAnomalies({
      getData: mem.getData,
      userDataPath,
      baseDir,
    });
    expect(anomaly.hasAnomaly).toBe(true);
    expect(anomaly.reasons.length).toBeGreaterThanOrEqual(4);
    expect(anomaly.latestSnapshot?.snapshotId).toBe(created.snapshotId);

    // 1-click restore from snapshot
    const restoreRes = await ShutdownSnapshotService.restoreSnapshot({
      snapshotId: created.snapshotId,
      getData: mem.getData,
      saveData: mem.saveData,
      userDataPath,
      baseDir,
    });
    expect(restoreRes.success).toBe(true);
    expect(restoreRes.counts.projects).toBe(2);
    expect(restoreRes.counts.archivedProjects).toBe(1);

    // Verify both userData and baseDir received restored JSONs + alert dismissed
    const restoredProjects = JSON.parse(await fs.readFile(path.join(userDataPath, 'projects.json'), 'utf8'));
    const mirroredAliases = JSON.parse(await fs.readFile(path.join(baseDir, 'project_aliases.json'), 'utf8'));
    expect(restoredProjects).toHaveLength(2);
    expect(mirroredAliases).toHaveLength(1);

    const anomalyAfterRestore = await ShutdownSnapshotService.checkStartupAnomalies({
      getData: mem.getData,
      userDataPath,
      baseDir,
    });
    expect(anomalyAfterRestore.hasAnomaly).toBe(false);
  });

  it('retains at most 15 shutdown snapshots during rotation', async () => {
    await fs.writeFile(path.join(userDataPath, 'projects.json'), '[{"id":"p1","title":"Test"}]', 'utf8');
    const mem = makeMemoryStore({
      'projects.json': [{ id: 'p1', title: 'Test' }],
      'config.json': { baseDir },
    });

    for (let i = 0; i < 18; i++) {
      await ShutdownSnapshotService.createSnapshot({
        getData: mem.getData,
        userDataPath,
        baseDir,
        trigger: 'shutdown',
        keepShutdownCount: 15,
      });
      await new Promise((r) => setTimeout(r, 8));
    }

    const snapshots = await ShutdownSnapshotService.listSnapshots({ userDataPath, baseDir });
    const shutdownSnaps = snapshots.filter((s: any) => s.trigger === 'shutdown');
    expect(shutdownSnaps.length).toBeLessThanOrEqual(15);
  });
});
