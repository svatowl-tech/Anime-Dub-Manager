import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { describe, it, expect, afterEach } from 'vitest';
import ProjectScanner from '../electron/lib/ProjectScanner.cjs';
import { extractEpisodeNumber as extractFrontendEpisodeNumber } from '../src/lib/episodeNumberExtractor';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('ProjectScanner & Episode Extraction Hardening', () => {
  it('ignores technical units, dimensions, and database IDs in episode number extraction', () => {
    expect(ProjectScanner.extractEpisodeNumber('audio_465kbps.wav', 'Test Anime')).toBeNull();
    expect(ProjectScanner.extractEpisodeNumber('delay_465ms.wav', 'Test Anime')).toBeNull();
    expect(ProjectScanner.extractEpisodeNumber('cover_640x465.png', 'Test Anime')).toBeNull();
    expect(ProjectScanner.extractEpisodeNumber('Test_Anime_id465.txt', 'Test Anime')).toBeNull();
    expect(ProjectScanner.extractEpisodeNumber('anime365_export.json', 'Test Anime')).toBeNull();

    // Weak out-of-range numbers exceeding project totalEpisodes are rejected
    expect(
      ProjectScanner.extractEpisodeNumber('Test_Anime_465.mkv', 'Test Anime', { totalEpisodes: 12 })
    ).toBeNull();

    // Valid episodes still extract cleanly on both backend and frontend
    expect(ProjectScanner.extractEpisodeNumber('Episode_5', 'Test Anime', { totalEpisodes: 12 })).toBe(5);
    expect(ProjectScanner.extractEpisodeNumber('[SubsPlease] Test Anime - 05 (1080p).mkv', 'Test Anime', { totalEpisodes: 12 })).toBe(5);
    expect(extractFrontendEpisodeNumber('[SubsPlease] Test Anime - 05 (1080p) [id465].mkv', 'Test Anime')).toBe(5);
    expect(extractFrontendEpisodeNumber('S01E08_465kbps.mkv', 'Test Anime')).toBe(8);
  });

  it('does not create phantom episodes from non-media files or empty folders in projectDir', async () => {
    const baseDir = await makeTempDir('adm-scan-');
    const project = {
      id: 'proj_test',
      title: 'Phantom Test',
      totalEpisodes: 12,
    };
    const projectDir = path.join(baseDir, 'Phantom Test');
    await fs.mkdir(projectDir, { recursive: true });

    // Stray non-media files and folders containing "465"
    await fs.writeFile(path.join(projectDir, 'poster_465.png'), 'fake-png');
    await fs.writeFile(path.join(projectDir, 'notes_465.txt'), 'notes');
    await fs.writeFile(path.join(projectDir, 'project_465.json'), '{}');
    await fs.mkdir(path.join(projectDir, 'backup_465'), { recursive: true });
    await fs.mkdir(path.join(projectDir, 'sound_engineer'), { recursive: true });

    // One legitimate episode folder with media
    const ep1Dir = path.join(projectDir, 'Episode_1');
    await fs.mkdir(ep1Dir, { recursive: true });
    await fs.writeFile(path.join(ep1Dir, 'raw_video.mp4'), 'video');

    const { hasChanges, updatedEpisodes } = await ProjectScanner.scanAndRecoverProject(
      baseDir,
      project,
      [],
      []
    );

    expect(hasChanges).toBe(true);
    expect(updatedEpisodes).toHaveLength(1);
    expect(updatedEpisodes[0].number).toBe(1);
  });

  it('does not resurrect deleted/tombstoned episodes even if disk artifacts remain, and removes disk metadata on delete', async () => {
    const baseDir = await makeTempDir('adm-tombstone-');
    const project = {
      id: 'proj_ghost',
      title: 'Ghost Project',
      totalEpisodes: 12,
    };
    const episode465 = {
      id: 'ep_465',
      projectId: 'proj_ghost',
      number: 465,
      status: 'UPLOAD',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    // Persist episode.json on disk first
    await ProjectScanner.saveEpisodeJsonOnDisk(baseDir, project, episode465);
    const epJsonPath = path.join(baseDir, 'Ghost Project', 'Episode_465', 'episode.json');
    const statBefore = await fs.stat(epJsonPath);
    expect(statBefore.isFile()).toBe(true);

    // Even before disk cleanup, a tombstone prevents resurrection during scan
    const scanWithTombstone = await ProjectScanner.scanAndRecoverProject(
      baseDir,
      project,
      [],
      [{ id: 'ep_465', projectId: 'proj_ghost', number: 465, deletedAt: '2026-01-02T00:00:00.000Z' }]
    );
    expect(scanWithTombstone.hasChanges).toBe(false);
    expect(scanWithTombstone.updatedEpisodes).toHaveLength(0);

    // removeEpisodeOnDisk deletes episode.json and cleans empty folder
    await ProjectScanner.removeEpisodeOnDisk(baseDir, project, episode465);
    await expect(fs.stat(epJsonPath)).rejects.toThrow();
  });

  it('never creates phantom episodes (12..100) from auxiliary folders, HLS .ts segments, nested sub-assets, or underscore-numbered filenames', async () => {
    const baseDir = await makeTempDir('adm-no-phantom-');
    const userDataDir = await makeTempDir('adm-no-phantom-ud-');
    const project = {
      id: 'proj_kaiju8',
      title: 'Kaijuu 8-gou 2nd Season',
      totalEpisodes: 11,
      status: 'ACTIVE',
    };
    const projectDir = path.join(baseDir, 'Kaijuu 8-gou 2nd Season');
    await fs.mkdir(path.join(projectDir, 'Episode_1'), { recursive: true });
    await fs.mkdir(path.join(projectDir, 'Episode_1', 'renders'), { recursive: true });
    await fs.mkdir(path.join(projectDir, 'Episode_1', 'qa'), { recursive: true });
    await fs.mkdir(path.join(projectDir, 'Episode_1', 'sub_assets'), { recursive: true });
    await fs.mkdir(path.join(projectDir, 'timing'), { recursive: true });
    await fs.mkdir(path.join(projectDir, 'hls'), { recursive: true });
    await fs.mkdir(path.join(projectDir, 'export'), { recursive: true });
    await fs.mkdir(path.join(projectDir, 'clips'), { recursive: true });
    await fs.mkdir(path.join(projectDir, 'dubs'), { recursive: true });

    // One real episode video
    await fs.writeFile(path.join(projectDir, 'Episode_1', 'raw_video.mp4'), 'video');
    // One legitimate release filename inside project root (ep 2 <= 11)
    await fs.writeFile(path.join(projectDir, '[SubsPlease] Kaijuu 8-gou 2nd Season - 02 (1080p).mkv'), 'video2');

    // Noise/phantom triggers mimicking the real bug (numbers 12..100)
    await fs.writeFile(path.join(projectDir, 'Episode_1', 'renders', 'fix_54.mp4'), 'render');
    await fs.writeFile(path.join(projectDir, 'Episode_1', 'qa', 'check_83.mp4'), 'qa');
    await fs.writeFile(path.join(projectDir, 'Episode_1', 'sub_assets', 'note_65.ass'), 'ass');
    await fs.writeFile(path.join(projectDir, 'Episode_1', 'dub_part_97.mp4'), 'dub');
    await fs.writeFile(path.join(projectDir, 'timing', 'draft_42.ass'), 'ass');
    await fs.writeFile(path.join(projectDir, 'export', 'preview_70.mp4'), 'mp4');
    await fs.writeFile(path.join(projectDir, 'clips', 'cut_90.mp4'), 'mp4');
    await fs.writeFile(path.join(projectDir, 'dubs', 'take_100.mp4'), 'mp4');
    for (const segNum of [15, 23, 35, 44, 58, 66, 75, 92, 100]) {
      await fs.writeFile(path.join(projectDir, 'hls', `seg_${String(segNum).padStart(3, '0')}.ts`), 'ts');
    }
    await fs.writeFile(path.join(projectDir, 'raw_part_97.mp4'), 'mp4');
    await fs.writeFile(path.join(projectDir, 'sub_v2_100.ass'), 'ass');
    await fs.writeFile(path.join(projectDir, '054.ts'), 'ts');

    const db: Record<string, any> = {
      'config.json': { baseDir },
      'projects.json': [project],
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
      baseDir
    );

    expect(summary.errors).toHaveLength(0);
    const recoveredNums = db['episodes.json'].map((e: any) => e.number).sort((a: number, b: number) => a - b);
    expect(recoveredNums).toEqual([1, 2]);
    // Ensure zero phantom folders like Episode_65 or Episode_100 were created
    await expect(fs.stat(path.join(projectDir, 'Episode_65'))).rejects.toThrow();
    await expect(fs.stat(path.join(projectDir, 'Episode_100'))).rejects.toThrow();
  });

  it('safely prunes previously created synthetic phantom episodes beyond totalEpisodes without touching real or OVA episodes', async () => {
    const baseDir = await makeTempDir('adm-prune-phantom-');
    const userDataDir = await makeTempDir('adm-prune-ud-');
    const project = {
      id: 'proj_cp2',
      title: 'Cyberpunk 2',
      totalEpisodes: 10,
      status: 'ACTIVE',
    };
    const projectDir = path.join(baseDir, 'Cyberpunk 2');
    const ep1Dir = path.join(projectDir, 'Episode_1');
    const phantomDir = path.join(projectDir, 'Episode_65');
    const realOvaDir = path.join(projectDir, 'Episode_11');
    const realDisk12Dir = path.join(projectDir, 'Episode_12');
    await fs.mkdir(ep1Dir, { recursive: true });
    await fs.mkdir(phantomDir, { recursive: true });
    await fs.mkdir(realOvaDir, { recursive: true });
    await fs.mkdir(realDisk12Dir, { recursive: true });
    await fs.writeFile(path.join(ep1Dir, 'raw_video.mp4'), 'v1');
    await fs.writeFile(path.join(realDisk12Dir, 'raw_video.mp4'), 'v12');

    const phantomEp = {
      id: 'ep_proj_cp2_65_1700000000000_42',
      projectId: 'proj_cp2',
      number: 65,
      status: 'ROLES',
      deadline: null,
      rawPath: path.join(projectDir, 'Episode_1', 'renders', 'clip_65.mp4'),
      subPath: null,
      assignments: [],
      uploads: [],
      statusHistory: [{ status: 'UPLOAD', timestamp: '2026-01-01T00:00:00.000Z' }],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    await fs.writeFile(path.join(phantomDir, 'episode.json'), JSON.stringify(phantomEp, null, 2));

    const userOvaEp = {
      id: '1700000000999', // non-synthetic user ID
      projectId: 'proj_cp2',
      number: 11,
      title: 'Special OVA',
      status: 'RECORDING',
      assignments: [],
      uploads: [],
      statusHistory: [{ status: 'RECORDING', timestamp: '2026-01-01T00:00:00.000Z' }],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    await fs.writeFile(path.join(realOvaDir, 'episode.json'), JSON.stringify(userOvaEp, null, 2));

    const syntheticButRealMediaEp = {
      id: 'ep_proj_cp2_12_1700000000000_7',
      projectId: 'proj_cp2',
      number: 12,
      status: 'ROLES',
      deadline: null,
      rawPath: path.join(realDisk12Dir, 'raw_video.mp4'),
      subPath: null,
      assignments: [],
      uploads: [],
      statusHistory: [{ status: 'ROLES', timestamp: '2026-01-01T00:00:00.000Z' }],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const db: Record<string, any> = {
      'config.json': { baseDir },
      'projects.json': [project],
      'episodes.json': [phantomEp, userOvaEp, syntheticButRealMediaEp],
      'deleted_projects.json': [],
      'deleted_episodes.json': [],
    };

    const summary = await ProjectScanner.scanAndRecoverAllProjects(
      async (f: string) => JSON.parse(JSON.stringify(db[f] ?? [])),
      async (f: string, d: any) => {
        db[f] = JSON.parse(JSON.stringify(d));
      },
      userDataDir,
      baseDir
    );

    expect(summary.phantomEpisodesCleaned).toBeGreaterThanOrEqual(1);
    const remainingNums = db['episodes.json'].map((e: any) => e.number).sort((a: number, b: number) => a - b);
    expect(remainingNums).toEqual([1, 11, 12]);
    await expect(fs.stat(path.join(phantomDir, 'episode.json'))).rejects.toThrow();
  });

  it('respects totalEpisodes ceiling and avoids bare underscore misparsing in frontend extractor', () => {
    expect(
      extractFrontendEpisodeNumber('raw_clip_97.mp4', 'Kaijuu 8-gou 2nd Season', 1, { totalEpisodes: 11 })
    ).toBe(1);
    expect(
      extractFrontendEpisodeNumber('[SubsPlease] Kaijuu 8-gou 2nd Season - 05 (1080p).mkv', 'Kaijuu 8-gou 2nd Season', 1, { totalEpisodes: 11 })
    ).toBe(5);
    expect(
      extractFrontendEpisodeNumber('Kaijuu_8_gou_part_100.ass', 'Kaijuu 8-gou 2nd Season', 2, { totalEpisodes: 11 })
    ).toBe(2);
  });

  it('does not delete non-episode folders like backup_12 in removeEpisodeOnDisk', async () => {
    const baseDir = await makeTempDir('adm-rm-safe-');
    const project = { id: 'proj_rm', title: 'Safe Remove', totalEpisodes: 12 };
    const backupDir = path.join(baseDir, 'Safe Remove', 'backup_12');
    const epDir = path.join(baseDir, 'Safe Remove', 'Episode_12');
    await fs.mkdir(backupDir, { recursive: true });
    await fs.mkdir(epDir, { recursive: true });
    await fs.writeFile(path.join(backupDir, 'episode.json'), '{}');
    await fs.writeFile(path.join(epDir, 'episode.json'), '{}');

    await ProjectScanner.removeEpisodeOnDisk(baseDir, project, { number: 12 });
    await expect(fs.stat(path.join(epDir, 'episode.json'))).rejects.toThrow();
    const backupStillExists = await fs.stat(path.join(backupDir, 'episode.json'));
    expect(backupStillExists.isFile()).toBe(true);
  });
});
