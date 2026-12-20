import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';
import {
  createAudioBufferLruCache,
  computeWaveformPeaksFromChannelData,
} from '../src/components/timing/audioBufferCache';

const require = createRequire(import.meta.url);
const DataManager = require('../electron/lib/DataManager.cjs');
const {
  upsertProjectDomainStores,
} = require('../electron/services/ProjectDomainStoreService.cjs');

const tempDirs: string[] = [];

async function makeTempDir(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

describe('performanceOptimizations', () => {
  it('upsertProjectDomainStores only writes buckets whose fields actually changed', async () => {
    const store = new Map<string, any[]>();
    const savedFiles: string[] = [];

    const getData = async (filename: string) => {
      return structuredClone(store.get(filename) || []);
    };
    const saveData = async (filename: string, data: any[]) => {
      savedFiles.push(filename);
      store.set(filename, structuredClone(data));
    };

    const baseProject = {
      id: 'proj_perf_1',
      title: 'Test Show',
      status: 'ACTIVE',
      lastActiveEpisode: 1,
      totalEpisodes: 12,
      characterAliases: '{"Hero":"Герой"}',
      tgPostTemplate: 'Template v1',
      links: '{"shikimori":"https://example.com"}',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    await upsertProjectDomainStores(getData, saveData, baseProject, { forceOverwrite: true });
    expect(savedFiles.sort()).toEqual([
      'project_aliases.json',
      'project_links.json',
      'project_states.json',
      'project_templates.json',
    ]);

    savedFiles.length = 0;

    // Only lastActiveEpisode changes -> ONLY project_states.json should be rewritten
    const updatedProject = {
      ...baseProject,
      lastActiveEpisode: 5,
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    await upsertProjectDomainStores(getData, saveData, updatedProject, { forceOverwrite: true });
    expect(savedFiles).toEqual(['project_states.json']);

    // Unchanged domain buckets keep their original updatedAt
    expect(store.get('project_aliases.json')?.[0]?.updatedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(store.get('project_templates.json')?.[0]?.updatedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(store.get('project_links.json')?.[0]?.updatedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(store.get('project_states.json')?.[0]?.updatedAt).toBe('2026-01-02T00:00:00.000Z');

    savedFiles.length = 0;
    // Saving identical project again writes zero domain files
    await upsertProjectDomainStores(
      getData,
      saveData,
      { ...updatedProject, updatedAt: '2026-01-03T00:00:00.000Z' },
      { forceOverwrite: true }
    );
    expect(savedFiles).toEqual([]);
  });

  it('DataManager skips unchanged writes and throttles rolling backups while keeping tagged backups immediate', async () => {
    const dir = await makeTempDir('adm-dm-perf-');
    const dm = new DataManager(dir);
    dm.rollingBackupThrottleMs = 60_000;

    const initial = [{ id: 'p1', title: 'Alpha', status: 'ACTIVE' }];
    await dm.saveData('projects.json', initial);
    const filePath = path.join(dir, 'projects.json');
    const stat1 = await fs.stat(filePath);

    // Wait briefly so any rewrite would change mtimeMs
    await new Promise((r) => setTimeout(r, 25));

    // Identical save should be skipped cleanly
    await dm.saveData('projects.json', [{ id: 'p1', title: 'Alpha', status: 'ACTIVE' }]);
    const stat2 = await fs.stat(filePath);
    expect(stat2.mtimeMs).toBe(stat1.mtimeMs);

    // First changed save creates 1 rolling backup (+ 1 daily)
    await dm.saveData('projects.json', [{ id: 'p1', title: 'Alpha 2', status: 'ACTIVE' }]);
    // Second rapid changed save within throttle window skips extra rolling backup
    await dm.saveData('projects.json', [{ id: 'p1', title: 'Alpha 3', status: 'ACTIVE' }]);

    const backupsAfterRapid = await fs.readdir(dm.backupPath);
    const rollingBackups = backupsAfterRapid.filter(
      (f: string) =>
        f.startsWith('projects.json.') &&
        f.endsWith('.bak') &&
        !f.endsWith('.daily.bak') &&
        !f.endsWith('.presync.bak') &&
        !f.endsWith('.preshrink.bak')
    );
    expect(rollingBackups.length).toBe(1);

    // Tagged backup is NEVER throttled
    await dm.createBackup('projects.json', 'presync');
    const backupsAfterTag = await fs.readdir(dm.backupPath);
    const presyncBackups = backupsAfterTag.filter((f: string) => f.endsWith('.presync.bak'));
    expect(presyncBackups.length).toBe(1);

    // Returned clones do not mutate internal cache
    const cached = await dm.getData('projects.json');
    cached[0].title = 'Mutated';
    const fresh = await dm.getData('projects.json');
    expect(fresh[0].title).toBe('Alpha 3');
  });

  it('audioBufferCache enforces LRU eviction by count and byte budget', () => {
    const cache = createAudioBufferLruCache<{ id: string; byteEstimate: number }>({
      maxEntries: 2,
      maxBytes: 100,
    });

    cache.set('/a.wav', 1000, { id: 'a', byteEstimate: 40 });
    cache.set('/b.wav', 1000, { id: 'b', byteEstimate: 40 });
    expect(cache.size()).toBe(2);

    // Touch /a.wav so /b.wav becomes LRU
    expect(cache.get('/a.wav', 1000)?.buffer.id).toBe('a');

    // Adding /c.wav exceeds both count (3 > 2) and byte budget (120 > 100) -> evicts /b.wav
    cache.set('/c.wav', 1000, { id: 'c', byteEstimate: 40 });
    expect(cache.size()).toBe(2);
    expect(cache.get('/b.wav', 1000)).toBeNull();
    expect(cache.get('/a.wav', 1000)?.buffer.id).toBe('a');
    expect(cache.get('/c.wav', 1000)?.buffer.id).toBe('c');

    // Different fileSize invalidates hit
    expect(cache.get('/a.wav', 2048)).toBeNull();
  });

  it('computeWaveformPeaksFromChannelData preserves bucket min/max peaks accurately', () => {
    const data = new Float32Array([0.1, -0.8, 0.4, 0.2, 0.9, -0.1, -0.3, 0.0]);
    // sampleRate=8, bucketsPerSec=2 -> samplesPerBucket=4 -> 2 buckets
    const peaks = computeWaveformPeaksFromChannelData(data, 8, 2);
    expect(peaks.length).toBe(4);
    expect(peaks[0]).toBeCloseTo(-0.8, 5);
    expect(peaks[1]).toBeCloseTo(0.4, 5);
    expect(peaks[2]).toBeCloseTo(-0.3, 5);
    expect(peaks[3]).toBeCloseTo(0.9, 5);
  });
});
