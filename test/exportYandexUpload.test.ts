import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ExportYandexUploadService = require('../electron/services/ExportYandexUploadService.cjs');

let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'adm-yad-export-'));
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('ExportYandexUploadService clean deliverables & role folder upload', () => {
  it('excludes backup folders, temp/slice files, logs, and empty files when collecting deliverables', async () => {
    const exportDir = path.join(tmpRoot, 'export_out');
    await fs.mkdir(path.join(exportDir, 'бэкап'), { recursive: true });

    await fs.writeFile(path.join(exportDir, 'video.mp4'), Buffer.alloc(1024, 1));
    await fs.writeFile(path.join(exportDir, 'subtitles.ass'), Buffer.from('[Script Info]\nTitle: Ep1\n'));
    await fs.writeFile(path.join(exportDir, 'Dubber_Hero.wav'), Buffer.alloc(512, 2));

    // Junk/intermediate/backup files that MUST be excluded
    await fs.writeFile(path.join(exportDir, 'бэкап', 'old_video.mp4'), Buffer.alloc(1024, 3));
    await fs.writeFile(path.join(exportDir, 'temp_mux.mp4'), Buffer.alloc(512, 4));
    await fs.writeFile(path.join(exportDir, 'slice_001.wav'), Buffer.alloc(256, 5));
    await fs.writeFile(path.join(exportDir, 'ЭКСПОРТ_ЛОГ.txt'), Buffer.from('log lines'));
    await fs.writeFile(path.join(exportDir, 'partial.tmp'), Buffer.from('tmp'));
    await fs.writeFile(path.join(exportDir, 'empty.wav'), Buffer.alloc(0));

    const { files, totalBytes } = await ExportYandexUploadService.collectCleanDeliverableFiles(exportDir);
    const names = files.map((f: any) => f.fileName);

    expect(names).toEqual(['video.mp4', 'subtitles.ass', 'Dubber_Hero.wav']);
    expect(totalBytes).toBeGreaterThan(1536);
  });

  it('builds role-specific POSIX paths for dabbers and sound engineers', () => {
    const dabberPath = ExportYandexUploadService.buildRemoteExportFolder('Магическая Битва', 5, 'DABBER');
    const sePath = ExportYandexUploadService.buildRemoteExportFolder('Магическая Битва', 5, 'SOUND_ENGINEER');

    expect(dabberPath).toBe('disk:/AnimeDubManagerExports/Магическая Битва/Серия_5/для озвучки');
    expect(sePath).toBe('disk:/AnimeDubManagerExports/Магическая Битва/Серия_5/для звукаря');
  });

  it('uploads clean files, publishes public folder link, and saves role-specific yandexUrl on episode and disk', async () => {
    const exportDir = path.join(tmpRoot, 'se_export');
    const baseDir = path.join(tmpRoot, 'library');
    await fs.mkdir(exportDir, { recursive: true });
    await fs.mkdir(baseDir, { recursive: true });

    await fs.writeFile(path.join(exportDir, 'ep3_se.mp4'), Buffer.alloc(2048, 7));
    await fs.writeFile(path.join(exportDir, 'DubberA.wav'), Buffer.alloc(1024, 8));
    await fs.writeFile(path.join(exportDir, 'temp_audio.raw'), Buffer.alloc(512, 9));

    const project = { id: 'proj-jjk', title: 'Jujutsu Kaisen' };
    const episode = {
      id: 'ep-jjk-3',
      projectId: 'proj-jjk',
      number: 3,
      status: 'SOUND_ENGINEERING',
    };

    const store: Record<string, any> = {
      'projects.json': [project],
      'episodes.json': [episode],
    };
    const getData = async (k: string) => JSON.parse(JSON.stringify(store[k] ?? []));
    const saveData = async (k: string, v: any) => {
      store[k] = JSON.parse(JSON.stringify(v));
    };

    const calls: string[] = [];
    const progressEvents: any[] = [];
    const fakeYandexService = {
      cleanFolderExcept: async (_token: string, remoteFolder: string, keepNames: string[]) => {
        calls.push(`clean:${remoteFolder}:${keepNames.join(',')}`);
        return { deleted: ['stale_old.wav'] };
      },
      uploadFile: async (_token: string, localPath: string, remotePath: string, opts: any) => {
        calls.push(`upload:${path.basename(localPath)}->${remotePath}`);
        opts?.onUploadProgress?.(512, 512);
      },
      publishAndGetPublicUrl: async (_token: string, remoteFolder: string) => {
        calls.push(`publish:${remoteFolder}`);
        return { publicUrl: 'https://disk.yandex.ru/d/CLEAN_FOLDER_LINK_123' };
      },
    };

    const res = await ExportYandexUploadService.uploadExportAndResolveLink({
      episode,
      exportDir,
      role: 'SOUND_ENGINEER',
      config: { baseDir, yandexToken: 'oauth-token-ok' },
      getData,
      saveData,
      projectsData: [project],
      onStageProgress: (evt: any) => progressEvents.push(evt),
      yandexService: fakeYandexService,
    });

    expect(res.yandexUrl).toBe('https://disk.yandex.ru/d/CLEAN_FOLDER_LINK_123');
    expect(res.remoteFolder).toBe('disk:/AnimeDubManagerExports/Jujutsu Kaisen/Серия_3/для звукаря');
    expect(res.uploadedFiles).toEqual(['ep3_se.mp4', 'DubberA.wav']);

    expect(calls).toEqual([
      'clean:disk:/AnimeDubManagerExports/Jujutsu Kaisen/Серия_3/для звукаря:ep3_se.mp4,DubberA.wav',
      'upload:ep3_se.mp4->disk:/AnimeDubManagerExports/Jujutsu Kaisen/Серия_3/для звукаря/ep3_se.mp4',
      'upload:DubberA.wav->disk:/AnimeDubManagerExports/Jujutsu Kaisen/Серия_3/для звукаря/DubberA.wav',
      'publish:disk:/AnimeDubManagerExports/Jujutsu Kaisen/Серия_3/для звукаря',
    ]);

    expect(progressEvents.some((e) => e.stage === 'preparing')).toBe(true);
    expect(progressEvents.some((e) => e.stage === 'uploading')).toBe(true);
    expect(progressEvents.some((e) => e.stage === 'publishing')).toBe(true);
    expect(progressEvents[progressEvents.length - 1]).toMatchObject({
      stage: 'done',
      percent: 100,
      yandexUrl: 'https://disk.yandex.ru/d/CLEAN_FOLDER_LINK_123',
    });

    // Verify persisted on episodes.json with role-specific field AND generic yandexUrl
    expect(store['episodes.json'][0].yandexUrl).toBe('https://disk.yandex.ru/d/CLEAN_FOLDER_LINK_123');
    expect(store['episodes.json'][0].yandexUrlSoundEngineer).toBe('https://disk.yandex.ru/d/CLEAN_FOLDER_LINK_123');
  });

  it('skips unchanged files matching remote size+MD5 and uploads new files without hard 10-minute timeout', async () => {
    const crypto = await import('node:crypto');
    const exportDir = path.join(tmpRoot, 'se_resume');
    await fs.mkdir(exportDir, { recursive: true });

    const videoBuf = Buffer.alloc(2048, 42);
    const audioBuf = Buffer.alloc(1024, 99);
    const videoMd5 = crypto.createHash('md5').update(videoBuf).digest('hex');

    await fs.writeFile(path.join(exportDir, 'already_uploaded.mp4'), videoBuf);
    await fs.writeFile(path.join(exportDir, 'needs_upload.wav'), audioBuf);

    const uploadedOptions: Array<{ name: string; opts: any }> = [];
    const fakeYandexService = {
      cleanFolderExcept: async () => [],
      listFolder: async () => [
        { type: 'file', name: 'already_uploaded.mp4', size: videoBuf.length, md5: videoMd5 },
        { type: 'file', name: 'needs_upload.wav', size: audioBuf.length, md5: '0'.repeat(32) },
      ],
      uploadFile: async (_token: string, localPath: string, _remotePath: string, opts: any) => {
        uploadedOptions.push({ name: path.basename(localPath), opts });
      },
      publishAndGetPublicUrl: async () => ({ publicUrl: 'https://disk.yandex.ru/d/RESUMED_OK' }),
    };

    const res = await ExportYandexUploadService.uploadExportAndResolveLink({
      episode: { id: 'ep-9', projectId: 'p-1', number: 9, status: 'SOUND_ENGINEERING' },
      exportDir,
      role: 'SOUND_ENGINEER',
      config: { yandexToken: 'token-ok' },
      getData: async () => [],
      saveData: async () => {},
      projectsData: [{ id: 'p-1', title: 'Item' }],
      yandexService: fakeYandexService,
    });

    expect(res.yandexUrl).toBe('https://disk.yandex.ru/d/RESUMED_OK');
    expect(uploadedOptions).toHaveLength(1);
    expect(uploadedOptions[0].name).toBe('needs_upload.wav');
    expect(uploadedOptions[0].opts.timeoutMs).toBe(0);
    expect(uploadedOptions[0].opts.stallTimeoutMs).toBeGreaterThan(0);
    expect(uploadedOptions[0].opts.retries).toBeGreaterThanOrEqual(2);
  });
});
