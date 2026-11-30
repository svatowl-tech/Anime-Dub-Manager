const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const axios = require('axios');
const log = require('electron-log');
const { autoUpdater } = require('electron-updater');
const { shell } = require('electron');
const EnvironmentManager = require('./EnvironmentManager.cjs');

const GITHUB_OWNER = 'svatowl-tech';
const GITHUB_REPO = 'Anime-Dub-Manager';

class DesktopUpdaterService {
  constructor() {
    this._app = null;
    this._getMainWindow = () => null;
    this._initialized = false;
    this._manualInstallerPath = null;
    this._suppressNextUpdaterError = false;
    this._state = {
      mode: 'desktop',
      status: 'idle',
      currentVersion: '1.2.0',
      commitHash: null,
      buildDate: null,
      availableVersion: null,
      releaseNotes: null,
      releaseDate: null,
      releaseUrl: `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases`,
      downloadPercent: 0,
      bytesPerSecond: 0,
      transferredBytes: 0,
      totalBytes: 0,
      error: null,
      checkedAt: null,
      aiEnv: null,
    };
  }

  _readBuildMetadata() {
    try {
      const candidates = [
        path.resolve(__dirname, '..', '..', 'src', 'build-metadata.json'),
        this._app?.getAppPath ? path.join(this._app.getAppPath(), 'src', 'build-metadata.json') : null,
      ].filter(Boolean);
      for (const p of candidates) {
        if (fs.existsSync(p)) {
          return JSON.parse(fs.readFileSync(p, 'utf8'));
        }
      }
    } catch {}
    return {};
  }

  _broadcast() {
    const win = this._getMainWindow?.();
    if (win && !win.isDestroyed()) {
      win.webContents.send('app-update-status', { ...this._state });
    }
  }

  _setState(patch) {
    this._state = { ...this._state, ...patch };
    this._broadcast();
  }

  _normalizeAssetName(name = '') {
    return String(name || '')
      .toLowerCase()
      .replace(/[._\s-]+/g, '-');
  }

  _pickPlatformReleaseAsset(assets = [], platform = process.platform, arch = process.arch) {
    const list = Array.isArray(assets) ? assets.filter((a) => a && a.name && a.browser_download_url) : [];
    if (list.length === 0) return null;

    if (platform === 'win32') {
      const exeAssets = list.filter((a) => a.name.toLowerCase().endsWith('.exe'));
      const setupExe = exeAssets.find((a) => {
        const norm = this._normalizeAssetName(a.name);
        return norm.includes('setup') && !norm.includes('portable');
      });
      if (setupExe) return setupExe;
      const nonPortable = exeAssets.find((a) => !this._normalizeAssetName(a.name).includes('portable'));
      return nonPortable || exeAssets[0] || null;
    }

    if (platform === 'darwin') {
      const isArm = arch === 'arm64';
      const macAssets = list.filter((a) => {
        const lower = a.name.toLowerCase();
        return lower.endsWith('.zip') || lower.endsWith('.dmg');
      });
      const matchArch = (a) => {
        const norm = this._normalizeAssetName(a.name);
        if (isArm) return norm.includes('arm64');
        return !norm.includes('arm64');
      };
      const exactDmg = macAssets.find((a) => a.name.toLowerCase().endsWith('.dmg') && matchArch(a));
      if (exactDmg) return exactDmg;
      const exactZip = macAssets.find((a) => a.name.toLowerCase().endsWith('.zip') && !this._normalizeAssetName(a.name).includes('server') && matchArch(a));
      if (exactZip) return exactZip;
      return macAssets.find((a) => !this._normalizeAssetName(a.name).includes('server')) || null;
    }

    if (platform === 'linux') {
      const isArm = arch === 'arm64';
      const linuxAssets = list.filter((a) => {
        const lower = a.name.toLowerCase();
        return lower.endsWith('.appimage') || lower.endsWith('.deb');
      });
      const matchArch = (a) => {
        const norm = this._normalizeAssetName(a.name);
        if (isArm) return norm.includes('arm64') || norm.includes('aarch64');
        return !norm.includes('arm64') && !norm.includes('aarch64');
      };
      return (
        linuxAssets.find((a) => a.name.toLowerCase().endsWith('.appimage') && matchArch(a)) ||
        linuxAssets.find((a) => a.name.toLowerCase().endsWith('.deb') && matchArch(a)) ||
        linuxAssets[0] ||
        null
      );
    }

    return null;
  }

  _isRecoverableDownloadError(err) {
    const msg = String(err?.message || err || '').toLowerCase();
    return (
      msg.includes('404') ||
      msg.includes('cannot download') ||
      msg.includes('http error') ||
      msg.includes('not found')
    );
  }

  async _downloadGithubAssetFallback() {
    const version = this._state.availableVersion;
    const apiBase = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases`;
    const candidateUrls = version
      ? [`${apiBase}/tags/v${String(version).replace(/^v/i, '')}`, `${apiBase}/latest`]
      : [`${apiBase}/latest`];

    let releaseData = null;
    for (const apiUrl of candidateUrls) {
      try {
        const res = await axios.get(apiUrl, {
          timeout: 15000,
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'AnimeDubManager-Desktop',
          },
        });
        if (res?.data && Array.isArray(res.data.assets) && res.data.assets.length > 0) {
          releaseData = res.data;
          break;
        }
      } catch {}
    }

    if (!releaseData) {
      throw new Error('Не удалось получить список файлов релиза с GitHub Releases');
    }

    const asset = this._pickPlatformReleaseAsset(releaseData.assets);
    if (!asset) {
      throw new Error(`В релизе ${releaseData.tag_name || ''} не найден установочный файл для платформы ${process.platform}/${process.arch}`);
    }

    const tempRoot = this._app?.getPath ? this._app.getPath('temp') : process.cwd();
    const downloadDir = path.join(tempRoot, 'adm-updates');
    await fs.promises.mkdir(downloadDir, { recursive: true });
    const destPath = path.join(downloadDir, asset.name);
    if (fs.existsSync(destPath)) {
      await fs.promises.rm(destPath, { force: true }).catch(() => {});
    }

    log.info(`[DesktopUpdater] Fallback downloading ${asset.name} from ${asset.browser_download_url}`);
    this._setState({
      status: 'downloading',
      downloadPercent: 0,
      transferredBytes: 0,
      totalBytes: Number(asset.size || 0),
      error: null,
    });

    const response = await axios({
      method: 'GET',
      url: asset.browser_download_url,
      responseType: 'stream',
      maxRedirects: 8,
      timeout: 60000,
      headers: {
        'User-Agent': 'AnimeDubManager-Desktop',
      },
    });

    const totalBytes = parseInt(response.headers['content-length'], 10) || Number(asset.size || 0);
    let transferredBytes = 0;
    let lastEmitAt = 0;
    let lastBytesAt = 0;
    let lastCheckTime = Date.now();
    const writer = fs.createWriteStream(destPath);

    try {
      await new Promise((resolve, reject) => {
        response.data.on('data', (chunk) => {
          transferredBytes += chunk.length;
          const now = Date.now();
          if (now - lastEmitAt < 200 && (!totalBytes || transferredBytes < totalBytes)) return;
          const dt = Math.max(0.1, (now - lastCheckTime) / 1000);
          const bps = Math.round((transferredBytes - lastBytesAt) / dt);
          lastEmitAt = now;
          lastCheckTime = now;
          lastBytesAt = transferredBytes;

          const downloadPercent = totalBytes > 0 ? Math.min(99, Math.round((transferredBytes / totalBytes) * 100)) : 0;
          this._setState({
            status: 'downloading',
            downloadPercent,
            bytesPerSecond: bps,
            transferredBytes,
            totalBytes,
            error: null,
          });
        });

        response.data.pipe(writer);
        writer.on('finish', resolve);
        writer.on('error', reject);
        response.data.on('error', reject);
      });
    } catch (dlErr) {
      await fs.promises.rm(destPath, { force: true }).catch(() => {});
      throw dlErr;
    }

    if (process.platform === 'linux' && asset.name.toLowerCase().endsWith('.appimage')) {
      try {
        await fs.promises.chmod(destPath, 0o755);
      } catch {}
    }

    this._manualInstallerPath = destPath;
    const resolvedVersion =
      String(releaseData.tag_name || '').replace(/^v/i, '') || this._state.availableVersion;

    this._setState({
      status: 'downloaded',
      availableVersion: resolvedVersion,
      downloadPercent: 100,
      transferredBytes: totalBytes || transferredBytes,
      totalBytes: totalBytes || transferredBytes,
      error: null,
    });

    const win = this._getMainWindow?.();
    if (win && !win.isDestroyed()) {
      win.webContents.send('update-downloaded', {
        version: resolvedVersion,
        downloadedFile: destPath,
      });
    }

    return destPath;
  }

  async _launchManualInstallerAndQuit() {
    const installerPath = this._manualInstallerPath;
    if (!installerPath || !fs.existsSync(installerPath)) {
      autoUpdater.quitAndInstall(false, true);
      return;
    }

    if (process.platform === 'win32') {
      const child = spawn(installerPath, [], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
    } else {
      await shell.openPath(installerPath);
    }

    setTimeout(() => {
      try {
        this._app?.quit?.();
      } catch {}
    }, 300);
  }

  init({ app, getMainWindow, safeHandle }) {
    if (this._initialized) return;
    this._initialized = true;
    this._app = app;
    this._getMainWindow = getMainWindow;

    const meta = this._readBuildMetadata();
    this._state.currentVersion = (app && app.getVersion ? app.getVersion() : null) || meta.version || '1.2.0';
    this._state.commitHash = meta.commitHash || null;
    this._state.buildDate = meta.buildDate || null;

    // Crucial: never download desktop updates silently without user action
    try {
      autoUpdater.autoDownload = false;
      autoUpdater.autoInstallOnAppQuit = false;
      autoUpdater.allowPrerelease = false;
      autoUpdater.logger = log;
      if (autoUpdater.logger?.transports?.file) {
        autoUpdater.logger.transports.file.level = 'info';
      }
      autoUpdater.setFeedURL({
        provider: 'github',
        owner: GITHUB_OWNER,
        repo: GITHUB_REPO,
      });
    } catch (err) {
      log.warn('[DesktopUpdater] Failed configuring autoUpdater:', err?.message || err);
    }

    autoUpdater.on('checking-for-update', () => {
      log.info('[DesktopUpdater] Checking for update...');
      this._setState({ status: 'checking', error: null });
    });

    autoUpdater.on('update-available', (info) => {
      log.info(`[DesktopUpdater] Update available: v${info?.version}`);
      const notes = Array.isArray(info?.releaseNotes)
        ? info.releaseNotes.map((n) => (typeof n === 'string' ? n : n?.note || '')).filter(Boolean).join('\n')
        : typeof info?.releaseNotes === 'string'
          ? info.releaseNotes
          : null;

      this._manualInstallerPath = null;
      this._setState({
        status: 'available',
        availableVersion: info?.version || null,
        releaseNotes: notes,
        releaseDate: info?.releaseDate || null,
        downloadPercent: 0,
        error: null,
        checkedAt: new Date().toISOString(),
      });

      const win = this._getMainWindow?.();
      if (win && !win.isDestroyed()) {
        win.webContents.send('update-available', info);
      }
    });

    autoUpdater.on('update-not-available', () => {
      log.info('[DesktopUpdater] Update not available.');
      this._setState({
        status: 'not-available',
        availableVersion: null,
        error: null,
        checkedAt: new Date().toISOString(),
      });
    });

    autoUpdater.on('download-progress', (progressObj) => {
      const pct = Math.min(100, Math.round(Number(progressObj?.percent || 0)));
      this._setState({
        status: 'downloading',
        downloadPercent: pct,
        bytesPerSecond: Number(progressObj?.bytesPerSecond || 0),
        transferredBytes: Number(progressObj?.transferred || 0),
        totalBytes: Number(progressObj?.total || 0),
      });
    });

    autoUpdater.on('update-downloaded', (info) => {
      log.info('[DesktopUpdater] Update downloaded and ready to install.');
      this._manualInstallerPath = null;
      this._setState({
        status: 'downloaded',
        availableVersion: info?.version || this._state.availableVersion,
        downloadPercent: 100,
        error: null,
      });
      const win = this._getMainWindow?.();
      if (win && !win.isDestroyed()) {
        win.webContents.send('update-downloaded', info);
      }
    });

    autoUpdater.on('error', (err) => {
      const msg = err?.message || String(err);
      if (this._suppressNextUpdaterError && this._isRecoverableDownloadError(err)) {
        log.warn('[DesktopUpdater] Suppressing recoverable autoUpdater error prior to GitHub asset fallback:', msg);
        return;
      }
      log.error('[DesktopUpdater] Error:', msg);
      this._setState({
        status: 'error',
        error: msg,
        checkedAt: new Date().toISOString(),
      });
    });

    if (safeHandle) {
      safeHandle('app-get-version', async () => {
        const currentMeta = this._readBuildMetadata();
        return {
          version: this._state.currentVersion,
          commitHash: currentMeta.commitHash || null,
          buildDate: currentMeta.buildDate || null,
          aiEnvDepsHash: currentMeta.aiEnvDepsHash || EnvironmentManager.getExpectedAiEnvDepsHash(),
        };
      });

      safeHandle('app-get-update-status', async () => {
        const aiEnv = await EnvironmentManager.getAiEnvStatus(false).catch(() => null);
        this._state.aiEnv = aiEnv;
        return { ...this._state };
      });

      safeHandle('app-check-updates', async () => {
        return await this.checkForUpdates();
      });

      safeHandle('app-download-update', async () => {
        if (!this._app?.isPackaged) {
          throw new Error('Автозагрузка бинарного установщика доступна только в собранном desktop-приложении');
        }
        this._manualInstallerPath = null;
        this._setState({ status: 'downloading', downloadPercent: 0, error: null });
        this._suppressNextUpdaterError = true;
        try {
          await autoUpdater.downloadUpdate();
        } catch (err) {
          if (!this._isRecoverableDownloadError(err)) {
            this._suppressNextUpdaterError = false;
            throw err;
          }
          log.warn('[DesktopUpdater] electron-updater 404/HTTP mismatch, falling back to GitHub Release asset search:', err?.message || err);
          try {
            await this._downloadGithubAssetFallback();
          } catch (fallbackErr) {
            const fallbackMsg = fallbackErr?.message || String(fallbackErr);
            this._setState({
              status: 'error',
              error: fallbackMsg,
              checkedAt: new Date().toISOString(),
            });
            throw fallbackErr;
          }
        } finally {
          this._suppressNextUpdaterError = false;
        }
        return { success: true, state: { ...this._state } };
      });

      safeHandle('app-install-update', async () => {
        await this._launchManualInstallerAndQuit();
        return { success: true };
      });

      safeHandle('install-update', async () => {
        await this._launchManualInstallerAndQuit();
        return { success: true };
      });
    }
  }

  _compareSemver(a = '0.0.0', b = '0.0.0') {
    const clean = (v) => String(v || '0.0.0').replace(/^v/i, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
    const pa = clean(a);
    const pb = clean(b);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) > (pb[i] || 0)) return 1;
      if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    }
    return 0;
  }

  async _fallbackGithubLatestCheck() {
    const res = await axios.get(`https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`, {
      timeout: 12000,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'AnimeDubManager-Desktop',
      },
    });
    const rel = res.data;
    const latestVersion = String(rel?.tag_name || '').replace(/^v/i, '');
    const newer = this._compareSemver(latestVersion, this._state.currentVersion) > 0;
    this._setState({
      status: newer ? 'available' : 'not-available',
      availableVersion: newer ? latestVersion : null,
      releaseNotes: rel?.body || null,
      releaseDate: rel?.published_at || null,
      releaseUrl: rel?.html_url || this._state.releaseUrl,
      error: null,
      checkedAt: new Date().toISOString(),
    });
  }

  async checkForUpdates() {
    this._setState({ status: 'checking', error: null });
    const aiEnvPromise = EnvironmentManager.getAiEnvStatus(true).catch((e) => {
      log.warn('[DesktopUpdater] AI_env manifest check warning:', e?.message || e);
      return null;
    });

    try {
      if (this._app?.isPackaged) {
        await autoUpdater.checkForUpdates();
      } else {
        await this._fallbackGithubLatestCheck();
      }
    } catch (err) {
      const msg = err?.message || String(err);
      log.warn('[DesktopUpdater] checkForUpdates failed, trying GitHub API fallback:', msg);
      try {
        await this._fallbackGithubLatestCheck();
      } catch (fallbackErr) {
        this._setState({
          status: 'error',
          error: fallbackErr?.message || msg,
          checkedAt: new Date().toISOString(),
        });
      }
    }

    const aiEnv = await aiEnvPromise;
    this._setState({ aiEnv });
    return { ...this._state };
  }
}

module.exports = new DesktopUpdaterService();
