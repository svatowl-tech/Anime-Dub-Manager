import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ProjectScanner = require('../electron/lib/ProjectScanner.cjs');
const AniCliService = require('../electron/services/AniCliService.cjs');
const YoutubeController = require('../electron/handlers/YoutubeController.cjs');

let tmpRoot: string;

function makeMemoryStore(initial: Record<string, any> = {}) {
  const store: Record<string, any> = { ...initial };
  return {
    store,
    getData: async (name: string) => (store[name] !== undefined ? JSON.parse(JSON.stringify(store[name])) : null),
    saveData: async (name: string, data: any) => {
      store[name] = JSON.parse(JSON.stringify(data));
    },
  };
}

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'adm-deep-recovery-'));
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('Recursive ProjectScanner recovery', () => {
  it('recursively finds deeply nested project.json, episode.json, ep_02.json, and non-numeric OVA episode.json', async () => {
    const projectDir = path.join(tmpRoot, '2025', 'Summer', 'MyAnime', 'Season 2');
    const ep1Dir = path.join(projectDir, 'Episode_01');
    const ep2Dir = path.join(projectDir, 'nested', 'batch');
    const ovaDir = path.join(projectDir, 'OVA');

    await fs.mkdir(ep1Dir, { recursive: true });
    await fs.mkdir(ep2Dir, { recursive: true });
    await fs.mkdir(ovaDir, { recursive: true });

    await fs.writeFile(
      path.join(projectDir, 'project.json'),
      JSON.stringify({
        id: 'proj-myanime-s2',
        title: 'MyAnime Season 2',
        status: 'PLANNED',
        updatedAt: '2026-08-01T10:00:00.000Z',
      }),
      'utf8'
    );

    await fs.writeFile(
      path.join(ep1Dir, 'episode.json'),
      JSON.stringify({
        id: 'ep-1',
        projectId: 'proj-myanime-s2',
        number: 1,
        status: 'RELEASED',
        updatedAt: '2026-12-10T10:00:00.000Z',
      }),
      'utf8'
    );

    await fs.writeFile(
      path.join(ep2Dir, 'ep_02.json'),
      JSON.stringify({
        id: 'ep-2',
        projectId: 'proj-myanime-s2',
        number: 2,
        status: 'RELEASED',
        updatedAt: '2026-12-11T10:00:00.000Z',
      }),
      'utf8'
    );

    await fs.writeFile(
      path.join(ovaDir, 'episode.json'),
      JSON.stringify({
        id: 'ep-ova',
        projectId: 'proj-myanime-s2',
        number: 99,
        title: 'OVA Special',
        status: 'RECORDING',
        updatedAt: '2026-12-12T10:00:00.000Z',
      }),
      'utf8'
    );

    const mem = makeMemoryStore({
      'projects.json': [],
      'episodes.json': [],
      'deleted_entities.json': {},
    });

    const res = await ProjectScanner.scanAndRecoverAllProjects(
      mem.getData,
      mem.saveData,
      tmpRoot,
      tmpRoot,
      { targetDir: tmpRoot }
    );

    expect(res.directoriesScanned).toBeGreaterThanOrEqual(6);
    expect(res.projectJsonsFound).toBe(1);
    expect(res.episodeJsonsFound).toBe(3);
    expect(res.nestedEpisodesMatched).toBeGreaterThanOrEqual(1);
    expect(res.episodesRestored).toBe(3);
    expect(res.unmatchedFiles).toHaveLength(0);
    expect(res.parseErrors).toHaveLength(0);
    expect(res.projectVsEpisodeMismatch.length).toBe(1);
    expect(res.projectVsEpisodeMismatch[0].projectTitle).toBe('MyAnime Season 2');
    expect(res.projectVsEpisodeMismatch[0].episodeCount).toBe(3);

    const savedEps = mem.store['episodes.json'];
    expect(savedEps).toHaveLength(3);
    expect(savedEps.map((e: any) => e.number).sort((a: number, b: number) => a - b)).toEqual([1, 2, 99]);
  });

  it('recovers episode.json with stale/mismatched projectId into the right parent project when project.json was overwritten', async () => {
    const projectDir = path.join(tmpRoot, 'Frieren');
    const ep1Dir = path.join(projectDir, 'Episode_1');
    await fs.mkdir(ep1Dir, { recursive: true });

    // Overwritten stale project.json with a new ID
    await fs.writeFile(
      path.join(projectDir, 'project.json'),
      JSON.stringify({
        id: 'proj-new-id',
        title: 'Frieren',
        status: 'PLANNED',
        updatedAt: '2026-06-01T00:00:00.000Z',
      }),
      'utf8'
    );

    // Episode JSON still holds an old stale projectId
    await fs.writeFile(
      path.join(ep1Dir, 'episode.json'),
      JSON.stringify({
        id: 'ep-frieren-1',
        projectId: 'proj-old-stale-id',
        number: 1,
        status: 'RELEASED',
        updatedAt: '2026-12-15T12:00:00.000Z',
      }),
      'utf8'
    );

    const mem = makeMemoryStore({
      'projects.json': [
        {
          id: 'proj-new-id',
          title: 'Frieren',
          folderPath: projectDir,
          status: 'PLANNED',
          updatedAt: '2026-06-01T00:00:00.000Z',
        },
      ],
      'episodes.json': [
        {
          id: 'ep-frieren-1',
          projectId: 'proj-new-id',
          number: 1,
          status: 'RECORDING',
          updatedAt: '2026-07-01T00:00:00.000Z',
        },
      ],
      'deleted_entities.json': {},
    });

    const res = await ProjectScanner.scanAndRecoverAllProjects(
      mem.getData,
      mem.saveData,
      tmpRoot,
      tmpRoot,
      { targetDir: tmpRoot }
    );

    expect(res.episodeJsonsFound).toBe(1);
    expect(res.unmatchedFiles).toHaveLength(0);
    const updatedEp = mem.store['episodes.json'].find((e: any) => e.number === 1);
    expect(updatedEp).toBeDefined();
    expect(updatedEp.projectId).toBe('proj-new-id');
    expect(updatedEp.status).toBe('RELEASED');
  });

  it('does not turn Episode_1 into a fake project when scanning a single project folder directly', async () => {
    const singleProjectDir = path.join(tmpRoot, 'SoloLeveling');
    const ep1Dir = path.join(singleProjectDir, 'Episode_1');
    await fs.mkdir(ep1Dir, { recursive: true });

    await fs.writeFile(
      path.join(singleProjectDir, 'project.json'),
      JSON.stringify({
        id: 'proj-solo',
        title: 'Solo Leveling',
        status: 'IN_PROGRESS',
        updatedAt: '2026-11-01T00:00:00.000Z',
      }),
      'utf8'
    );
    await fs.writeFile(
      path.join(ep1Dir, 'episode.json'),
      JSON.stringify({
        id: 'ep-solo-1',
        projectId: 'proj-solo',
        number: 1,
        status: 'RELEASED',
        updatedAt: '2026-12-01T00:00:00.000Z',
      }),
      'utf8'
    );

    const mem = makeMemoryStore({
      'projects.json': [],
      'episodes.json': [],
      'deleted_entities.json': {},
    });

    const res = await ProjectScanner.scanAndRecoverAllProjects(
      mem.getData,
      mem.saveData,
      tmpRoot,
      tmpRoot,
      { targetDir: singleProjectDir }
    );

    expect(mem.store['projects.json']).toHaveLength(1);
    expect(mem.store['projects.json'][0].title).toBe('Solo Leveling');
    expect(mem.store['episodes.json']).toHaveLength(1);
    expect(mem.store['episodes.json'][0].status).toBe('RELEASED');
    expect(res.episodesRestored).toBe(1);
  });

  it('merges duplicate episode.json and episode_01.json strictly newest-wins and never downgrades disk JSON', async () => {
    const projectDir = path.join(tmpRoot, 'Dandadan');
    const ep1Dir = path.join(projectDir, 'Episode_01');
    const nestedCopyDir = path.join(projectDir, 'metadata');
    await fs.mkdir(ep1Dir, { recursive: true });
    await fs.mkdir(nestedCopyDir, { recursive: true });

    await fs.writeFile(
      path.join(projectDir, 'project.json'),
      JSON.stringify({ id: 'proj-ddd', title: 'Dandadan', status: 'IN_PROGRESS', updatedAt: '2026-10-01T00:00:00.000Z' }),
      'utf8'
    );
    // Older duplicate
    await fs.writeFile(
      path.join(ep1Dir, 'episode.json'),
      JSON.stringify({ id: 'ep-ddd-1', projectId: 'proj-ddd', number: 1, status: 'UPLOAD', updatedAt: '2026-08-01T00:00:00.000Z' }),
      'utf8'
    );
    // Newer duplicate inside nested metadata/ directory
    const newerJsonPath = path.join(nestedCopyDir, 'episode_01.json');
    await fs.writeFile(
      newerJsonPath,
      JSON.stringify({ id: 'ep-ddd-1', projectId: 'proj-ddd', number: 1, status: 'RELEASED', updatedAt: '2026-12-16T00:00:00.000Z' }),
      'utf8'
    );

    const mem = makeMemoryStore({
      'projects.json': [],
      'episodes.json': [],
      'deleted_entities.json': {},
    });

    await ProjectScanner.scanAndRecoverAllProjects(
      mem.getData,
      mem.saveData,
      tmpRoot,
      tmpRoot,
      { targetDir: tmpRoot }
    );

    expect(mem.store['episodes.json']).toHaveLength(1);
    expect(mem.store['episodes.json'][0].status).toBe('RELEASED');

    // Attempt to save a strictly older record via saveEpisodeJsonOnDisk -> must NOT overwrite newer disk file
    await ProjectScanner.saveEpisodeJsonOnDisk(
      tmpRoot,
      { id: 'proj-ddd', title: 'Dandadan', folderPath: projectDir },
      {
        id: 'ep-ddd-1',
        projectId: 'proj-ddd',
        number: 1,
        status: 'RECORDING',
        episodeJsonPath: newerJsonPath,
        updatedAt: '2026-07-01T00:00:00.000Z',
      }
    );

    const afterDisk = JSON.parse(await fs.readFile(newerJsonPath, 'utf8'));
    expect(afterDisk.status).toBe('RELEASED');
  });

  it('reports corrupt episode.json in parseErrors without crashing scan', async () => {
    const projectDir = path.join(tmpRoot, 'BrokenShow');
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(path.join(projectDir, 'project.json'), JSON.stringify({ id: 'p-br', title: 'Broken Show' }), 'utf8');
    await fs.writeFile(path.join(projectDir, 'episode_01.json'), '{ invalid json', 'utf8');

    const mem = makeMemoryStore({
      'projects.json': [],
      'episodes.json': [],
      'deleted_entities.json': {},
    });

    const res = await ProjectScanner.scanAndRecoverAllProjects(
      mem.getData,
      mem.saveData,
      tmpRoot,
      tmpRoot,
      { targetDir: tmpRoot }
    );

    expect(res.parseErrors.length).toBe(1);
    expect(res.parseErrors[0].filePath).toContain('episode_01.json');
  });
});

describe('AniCliService pure helpers', () => {
  it('decodes --hex XOR 0x38 sourceUrl and rewrites /clock to /clock.json', () => {
    const plain = '/clock?id=abc123';
    let hex = '--';
    for (let i = 0; i < plain.length; i++) {
      hex += (plain.charCodeAt(i) ^ 0x38).toString(16).padStart(2, '0');
    }
    expect(AniCliService.decodeAllAnimeSourceUrl(hex)).toBe('/clock.json?id=abc123');
    expect(AniCliService.decodeAllAnimeSourceUrl('https://allanime.day/clock?id=42')).toBe('https://allanime.day/clock.json?id=42');
    expect(AniCliService.decodeAllAnimeSourceUrl('https://example.com/clock.json?id=42')).toBe('https://example.com/clock.json?id=42');
  });

  it('decrypts versioned AES-256-GCM tobeparsed payload round-trip', () => {
    const seed = 'anbbpo';
    const key = crypto.createHash('sha256').update(seed.split('').reverse().join(''), 'utf8').digest();
    const iv = crypto.randomBytes(12);
    const sample = { data: { shows: { edges: [{ _id: '123', name: 'Test' }] } } };

    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(sample), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope = Buffer.concat([Buffer.from([0x01]), iv, encrypted, tag]).toString('base64');

    expect(AniCliService.decryptToBeParsed(envelope, seed)).toEqual(sample);
  });

  it('filters strictly sub-only shows and episodes (ignores dub/raw)', () => {
    const searchJson = {
      data: {
        shows: {
          edges: [
            { _id: 'sub1', name: 'Sub Only Show', availableEpisodes: { sub: 12, dub: 0 } },
            { _id: 'dub1', name: 'Dub Only Show', availableEpisodes: { sub: 0, dub: 12 } },
          ],
        },
      },
    };
    const shows = AniCliService.parseAllAnimeSearchResponse(searchJson);
    expect(shows).toHaveLength(1);
    expect(shows[0].id).toBe('sub1');
    expect(shows[0].translationType).toBe('sub');

    const epJson = {
      data: {
        show: {
          _id: 'sub1',
          name: 'Sub Only Show',
          availableEpisodesDetail: {
            sub: ['10', '2', '1', '12.5'],
            dub: ['99', '100'],
          },
        },
      },
    };
    const parsedEps = AniCliService.parseAllAnimeEpisodesResponse(epJson);
    expect(parsedEps.episodes.map((e: any) => e.number)).toEqual(['1', '2', '10', '12.5']);
    expect(parsedEps.subCount).toBe(4);
  });

  it('parses external ani-cli stdout, strips ANSI codes, and rejects explicit (dub) lines', () => {
    const stdout = [
      '\u001b[32mMirror A (sub)\u001b[0m | 1080p | https://cdn.example.com/video/ep1.m3u8',
      'Mirror B (dub) | 1080p | https://cdn.example.com/video/ep1_dub.mp4',
      'Mirror C | 720p | https://cdn.example.com/video/ep1_720.mp4',
    ].join('\n');

    const streams = AniCliService.parseExternalAniCliOutput(stdout);
    expect(streams).toHaveLength(2);
    expect(streams[0].url).toBe('https://cdn.example.com/video/ep1.m3u8');
    expect(streams[0].isHls).toBe(true);
    expect(streams[0].quality).toBe('1080p');
    expect(streams[1].url).toBe('https://cdn.example.com/video/ep1_720.mp4');
    expect(streams[1].isHls).toBe(false);
  });
});

describe('YoutubeController buildYtDlpDownloadArgs (VidBee options)', () => {
  it('builds video+audio merge args with mp4 container, ass subs, sanitized headers, and ignoreConfig', () => {
    const flags = YoutubeController.buildYtDlpDownloadArgs({
      mode: 'video_audio',
      heightPreset: '1080',
      container: 'mp4',
      subLang: 'ru',
      subMode: 'ass',
      includeAutoSubs: true,
      embedMetadata: true,
      headers: {
        Referer: 'https://allmanga.to/\r\nEvil: injected',
        'User-Agent': 'CustomUA/1.0',
        'X-Unsafe-Flag': '--exec evil',
      },
      outputTemplate: '/tmp/out.%(ext)s',
    });

    expect(flags.ignoreConfig).toBe(true);
    expect(flags.format).toBe('bestvideo[height<=1080]+bestaudio/best[height<=1080]/best');
    expect(flags.mergeOutputFormat).toBe('mp4');
    expect(flags.writeSub).toBe(true);
    expect(flags.writeAutoSub).toBe(true);
    expect(flags.subLangs).toBe('ru');
    expect(flags.convertSubs).toBe('srt');
    expect(flags.embedMetadata).toBe(true);
    expect(flags.addHeader).toEqual([
      'Referer:https://allmanga.to/ Evil: injected',
      'User-Agent:CustomUA/1.0',
    ]);
  });

  it('builds audio-only extraction args with wav format', () => {
    const flags = YoutubeController.buildYtDlpDownloadArgs({
      mode: 'audio_only',
      audioFormat: 'wav',
      subLang: 'none',
    });

    expect(flags.ignoreConfig).toBe(true);
    expect(flags.extractAudio).toBe(true);
    expect(flags.audioFormat).toBe('wav');
    expect(flags.format).toBe('bestaudio/best');
    expect(flags.writeSub).toBeUndefined();
  });

  it('builds embed-subtitle args for mkv container', () => {
    const flags = YoutubeController.buildYtDlpDownloadArgs({
      mode: 'video_audio',
      container: 'mkv',
      subLang: 'ja',
      subMode: 'embed',
      includeAutoSubs: false,
    });

    expect(flags.mergeOutputFormat).toBe('mkv');
    expect(flags.embedSubs).toBe(true);
    expect(flags.writeAutoSub).toBeUndefined();
    expect(flags.subLangs).toBe('ja');
  });

  it('parses yt-dlp progress output lines accurately', () => {
    expect(
      YoutubeController.parseYtDlpProgressLine('[download]  42.5% of ~120.00MiB at 4.20MiB/s ETA 00:18')
    ).toEqual({
      percent: 42.5,
      totalSize: '120.00MiB',
      speed: '4.20MiB/s',
      eta: '00:18',
      stage: 'downloading',
    });
    expect(YoutubeController.parseYtDlpProgressLine('[Merger] Merging formats into "ep.mkv"')).toEqual({
      stage: 'merging',
      percent: 99,
    });
  });
});
