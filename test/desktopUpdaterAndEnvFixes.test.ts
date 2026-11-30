import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function loadServiceWithElectronMock<T = any>(relPath: string): T {
  const origLoad = (Module as any)._load;
  const fakeApp = {
    getPath: (name: string) => path.join(os.tmpdir(), `adm-test-${name}`),
    getAppPath: () => process.cwd(),
    getVersion: () => '1.2.4',
    isPackaged: true,
    quit: () => {},
  };
  const fakeLog = {
    info: () => {},
    warn: () => {},
    error: () => {},
    transports: { file: { level: 'info' } },
  };
  const fakeAutoUpdater = {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    allowPrerelease: false,
    logger: null,
    setFeedURL: () => {},
    on: () => {},
    downloadUpdate: async () => {},
    checkForUpdates: async () => {},
    quitAndInstall: () => {},
  };

  (Module as any)._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: fakeApp,
        shell: { openPath: async () => '' },
      };
    }
    if (request === 'electron-log') return fakeLog;
    if (request === 'electron-updater') return { autoUpdater: fakeAutoUpdater };
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = path.resolve(process.cwd(), relPath);
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    (Module as any)._load = origLoad;
  }
}

describe('Desktop Auto-Update 404 & AI_env / CUDA Fixes', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-upd-env-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('uses explicit hyphenated artifactName (no spaces) for all electron-builder targets', () => {
    const yml = fs.readFileSync(path.join(process.cwd(), 'electron-builder.yml'), 'utf8');
    expect(yml).toContain('artifactName: "Anime-Dub-Manager-Setup-${version}.${ext}"');
    expect(yml).toContain('artifactName: "Anime-Dub-Manager-Portable-${version}.${ext}"');
    expect(yml).toContain('artifactName: "Anime-Dub-Manager-${version}-${arch}.${ext}"');
    expect(yml).not.toContain('${productName} Portable');
  });

  it('DesktopUpdaterService resolves both dotted and hyphenated GitHub Release assets per platform', () => {
    const DesktopUpdaterService = loadServiceWithElectronMock('electron/services/DesktopUpdaterService.cjs');

    const v125Assets = [
      { name: 'Anime.Dub.Manager.Portable.1.2.5.exe', browser_download_url: 'https://example.com/portable.exe', size: 100 },
      { name: 'Anime.Dub.Manager.Setup.1.2.5.exe', browser_download_url: 'https://example.com/setup.exe', size: 200 },
      { name: 'Anime.Dub.Manager-1.2.5-arm64.dmg', browser_download_url: 'https://example.com/mac-arm64.dmg', size: 300 },
      { name: 'Anime.Dub.Manager-1.2.5.dmg', browser_download_url: 'https://example.com/mac-x64.dmg', size: 300 },
      { name: 'Anime.Dub.Manager-1.2.5.AppImage', browser_download_url: 'https://example.com/linux-x64.AppImage', size: 400 },
    ];

    expect(DesktopUpdaterService._pickPlatformReleaseAsset(v125Assets, 'win32', 'x64')?.name).toBe(
      'Anime.Dub.Manager.Setup.1.2.5.exe'
    );
    expect(DesktopUpdaterService._pickPlatformReleaseAsset(v125Assets, 'darwin', 'arm64')?.name).toBe(
      'Anime.Dub.Manager-1.2.5-arm64.dmg'
    );
    expect(DesktopUpdaterService._pickPlatformReleaseAsset(v125Assets, 'darwin', 'x64')?.name).toBe(
      'Anime.Dub.Manager-1.2.5.dmg'
    );
    expect(DesktopUpdaterService._pickPlatformReleaseAsset(v125Assets, 'linux', 'x64')?.name).toBe(
      'Anime.Dub.Manager-1.2.5.AppImage'
    );
  });

  it('EnvironmentManager preserves self-contained pyvenv.cfg and repairs stale staging/CI paths', () => {
    const EnvironmentManager = loadServiceWithElectronMock('electron/services/EnvironmentManager.cjs');

    const envDir = path.join(tmpDir, 'python_env');
    fs.mkdirSync(path.join(envDir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(envDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(envDir, 'bin', 'python'), '#!/bin/sh\n', 'utf8');

    const cfgPath = path.join(envDir, 'pyvenv.cfg');
    fs.writeFileSync(cfgPath, 'home = /tmp/_ai_env_staging_12345/python_env/bin\ninclude-system-site-packages = false\n', 'utf8');

    EnvironmentManager._autoRepairPyvenvCfg(envDir);
    const repaired = fs.readFileSync(cfgPath, 'utf8');
    expect(repaired).not.toContain('_ai_env_staging_');
    expect(repaired).toContain(`home = ${envDir}`);
  });

  it('EnvironmentManager _diagnosePythonExecutable succeeds even if PYTHONHOME is polluted', () => {
    const EnvironmentManager = loadServiceWithElectronMock('electron/services/EnvironmentManager.cjs');
    const prevPythonHome = process.env.PYTHONHOME;
    process.env.PYTHONHOME = '/nonexistent/broken/pythonhome';
    try {
      const diag = EnvironmentManager._diagnosePythonExecutable('python3');
      expect(diag.ok).toBe(true);
    } finally {
      if (prevPythonHome === undefined) delete process.env.PYTHONHOME;
      else process.env.PYTHONHOME = prevPythonHome;
    }
  });

  it('build-ai-env.py CUDA addon no longer writes env_info.json that overwrites base aiEnvDepsHash', () => {
    const script = fs.readFileSync(path.join(process.cwd(), 'scripts', 'build-ai-env.py'), 'utf8');
    const cudaSection = script.slice(script.indexOf('def build_cuda_addon('));
    expect(cudaSection).toContain('cuda_addon_info.json');
    expect(cudaSection).not.toContain('(build_temp_cuda / "env_info.json")');
  });
});
