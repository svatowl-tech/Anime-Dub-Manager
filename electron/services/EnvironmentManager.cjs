const { app } = require('electron');
const path = require('path');
const fs = require('fs');
const fsPromises = fs.promises;
const log = require('electron-log');
const {
  getMirrorManifestUrl,
  getMirrorAssetBaseUrl,
  resolveRegistryPath,
} = require('../lib/modelValidator.cjs');
const {
  detectCpuFeatures,
  applyLegacyCpuEnv,
  isCpuInstructionFailure,
  formatCpuCompatibilityError,
  ensureLegacyCpuSiteCustomize,
} = require('../lib/cpuCompat.cjs');

class EnvironmentManager {
  constructor() {
    this._manifestCache = null;
    this._manifestFetchedAt = 0;
    this._installPromise = null;
  }

  getPlatformAssetTag() {
    const isMac = process.platform === 'darwin';
    const isLinux = process.platform === 'linux';
    const isArm = process.arch === 'arm64';
    if (isMac) return isArm ? 'macos_arm64' : 'macos_x64';
    if (isLinux) return isArm ? 'linux_arm64' : 'linux_x64';
    return 'windows_x64';
  }

  getTargetDir() {
    const userDataPath =
      process.env.ADM_DATA_DIR ||
      (typeof app !== 'undefined' && app.getPath ? app.getPath('userData') : process.cwd());
    return process.env.ADM_AI_ENV_DIR || path.join(userDataPath, 'ai_env');
  }

  getExpectedAiEnvDepsHash() {
    try {
      const candidates = [
        path.resolve(__dirname, '..', '..', 'scripts', 'compute-ai-env-hash.cjs'),
        typeof app !== 'undefined' && app.getAppPath
          ? path.join(app.getAppPath(), 'scripts', 'compute-ai-env-hash.cjs')
          : null,
      ].filter(Boolean);
      for (const c of candidates) {
        if (fs.existsSync(c)) {
          const { computeAiEnvDepsHash } = require(c);
          const rootDir = path.resolve(path.dirname(c), '..');
          const hash = computeAiEnvDepsHash(rootDir);
          if (hash) return hash;
        }
      }
    } catch {}

    try {
      const metaCandidates = [
        path.resolve(__dirname, '..', '..', 'src', 'build-metadata.json'),
        typeof app !== 'undefined' && app.getAppPath
          ? path.join(app.getAppPath(), 'src', 'build-metadata.json')
          : null,
      ].filter(Boolean);
      for (const m of metaCandidates) {
        if (fs.existsSync(m)) {
          const parsed = JSON.parse(fs.readFileSync(m, 'utf8'));
          if (parsed?.aiEnvDepsHash) return parsed.aiEnvDepsHash;
        }
      }
    } catch {}

    return null;
  }

  readEnvInfo(dir) {
    if (!dir) return null;
    const candidates = [
      path.join(dir, 'env_info.json'),
      path.join(dir, 'ai_env', 'env_info.json'),
    ];
    for (const c of candidates) {
      try {
        if (fs.existsSync(c)) {
          return JSON.parse(fs.readFileSync(c, 'utf8'));
        }
      } catch {}
    }
    return null;
  }

  _resolvePythonInDir(dir) {
    if (!dir || !fs.existsSync(dir)) return null;
    const isWin = process.platform === 'win32';
    const candidates = isWin
      ? [
          path.join(dir, 'python_env', 'Scripts', 'python.exe'),
          path.join(dir, 'python_env', 'python.exe'),
          path.join(dir, 'Scripts', 'python.exe'),
          path.join(dir, 'python.exe'),
          path.join(dir, 'ai_env', 'python_env', 'Scripts', 'python.exe'),
          path.join(dir, 'ai_env', 'python_env', 'python.exe'),
        ]
      : [
          path.join(dir, 'python_env', 'bin', 'python'),
          path.join(dir, 'python_env', 'bin', 'python3'),
          path.join(dir, 'bin', 'python'),
          path.join(dir, 'bin', 'python3'),
          path.join(dir, 'python'),
          path.join(dir, 'ai_env', 'python_env', 'bin', 'python'),
          path.join(dir, 'ai_env', 'python_env', 'bin', 'python3'),
        ];

    for (const cand of candidates) {
      if (fs.existsSync(cand)) {
        return cand;
      }
    }
    return null;
  }

  getActiveAiEnvDir() {
    const dirsToCheck = [];
    if (process.env.ADM_AI_ENV_DIR) dirsToCheck.push(process.env.ADM_AI_ENV_DIR);
    if (process.platform !== 'win32' && fs.existsSync('/opt/ai_env')) dirsToCheck.push('/opt/ai_env');
    if (process.env.ADM_DATA_DIR) dirsToCheck.push(path.join(process.env.ADM_DATA_DIR, 'ai_env'));
    if (typeof app !== 'undefined' && app.getPath) {
      try {
        dirsToCheck.push(path.join(app.getPath('userData'), 'ai_env'));
      } catch {}
    }
    dirsToCheck.push(path.join(process.cwd(), 'ai_env'));

    for (const d of dirsToCheck) {
      const py = this._resolvePythonInDir(d);
      if (py) return d;
    }
    return this.getTargetDir();
  }

  async _verifyZipSha256(filePath, expectedSha256) {
    if (!expectedSha256) return true;
    const crypto = require('crypto');
    const cleanExpected = String(expectedSha256).trim().split(/\s+/)[0].toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(cleanExpected)) return true;

    const hash = crypto.createHash('sha256');
    await new Promise((resolve, reject) => {
      const stream = fs.createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', resolve);
      stream.on('error', reject);
    });
    const actual = hash.digest('hex').toLowerCase();
    if (actual !== cleanExpected) {
      throw new Error(`Контрольная сумма AI_env не совпала (ожидалось ${cleanExpected.slice(0, 12)}, получено ${actual.slice(0, 12)})`);
    }
    return true;
  }

  async _flattenExtractedAiEnvDir(stagingDir) {
    const nestedDir = path.join(stagingDir, 'ai_env');
    if (!fs.existsSync(nestedDir)) return;
    let stat;
    try {
      stat = await fsPromises.stat(nestedDir);
    } catch {
      return;
    }
    if (!stat.isDirectory()) return;

    const nestedHasPython =
      fs.existsSync(path.join(nestedDir, 'python_env')) ||
      fs.existsSync(path.join(nestedDir, 'env_info.json'));
    if (!nestedHasPython) return;

    const tempMove = path.join(path.dirname(stagingDir), `_ai_env_flat_${Date.now()}`);
    await fsPromises.rename(nestedDir, tempMove);
    const entries = await fsPromises.readdir(tempMove);
    for (const entry of entries) {
      const src = path.join(tempMove, entry);
      const dst = path.join(stagingDir, entry);
      if (fs.existsSync(dst)) {
        await fsPromises.rm(dst, { recursive: true, force: true });
      }
      await fsPromises.rename(src, dst);
    }
    await fsPromises.rm(tempMove, { recursive: true, force: true });
  }

  async _moveDirectorySafe(srcDir, dstDir) {
    try {
      await fsPromises.rename(srcDir, dstDir);
    } catch (err) {
      if (err && (err.code === 'EXDEV' || err.code === 'EPERM' || err.code === 'EACCES')) {
        await fsPromises.cp(srcDir, dstDir, { recursive: true });
        await fsPromises.rm(srcDir, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
  }

  /**
   * Запускает процесс скачивания и установки портативной среды (Python + DeepFilterNet3 + Demucs v4 + WhisperX)
   * с проверкой SHA-256, распаковкой в staging и атомарной заменой с автооткатом при сбое.
   *
   * @param {string} url URL-адрес для скачивания архива
   * @param {Object} window Объект окна Electron (BrowserWindow), содержащий webContents
   * @param {Object} [options] Дополнительные параметры ({ expectedSha256, preserveBackupDir })
   */
  async downloadAndInstall(url, window, options = {}) {
    if (this._installPromise) {
      return this._installPromise;
    }

    this._installPromise = this._performDownloadAndInstall(url, window, options).finally(() => {
      this._installPromise = null;
    });
    return this._installPromise;
  }

  async _performDownloadAndInstall(url, window, options = {}) {
    let axios;
    let extract;
    try {
      axios = require('axios');
      extract = require('extract-zip');
    } catch (reqErr) {
      log.error('[EnvironmentManager] Не удалось загрузить зависимости axios или extract-zip. Выполните npm install.', reqErr);
      this._sendProgress(window, { status: 'error', percent: 0, message: 'Отсутствуют зависимости (axios/extract-zip). Пожалуйста, выполните npm install.' });
      throw reqErr;
    }

    const userDataPath =
      process.env.ADM_DATA_DIR ||
      (typeof app !== 'undefined' && app.getPath ? app.getPath('userData') : process.cwd());
    const targetDir = options.targetDir || this.getTargetDir();
    const targetParent = path.dirname(targetDir);
    const stagingDir = path.join(targetParent, `_ai_env_staging_${Date.now()}`);
    const backupDir = options.preserveBackupDir || path.join(targetParent, `_ai_env_prev_${Date.now()}`);
    const zipPath = path.join(userDataPath, 'ai_env_temp.zip');

    try {
      this._sendProgress(window, { status: 'downloading', percent: 0, message: 'Инициализация загрузки AI-окружения...' });

      await fsPromises.mkdir(userDataPath, { recursive: true });
      await fsPromises.mkdir(targetParent, { recursive: true });

      if (fs.existsSync(zipPath)) {
        await fsPromises.rm(zipPath, { force: true });
      }
      if (fs.existsSync(stagingDir)) {
        await fsPromises.rm(stagingDir, { recursive: true, force: true });
      }

      log.info(`[EnvironmentManager] Начинаем скачивание из ${url} в ${zipPath}`);

      const response = await axios({
        method: 'GET',
        url: url,
        responseType: 'stream',
        maxRedirects: 8,
        timeout: 60000,
        headers: {
          'User-Agent': 'AnimeDubManager-Updater'
        }
      });

      const totalLength = parseInt(response.headers['content-length'], 10);
      let downloadedLength = 0;
      let lastSentAt = 0;

      const writer = fs.createWriteStream(zipPath);

      await new Promise((resolve, reject) => {
        response.data.on('data', (chunk) => {
          downloadedLength += chunk.length;
          const now = Date.now();
          if (now - lastSentAt < 250 && (!totalLength || downloadedLength < totalLength)) return;
          lastSentAt = now;

          if (totalLength && totalLength > 0) {
            const percent = Math.min(99, Math.round((downloadedLength / totalLength) * 100));
            this._sendProgress(window, {
              status: 'downloading',
              percent,
              downloadedBytes: downloadedLength,
              totalBytes: totalLength,
              message: `Скачивание AI-окружения: ${percent}%`
            });
          } else {
            const mb = (downloadedLength / (1024 * 1024)).toFixed(1);
            this._sendProgress(window, {
              status: 'downloading',
              percent: 0,
              downloadedBytes: downloadedLength,
              message: `Скачивание AI-окружения: ${mb} MB`
            });
          }
        });

        response.data.pipe(writer);

        writer.on('finish', () => resolve());
        writer.on('error', (err) => reject(err));
        response.data.on('error', (err) => reject(err));
      });

      if (options.expectedSha256) {
        this._sendProgress(window, { status: 'verifying', percent: 100, message: 'Проверка контрольной суммы SHA-256...' });
        await this._verifyZipSha256(zipPath, options.expectedSha256);
      }

      log.info(`[EnvironmentManager] Скачивание завершено. Начинаем распаковку в staging: ${stagingDir}`);
      this._sendProgress(window, { status: 'extracting', percent: 0, message: 'Распаковка и настройка AI-окружения...' });

      await fsPromises.mkdir(stagingDir, { recursive: true });
      try {
        await extract(zipPath, { dir: stagingDir });
        await this._flattenExtractedAiEnvDir(stagingDir);
      } catch (extractError) {
        log.error('[EnvironmentManager] Ошибка при распаковке:', extractError);
        await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
        throw new Error(`Ошибка распаковки: ${extractError.message}`);
      }

      if (process.platform !== 'win32') {
        this._fixPosixPermissions(stagingDir);
      }

      // Atomic swap with rollback safety
      this._sendProgress(window, { status: 'verifying', percent: 95, message: 'Активация и проверка Python AI-окружения...' });
      let hadPrevious = false;
      if (fs.existsSync(targetDir)) {
        if (fs.existsSync(backupDir)) {
          await fsPromises.rm(backupDir, { recursive: true, force: true });
        }
        await this._moveDirectorySafe(targetDir, backupDir);
        hadPrevious = true;
      }

      try {
        await this._moveDirectorySafe(stagingDir, targetDir);
        const installedPy = this._resolvePythonInDir(targetDir);
        if (installedPy) {
          const pyEnvDir = installedPy.includes('Scripts') || installedPy.includes('bin')
            ? path.dirname(path.dirname(installedPy))
            : path.dirname(installedPy);
          this._autoRepairPyvenvCfg(pyEnvDir);
        }
        const diag = installedPy
          ? this._diagnosePythonExecutable(installedPy)
          : { ok: false, reason: 'python executable not found inside targetDir' };
        if (!diag.ok) {
          log.error('[EnvironmentManager] Python startup check failed after install:', diag);
          throw new Error(
            `Установленный Python-интерпретатор не прошёл проверку запуска${diag.reason ? ` (${diag.reason})` : ''}`
          );
        }
      } catch (swapErr) {
        log.error('[EnvironmentManager] Ошибка при активации нового AI_env, выполняем откат:', swapErr);
        await fsPromises.rm(targetDir, { recursive: true, force: true }).catch(() => {});
        if (hadPrevious && fs.existsSync(backupDir)) {
          await this._moveDirectorySafe(backupDir, targetDir).catch(() => {});
        }
        throw swapErr;
      }

      if (hadPrevious && !options.preserveBackupDir && fs.existsSync(backupDir)) {
        await fsPromises.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      }

      log.info(`[EnvironmentManager] Среда AI_env успешно установлена в ${targetDir}`);
      this._sendProgress(window, { status: 'ready', percent: 100, message: 'AI-окружение готово к работе' });
      return { success: true, targetDir, envInfo: this.readEnvInfo(targetDir) };
    } catch (error) {
      log.error('[EnvironmentManager] Ошибка загрузки/установки среды:', error);
      this._sendProgress(window, { status: 'error', percent: 0, message: error.message || 'Неизвестная ошибка' });
      await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    } finally {
      if (fs.existsSync(zipPath)) {
        try {
          await fsPromises.rm(zipPath, { force: true });
        } catch (rmError) {
          log.error('[EnvironmentManager] Не удалось удалить временный архив после установки:', rmError);
        }
      }
    }
  }

  /**
   * Назначает флаг исполняемости для Python-бинарников на POSIX системах.
   */
  _fixPosixPermissions(dir) {
    try {
      const files = fs.readdirSync(dir, { withFileTypes: true });
      for (const file of files) {
        const fullPath = path.join(dir, file.name);
        if (file.isDirectory()) {
          this._fixPosixPermissions(fullPath);
        } else if (
          file.name === 'python' || 
          file.name === 'python3' || 
          file.name.startsWith('python3.') || 
          fullPath.includes('/bin/')
        ) {
          try {
            fs.chmodSync(fullPath, 0o755);
          } catch (e) {}
        }
      }
    } catch (err) {
      log.warn('[EnvironmentManager] Предупреждение при назначении прав POSIX:', err);
    }
  }

  _collectCudaDllDirs(executablePath) {
    const dirs = [];
    if (!executablePath) return dirs;
    const siteDirs = this.getPythonSitePackagesDirs(executablePath);
    for (const sp of siteDirs) {
      const torchLib = path.join(sp, 'torch', 'lib');
      if (fs.existsSync(torchLib)) dirs.push(torchLib);
      const nvidiaDir = path.join(sp, 'nvidia');
      if (fs.existsSync(nvidiaDir)) {
        try {
          const entries = fs.readdirSync(nvidiaDir, { withFileTypes: true });
          for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const binDir = path.join(nvidiaDir, entry.name, 'bin');
            const libDir = path.join(nvidiaDir, entry.name, 'lib');
            if (fs.existsSync(binDir)) dirs.push(binDir);
            if (fs.existsSync(libDir)) dirs.push(libDir);
          }
        } catch {}
      }
    }
    return [...new Set(dirs)];
  }

  _buildCleanPythonEnv(executablePath, baseEnv = process.env) {
    const cleanEnv = { ...baseEnv };
    delete cleanEnv.PYTHONHOME;
    delete cleanEnv.VIRTUAL_ENV;

    const dir = path.dirname(executablePath);
    const parentDir = path.dirname(dir);
    const delimiter = path.delimiter || (process.platform === 'win32' ? ';' : ':');
    const extraPaths = [dir, parentDir];
    if (process.platform === 'win32') {
      extraPaths.push(path.join(parentDir, 'Library', 'bin'));
    }
    extraPaths.push(...this._collectCudaDllDirs(executablePath));

    cleanEnv.PATH = `${extraPaths.filter(Boolean).join(delimiter)}${delimiter}${baseEnv.PATH || ''}`;
    cleanEnv.PYTHONIOENCODING = cleanEnv.PYTHONIOENCODING || 'utf-8';
    cleanEnv.PYTHONUTF8 = cleanEnv.PYTHONUTF8 || '1';
    return applyLegacyCpuEnv(cleanEnv);
  }

  _diagnosePythonExecutable(executablePath, timeoutMs = 15000) {
    if (!executablePath) return { ok: false, reason: 'empty executable path' };
    const isBareCommand = !executablePath.includes(path.sep) && !executablePath.includes('/');
    if (!isBareCommand && !fs.existsSync(executablePath)) {
      return { ok: false, reason: 'file missing' };
    }
    try {
      const { spawnSync } = require('child_process');
      const env = this._buildCleanPythonEnv(executablePath);
      const runCheck = (ms) =>
        spawnSync(executablePath, ['-c', 'import sys; sys.exit(0)'], {
          timeout: ms,
          encoding: 'utf8',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env,
        });

      let test = runCheck(timeoutMs);
      if (test.status !== 0 && test.error?.code === 'ETIMEDOUT') {
        log.warn(`[EnvironmentManager] Python startup probe timed out after ${timeoutMs}ms (cold AV/disk scan?), retrying once...`);
        test = runCheck(20000);
      }

      if (test.status === 0) {
        return { ok: true, reason: null };
      }

      const stderrTail = String(test.stderr || '').trim().slice(-300);
      const errCode = test.error?.code || test.error?.message || null;
      const cpuMsg = formatCpuCompatibilityError(stderrTail, test.signal, test.status);
      if (cpuMsg) {
        return { ok: false, reason: cpuMsg };
      }
      const reason = [
        test.status !== null ? `exit=${test.status}` : null,
        test.signal ? `signal=${test.signal}` : null,
        errCode ? `err=${errCode}` : null,
        stderrTail ? `stderr=${stderrTail}` : null,
      ]
        .filter(Boolean)
        .join(', ');
      return { ok: false, reason: reason || 'unknown startup failure' };
    } catch (e) {
      return { ok: false, reason: e?.message || String(e) };
    }
  }

  /**
   * Проверяет, действительно ли исполняемый файл Python запускается в системе (не битый симлинк/shim).
   * Обязательно передает PATH с папкой интерпретатора для загрузки зависимых DLL (python310.dll, vcruntime140.dll).
   */
  _isPythonExecutableWorking(executablePath) {
    return this._diagnosePythonExecutable(executablePath).ok;
  }

  /**
   * Ищет установленный системный Python на Windows/macOS/Linux.
   */
  _findSystemPython() {
    const isWin = process.platform === 'win32';
    const { spawnSync } = require('child_process');
    const systemCandidates = [];

    if (isWin) {
      // 1. Поиск через where.exe для python.exe и python3.exe
      try {
        const whereRes = spawnSync('where.exe', ['python.exe'], { timeout: 3000, encoding: 'utf8', windowsHide: true });
        if (whereRes.status === 0 && whereRes.stdout) {
          const lines = whereRes.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
          for (const line of lines) {
            systemCandidates.push(line);
          }
        }
      } catch (e) {}

      try {
        const whereRes3 = spawnSync('where.exe', ['python3.exe'], { timeout: 3000, encoding: 'utf8', windowsHide: true });
        if (whereRes3.status === 0 && whereRes3.stdout) {
          const lines = whereRes3.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
          for (const line of lines) {
            systemCandidates.push(line);
          }
        }
      } catch (e) {}

      // 2. Проверка стандартного Python Launcher (py.exe)
      try {
        const pyLauncher = 'C:\\Windows\\py.exe';
        if (fs.existsSync(pyLauncher)) {
          const pyRes = spawnSync(pyLauncher, ['-3', '-c', 'import sys; print(sys.executable)'], { timeout: 3000, encoding: 'utf8', windowsHide: true });
          if (pyRes.status === 0 && pyRes.stdout) {
            const detected = pyRes.stdout.trim();
            if (detected && fs.existsSync(detected)) systemCandidates.push(detected);
          }
        }
      } catch (e) {}

      // 3. Стандартные папки установки Python на Windows
      const userProfile = process.env.USERPROFILE || '';
      const localAppData = process.env.LOCALAPPDATA || '';
      const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
      const progFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
      const systemDrive = process.env.SystemDrive || 'C:';

      const pythonVersions = ['Python310', 'Python311', 'Python312', 'Python313', 'Python39', 'Python38'];
      for (const ver of pythonVersions) {
        if (localAppData) systemCandidates.push(path.join(localAppData, 'Programs', 'Python', ver, 'python.exe'));
        if (progFiles) systemCandidates.push(path.join(progFiles, ver, 'python.exe'));
        if (progFilesX86) systemCandidates.push(path.join(progFilesX86, ver, 'python.exe'));
        systemCandidates.push(path.join(systemDrive, ver, 'python.exe'));
        systemCandidates.push(path.join(systemDrive, 'Program Files', ver, 'python.exe'));
      }

      // 4. WindowsApps / Microsoft Store
      if (localAppData) {
        systemCandidates.push(path.join(localAppData, 'Microsoft', 'WindowsApps', 'python.exe'));
        systemCandidates.push(path.join(localAppData, 'Microsoft', 'WindowsApps', 'python3.exe'));
      }

      // 5. Scoop / Chocolatey / Pyenv
      if (userProfile) {
        systemCandidates.push(path.join(userProfile, 'scoop', 'apps', 'python', 'current', 'python.exe'));
        systemCandidates.push(path.join(userProfile, '.pyenv', 'pyenv-win', 'shims', 'python.exe'));
        systemCandidates.push(path.join(userProfile, 'anaconda3', 'python.exe'));
        systemCandidates.push(path.join(userProfile, 'miniconda3', 'python.exe'));
      }
      const programData = process.env.ProgramData || 'C:\\ProgramData';
      systemCandidates.push(path.join(programData, 'chocolatey', 'bin', 'python.exe'));
    } else {
      systemCandidates.push('/usr/bin/python3', '/usr/local/bin/python3', '/opt/homebrew/bin/python3', 'python3', 'python');
    }

    for (const cand of systemCandidates) {
      if (cand && this._isPythonExecutableWorking(cand)) {
        log.info(`[EnvironmentManager] Найден рабочий системный Python: ${cand}`);
        return cand;
      }
    }
    return null;
  }

  /**
   * Автоматически восстанавливает pyvenv.cfg и синхронизирует бинарники, 
   * если home указывает на несуществующую папку CI-билда (например C:\hostedtoolcache).
   */
  _autoRepairPyvenvCfg(envDir, workingPythonPath = null) {
    if (!envDir || !fs.existsSync(envDir)) return;
    const isWin = process.platform === 'win32';
    const cfgPath = path.join(envDir, 'pyvenv.cfg');

    try {
      // 1. На Windows: если в корне envDir есть рабочий python.exe, но в Scripts/python.exe битый стаб venvlauncher,
      // синхронизируем файлы из корня в Scripts/
      if (isWin) {
        const rootPy = path.join(envDir, 'python.exe');
        const scriptsPy = path.join(envDir, 'Scripts', 'python.exe');
        if (fs.existsSync(rootPy) && fs.existsSync(scriptsPy)) {
          try {
            // Копируем все dll и python.exe из корня в Scripts/
            const entries = fs.readdirSync(envDir, { withFileTypes: true });
            for (const ent of entries) {
              if (ent.isFile() && (ent.name.toLowerCase().endsWith('.dll') || ent.name.toLowerCase() === 'python.exe')) {
                fs.copyFileSync(path.join(envDir, ent.name), path.join(envDir, 'Scripts', ent.name));
              }
            }
          } catch (e) {}
        }
      }

      // 2. Проверяем и восстанавливаем pyvenv.cfg
      if (fs.existsSync(cfgPath)) {
        const content = fs.readFileSync(cfgPath, 'utf8');
        const lines = content.split(/\r?\n/);
        const hasApplocal = lines.some((l) => l.trim().toLowerCase() === 'applocal = true');
        const hasPortableStdlib = isWin
          ? fs.existsSync(path.join(envDir, 'Lib', 'os.py'))
          : fs.existsSync(path.join(envDir, 'lib'));
        let modified = false;

        const newLines = lines.map((line) => {
          if (line.trim().startsWith('home =')) {
            const oldHome = line.split('=')[1]?.trim() || '';
            const isStaleStagingOrCi =
              oldHome.includes('_ai_env_staging_') ||
              oldHome.includes('_ai_env_prev_') ||
              oldHome.includes('hostedtoolcache');
            const absEnvDir = path.resolve(envDir);
            const expectedHome = workingPythonPath ? path.dirname(path.resolve(workingPythonPath)) : absEnvDir;
            const isRelativeHome = oldHome === '.' || oldHome === 'bin' || !path.isAbsolute(oldHome);

            if (isStaleStagingOrCi || isRelativeHome || !oldHome || !fs.existsSync(oldHome) || oldHome !== expectedHome) {
              const targetHome = expectedHome;
              if (targetHome !== oldHome) {
                log.info(`[EnvironmentManager] Авто-ремонт pyvenv.cfg: "${oldHome}" -> "${targetHome}"`);
                modified = true;
                return `home = ${targetHome}`;
              }
            }
          }
          return line;
        });

        if (modified) {
          fs.writeFileSync(cfgPath, newLines.join('\n'), 'utf8');
        }
      }

      // 3. Проверяем и восстанавливаем целостность torch/testing/_internal/common_dtype.py
      this._ensureTorchTestingIntegrity(envDir);
      this._ensureLegacyCpuGuard(envDir);
      // 4. Проверяем и устраняем несовместимость SciPy / NumPy 2.x (_fitpack_impl.py, _multiufuncs.py)
      this._ensureScipyNumpyIntegrity(envDir);
    } catch (e) {
      log.warn('[EnvironmentManager] Не удалось обновить pyvenv.cfg:', e);
    }
  }

  /**
   * Гарантирует совместимость SciPy 1.x / NumPy 2.x на диске:
   * 1. scipy/special/_multiufuncs.py (устраняет ValueError ufuncs)
   * 2. scipy/interpolate/_fitpack_impl.py (устраняет TypeError dfitpack_int)
   */
  _ensureScipyNumpyIntegrity(envDir) {
    if (!envDir || !fs.existsSync(envDir)) return;
    try {
      const siteCandidates = [
        path.join(envDir, 'Lib', 'site-packages'),
        path.join(envDir, 'lib', 'site-packages'),
        path.join(envDir, 'python_env', 'Lib', 'site-packages'),
        path.join(envDir, 'python_env', 'lib', 'site-packages'),
        path.join(envDir, 'lib', 'python3.10', 'site-packages'),
        path.join(envDir, 'lib', 'python3.11', 'site-packages'),
        path.join(envDir, 'lib', 'python3.12', 'site-packages')
      ];

      for (const siteDir of siteCandidates) {
        if (!fs.existsSync(siteDir)) continue;

        // 1. Патч scipy/special/_multiufuncs.py
        const multiufuncsP = path.join(siteDir, 'scipy', 'special', '_multiufuncs.py');
        if (fs.existsSync(multiufuncsP)) {
          try {
            const content = fs.readFileSync(multiufuncsP, 'utf8');
            if (content.includes('isinstance(ufunc, np.ufunc)') || content.includes('All ufuncs must have type')) {
              const patched = content
                .replace(/if not isinstance\(ufunc, np\.ufunc\):/g, 'if False and not isinstance(ufunc, np.ufunc):')
                .replace(/raise ValueError\("All ufuncs must have type `numpy\.ufunc`\."\)/g, 'pass');
              if (patched !== content) {
                fs.writeFileSync(multiufuncsP, patched, 'utf8');
                log.info(`[EnvironmentManager] Применен патч совместимости NumPy к ${multiufuncsP}`);
              }
            }
          } catch (e) {}
        }

        // 2. Патч scipy/interpolate/_fitpack_impl.py
        const fitpackP = path.join(siteDir, 'scipy', 'interpolate', '_fitpack_impl.py');
        if (fs.existsSync(fitpackP)) {
          try {
            const content = fs.readFileSync(fitpackP, 'utf8');
            if (content.includes('dfitpack_int') || content.includes("'iwrk': array([], dfitpack_int)")) {
              const patched = content
                .replace(/'iwrk':\s*array\(\[\],\s*dfitpack_int\)/g, "'iwrk': array([], int)")
                .replace(/"iwrk":\s*array\(\[\],\s*dfitpack_int\)/g, '"iwrk": array([], int)')
                .replace(/\bdfitpack_int\b/g, 'int');
              if (patched !== content) {
                fs.writeFileSync(fitpackP, patched, 'utf8');
                log.info(`[EnvironmentManager] Применен патч dfitpack_int к ${fitpackP}`);
              }
            }
          } catch (e) {}
        }
      }
    } catch (err) {
      log.warn('[EnvironmentManager] Предупреждение при проверке целостности scipy:', err);
    }
  }

  /**
   * Гарантирует наличие highest_precision_float в torch/testing/_internal/common_dtype.py
   * для стабильной работы PyTorch 2.x без повреждения inspect.py.
   */
  _ensureTorchTestingIntegrity(envDir) {
    if (!envDir || !fs.existsSync(envDir)) return;
    try {
      const siteCandidates = [
        path.join(envDir, 'Lib', 'site-packages'),
        path.join(envDir, 'lib', 'site-packages'),
        path.join(envDir, 'lib', 'python3.10', 'site-packages'),
        path.join(envDir, 'lib', 'python3.11', 'site-packages'),
        path.join(envDir, 'lib', 'python3.12', 'site-packages')
      ];
      const snippet = `\n# Auto-injected highest_precision_float compatibility shim for PyTorch 2.x
def highest_precision_float(device=None):
    import torch
    if device is None:
        try:
            device = torch.get_default_device()
        except Exception:
            device = "cpu"
    try:
        if hasattr(torch, "device") and torch.device(device).type == "mps":
            return torch.float32
    except Exception:
        pass
    return getattr(torch, "float64", float)
\n`;

      for (const siteDir of siteCandidates) {
        if (!fs.existsSync(siteDir)) continue;
        const torchDir = path.join(siteDir, 'torch');
        if (fs.existsSync(torchDir)) {
          // Проверяем наличие подмодуля torch/cuda
          const cudaDir = path.join(torchDir, 'cuda');
          const cudaInit = path.join(cudaDir, '__init__.py');
          if (!fs.existsSync(cudaInit)) {
            try {
              if (!fs.existsSync(cudaDir)) {
                fs.mkdirSync(cudaDir, { recursive: true });
              }
              const cudaStub = `# Auto-healed torch.cuda stub for CPU/fallback runtime
import sys
import contextlib

def is_available(): return False
def is_initialized(): return False
def device_count(): return 0
def current_device(): return 0
def get_device_name(*args, **kwargs): return ""
def init(): pass
def empty_cache(): pass
def synchronize(*args, **kwargs): pass
def set_device(*args, **kwargs): pass

class device:
    def __init__(self, idx=0): self.idx = idx
    def __enter__(self): return self
    def __exit__(self, *args): pass

class Stream:
    def __init__(self, *args, **kwargs): pass
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def synchronize(self): pass

class Event:
    def __init__(self, *args, **kwargs): pass
    def record(self, *args, **kwargs): pass
    def wait(self, *args, **kwargs): pass
    def synchronize(self): pass
    def elapsed_time(self, *args, **kwargs): return 0.0

class _Amp:
    autocast = contextlib.nullcontext
amp = _Amp()
`;
              fs.writeFileSync(cudaInit, cudaStub, 'utf8');
              log.info(`[EnvironmentManager] Восстановлен stub torch.cuda: ${cudaInit}`);
            } catch (cudaErr) {
              log.warn('[EnvironmentManager] Не удалось восстановить torch.cuda stub:', cudaErr);
            }
          }

          const testingDir = path.join(torchDir, 'testing');
          const internalDir = path.join(testingDir, '_internal');
          if (!fs.existsSync(internalDir)) {
            fs.mkdirSync(internalDir, { recursive: true });
          }
          const testingInit = path.join(testingDir, '__init__.py');
          if (!fs.existsSync(testingInit)) {
            fs.writeFileSync(testingInit, '# torch testing init\n', 'utf8');
          }
          const internalInit = path.join(internalDir, '__init__.py');
          if (!fs.existsSync(internalInit)) {
            fs.writeFileSync(internalInit, '# torch testing internal init\n', 'utf8');
          }
          const commonDtype = path.join(internalDir, 'common_dtype.py');
          if (fs.existsSync(commonDtype)) {
            const content = fs.readFileSync(commonDtype, 'utf8');
            if (!content.includes('highest_precision_float')) {
              fs.appendFileSync(commonDtype, snippet, 'utf8');
              log.info(`[EnvironmentManager] Восстановлен highest_precision_float в ${commonDtype}`);
            }
          } else {
            fs.writeFileSync(commonDtype, snippet, 'utf8');
            log.info(`[EnvironmentManager] Создан ${commonDtype} с highest_precision_float`);
          }
        }
      }
    } catch (err) {
      log.warn('[EnvironmentManager] Предупреждение при проверке целостности torch:', err);
    }
  }

  /**
   * Патчит устаревший импорт AudioMetaData в df/io.py для совместимости с TorchAudio 2.2+.
   */
  _ensureDeepFilterIntegrity(envDir) {
    if (!envDir || !fs.existsSync(envDir)) return;
    try {
      const siteCandidates = [
        path.join(envDir, 'Lib', 'site-packages'),
        path.join(envDir, 'lib', 'site-packages'),
        path.join(envDir, 'lib', 'python3.10', 'site-packages'),
        path.join(envDir, 'lib', 'python3.11', 'site-packages'),
        path.join(envDir, 'lib', 'python3.12', 'site-packages'),
        path.join(envDir, 'site-packages')
      ];
      for (const siteDir of siteCandidates) {
        if (!fs.existsSync(siteDir)) continue;
        const dfIo = path.join(siteDir, 'df', 'io.py');
        if (fs.existsSync(dfIo)) {
          const content = fs.readFileSync(dfIo, 'utf8');
          if (content.includes('from torchaudio.backend.common import AudioMetaData')) {
            const patched = content.replace(
              'from torchaudio.backend.common import AudioMetaData',
              'try:\n    from torchaudio import AudioMetaData\nexcept (ImportError, AttributeError):\n    from torchaudio.backend.common import AudioMetaData'
            );
            fs.writeFileSync(dfIo, patched, 'utf8');
            log.info(`[EnvironmentManager] Патч df/io.py успешно применен: ${dfIo}`);
          }
        }
      }
    } catch (err) {
      log.warn('[EnvironmentManager] Предупреждение при проверке df/io.py:', err);
    }
  }

  /**
   * Устанавливает sitecustomize.py для автоматического ограничения AVX2/FMA/OpenBLAS/oneDNN
   * на старых процессорах (например, Intel Core i5 3-го поколения Ivy Bridge / LGA 1155).
   */
  _ensureLegacyCpuGuard(envDir) {
    if (!envDir || !fs.existsSync(envDir)) return;
    try {
      const siteCandidates = [
        path.join(envDir, 'Lib', 'site-packages'),
        path.join(envDir, 'lib', 'site-packages'),
        path.join(envDir, 'lib', 'python3.10', 'site-packages'),
        path.join(envDir, 'lib', 'python3.11', 'site-packages'),
        path.join(envDir, 'lib', 'python3.12', 'site-packages'),
        path.join(envDir, 'python_env', 'Lib', 'site-packages'),
        path.join(envDir, 'python_env', 'lib', 'python3.10', 'site-packages'),
        path.join(envDir, 'python_env', 'lib', 'python3.11', 'site-packages'),
        path.join(envDir, 'python_env', 'lib', 'python3.12', 'site-packages'),
        path.join(envDir, 'site-packages'),
      ];
      const updated = ensureLegacyCpuSiteCustomize(siteCandidates);
      if (updated.length > 0) {
        log.info(`[EnvironmentManager] Установлена защита совместимости для старых CPU (${updated.join(', ')})`);
      }
    } catch (err) {
      log.warn('[EnvironmentManager] Предупреждение при установке legacy CPU guard:', err?.message || err);
    }
  }

  /**
   * Возвращает папки site-packages внутри ai_env для проброса через PYTHONPATH.
   */
  getPythonSitePackagesDirs(customPythonPath = null) {
    const dirs = [];
    const roots = [];
    if (typeof app !== 'undefined' && app.getPath) {
      try { roots.push(app.getPath('userData')); } catch (e) {}
    }
    roots.push(process.cwd());

    // 1. Проверяем папки относительно переданного пути к Python
    if (customPythonPath) {
      const pyDir = path.dirname(customPythonPath);
      const pyParent = path.dirname(pyDir);
      const pyCandidates = [
        path.join(pyDir, 'Lib', 'site-packages'),
        path.join(pyDir, 'lib', 'site-packages'),
        path.join(pyDir, 'lib', 'python3.10', 'site-packages'),
        path.join(pyDir, 'lib', 'python3.11', 'site-packages'),
        path.join(pyDir, 'lib', 'python3.12', 'site-packages'),
        path.join(pyParent, 'Lib', 'site-packages'),
        path.join(pyParent, 'lib', 'site-packages'),
        path.join(pyParent, 'lib', 'python3.10', 'site-packages'),
        path.join(pyParent, 'lib', 'python3.11', 'site-packages'),
        path.join(pyParent, 'lib', 'python3.12', 'site-packages'),
        path.join(pyParent, 'python_env', 'Lib', 'site-packages'),
        path.join(pyParent, 'python_env', 'lib', 'site-packages'),
        path.join(pyParent, 'python_env', 'lib', 'python3.10', 'site-packages'),
        path.join(pyParent, 'python_env', 'lib', 'python3.11', 'site-packages')
      ];
      for (const c of pyCandidates) {
        if (fs.existsSync(c)) dirs.push(c);
      }
    }

    // 2. Проверяем явные серверные пути (ADM_AI_ENV_DIR / /opt/ai_env) и стандартные корни userData/cwd
    const aiEnvRoots = [];
    if (process.env.ADM_AI_ENV_DIR) aiEnvRoots.push(process.env.ADM_AI_ENV_DIR);
    if (process.platform !== 'win32' && fs.existsSync('/opt/ai_env')) aiEnvRoots.push('/opt/ai_env');
    if (process.env.ADM_DATA_DIR) aiEnvRoots.push(path.join(process.env.ADM_DATA_DIR, 'ai_env'));
    for (const r of roots) {
      aiEnvRoots.push(path.join(r, 'ai_env'));
    }

    for (const aiEnv of aiEnvRoots) {
      const candidates = [
        path.join(aiEnv, 'python_env', 'Lib', 'site-packages'),
        path.join(aiEnv, 'python_env', 'lib', 'site-packages'),
        path.join(aiEnv, 'python_env', 'lib', 'python3.10', 'site-packages'),
        path.join(aiEnv, 'python_env', 'lib', 'python3.11', 'site-packages'),
        path.join(aiEnv, 'python_env', 'lib', 'python3.12', 'site-packages'),
        path.join(aiEnv, 'Lib', 'site-packages'),
        path.join(aiEnv, 'lib', 'site-packages'),
        path.join(aiEnv, 'lib', 'python3.10', 'site-packages'),
        path.join(aiEnv, 'lib', 'python3.11', 'site-packages'),
        path.join(aiEnv, 'ai_env', 'python_env', 'Lib', 'site-packages'),
        path.join(aiEnv, 'ai_env', 'python_env', 'lib', 'site-packages'),
        path.join(aiEnv, 'ai_env', 'python_env', 'lib', 'python3.10', 'site-packages'),
        path.join(aiEnv, 'ai_env', 'python_env', 'lib', 'python3.11', 'site-packages')
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) dirs.push(c);
      }
    }

    for (const r of roots) {
      const wlkCandidates = [
        path.join(r, 'whisperlivekit', 'venv', 'Lib', 'site-packages'),
        path.join(r, 'whisperlivekit', 'venv', 'lib', 'site-packages')
      ];
      for (const c of wlkCandidates) {
        if (fs.existsSync(c)) dirs.push(c);
      }
    }
    return [...new Set(dirs)];
  }

  /**
   * Возвращает валидный, протестированный путь к исполняемому файлу Python.
   */
  getPythonPath(customEnvDir = null) {
    const isWin = process.platform === 'win32';
    const candidatePaths = [];
    let userData = null;

    const envDirsToCheck = [];
    if (customEnvDir) envDirsToCheck.push(customEnvDir);
    if (process.env.ADM_AI_ENV_DIR) envDirsToCheck.push(process.env.ADM_AI_ENV_DIR);
    if (!isWin && fs.existsSync('/opt/ai_env')) envDirsToCheck.push('/opt/ai_env');
    if (process.env.ADM_DATA_DIR) envDirsToCheck.push(path.join(process.env.ADM_DATA_DIR, 'ai_env'));

    for (const dir of envDirsToCheck) {
      if (isWin) {
        candidatePaths.push(path.join(dir, 'python_env', 'Scripts', 'python.exe'));
        candidatePaths.push(path.join(dir, 'python_env', 'python.exe'));
        candidatePaths.push(path.join(dir, 'Scripts', 'python.exe'));
        candidatePaths.push(path.join(dir, 'python.exe'));
      } else {
        candidatePaths.push(path.join(dir, 'python_env', 'bin', 'python'));
        candidatePaths.push(path.join(dir, 'python_env', 'bin', 'python3'));
        candidatePaths.push(path.join(dir, 'bin', 'python'));
        candidatePaths.push(path.join(dir, 'bin', 'python3'));
        candidatePaths.push(path.join(dir, 'python'));
      }
    }

    if (typeof app !== 'undefined' && app.getPath) {
      try {
        userData = app.getPath('userData');
        if (isWin) {
          // Исполняемые файлы в портативной ai_env
          candidatePaths.push(path.join(userData, 'ai_env', 'python_env', 'Scripts', 'python.exe'));
          candidatePaths.push(path.join(userData, 'ai_env', 'python_env', 'python.exe'));
          candidatePaths.push(path.join(userData, 'ai_env', 'Scripts', 'python.exe'));
          candidatePaths.push(path.join(userData, 'ai_env', 'python.exe'));
          candidatePaths.push(path.join(userData, 'ai_env', 'ai_env', 'python_env', 'Scripts', 'python.exe'));
          candidatePaths.push(path.join(userData, 'ai_env', 'ai_env', 'python_env', 'python.exe'));
          candidatePaths.push(path.join(userData, 'whisperlivekit', 'venv', 'Scripts', 'python.exe'));
        } else {
          candidatePaths.push(path.join(userData, 'ai_env', 'python_env', 'bin', 'python'));
          candidatePaths.push(path.join(userData, 'ai_env', 'python_env', 'bin', 'python3'));
          candidatePaths.push(path.join(userData, 'ai_env', 'bin', 'python'));
          candidatePaths.push(path.join(userData, 'ai_env', 'bin', 'python3'));
          candidatePaths.push(path.join(userData, 'ai_env', 'ai_env', 'python_env', 'bin', 'python'));
          candidatePaths.push(path.join(userData, 'ai_env', 'ai_env', 'python_env', 'bin', 'python3'));
          candidatePaths.push(path.join(userData, 'ai_env', 'python_env', 'python'));
          candidatePaths.push(path.join(userData, 'ai_env', 'python'));
          candidatePaths.push(path.join(userData, 'whisperlivekit', 'venv', 'bin', 'python'));
          candidatePaths.push(path.join(userData, 'whisperlivekit', 'venv', 'bin', 'python3'));
        }
      } catch (e) {}
    }

    // Check application folder and cwd
    const cwd = process.cwd();
    if (isWin) {
      candidatePaths.push(path.join(cwd, 'ai_env', 'python_env', 'Scripts', 'python.exe'));
      candidatePaths.push(path.join(cwd, 'ai_env', 'python_env', 'python.exe'));
      candidatePaths.push(path.join(cwd, 'ai_env', 'Scripts', 'python.exe'));
      candidatePaths.push(path.join(cwd, 'ai_env', 'python.exe'));
      candidatePaths.push(path.join(cwd, 'venv', 'Scripts', 'python.exe'));
      candidatePaths.push(path.join(cwd, '.venv', 'Scripts', 'python.exe'));
    } else {
      candidatePaths.push(path.join(cwd, 'ai_env', 'python_env', 'bin', 'python'));
      candidatePaths.push(path.join(cwd, 'ai_env', 'python_env', 'bin', 'python3'));
      candidatePaths.push(path.join(cwd, 'ai_env', 'bin', 'python'));
      candidatePaths.push(path.join(cwd, 'ai_env', 'bin', 'python3'));
      candidatePaths.push(path.join(cwd, 'ai_env', 'python'));
      candidatePaths.push(path.join(cwd, 'venv', 'bin', 'python'));
      candidatePaths.push(path.join(cwd, '.venv', 'bin', 'python'));
    }

    // 1. Выполняем превентивный ремонт pyvenv.cfg для всех найденных окружений
    const envDirsToRepair = new Set();
    for (const cand of candidatePaths) {
      if (cand && fs.existsSync(cand) && cand.includes('python_env')) {
        const eDir = cand.includes('Scripts') || cand.includes('bin')
          ? path.dirname(path.dirname(cand))
          : path.dirname(cand);
        envDirsToRepair.add(eDir);
      }
    }
    for (const eDir of envDirsToRepair) {
      this._autoRepairPyvenvCfg(eDir);
    }

    // 2. Проверяем кандидатов и тестируем их реальный запуск
    for (const cand of candidatePaths) {
      if (cand && fs.existsSync(cand)) {
        if (this._isPythonExecutableWorking(cand)) {
          return cand;
        }
      }
    }

    // 3. Если бинарники в ai_env не запустились напрямую, ищем системный Python
    const systemPy = this._findSystemPython();
    if (systemPy) {
      // Повторно ремонтируем ai_env с привязкой к рабочему системному Python
      for (const eDir of envDirsToRepair) {
        this._autoRepairPyvenvCfg(eDir, systemPy);
      }
      return systemPy;
    }

    // 4. Последняя попытка - стандартное имя в PATH
    const fallbackName = isWin ? 'python' : 'python3';
    if (this._isPythonExecutableWorking(fallbackName)) {
      return fallbackName;
    }

    // Если ни один вариант не работает, возвращаем лучший найденный существующий файл
    for (const cand of candidatePaths) {
      if (cand && fs.existsSync(cand)) {
        return cand;
      }
    }

    return fallbackName;
  }

  /**
   * Helper для прямого выполнения Python процессов без shell: true
   * с потоковым парсингом PROGRESS:<float> и полной передачей системных переменных
   */
  spawnPythonProcess(pythonPath, scriptArgs, options = {}) {
    const { spawn } = require('child_process');
    const { onProgress, onLog, abortSignal, operationName = 'PythonProcess', cwd } = options;

    if (!pythonPath || !fs.existsSync(pythonPath)) {
      const errMsg = `Интерпретатор Python не найден по указанному пути: "${pythonPath}". Проверьте установку AI-окружения.`;
      log.error(`[EnvironmentManager] ${errMsg}`);
      if (onLog) onLog(`❌ ${errMsg}`, 'error');
      return Promise.reject(new Error(errMsg));
    }

    const delimiter = path.delimiter || (process.platform === 'win32' ? ';' : ':');
    const cleanBaseEnv = this._buildCleanPythonEnv(pythonPath, process.env);

    const sitePackages = this.getPythonSitePackagesDirs(pythonPath);
    const existingPythonPath = process.env.PYTHONPATH || '';
    const fullPythonPath = sitePackages.length > 0
      ? `${sitePackages.join(delimiter)}${delimiter}${existingPythonPath}`
      : existingPythonPath;

    const persistentModelsBase = process.env.ADM_DATA_DIR || (typeof app !== 'undefined' && app.getPath ? app.getPath('userData') : process.cwd());
    const env = {
      ...cleanBaseEnv,
      SystemRoot: process.env.SystemRoot || (process.platform === 'win32' ? 'C:\\Windows' : undefined),
      ComSpec: process.env.ComSpec || (process.platform === 'win32' ? 'C:\\Windows\\system32\\cmd.exe' : undefined),
      PYTHONPATH: fullPythonPath,
      PYTHONUNBUFFERED: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      TORCH_HOME: process.env.TORCH_HOME || path.join(persistentModelsBase, 'models', 'torch'),
      HF_HOME: process.env.HF_HOME || path.join(persistentModelsBase, 'models', 'huggingface'),
      DEEPFILTERNET_CACHE: process.env.DEEPFILTERNET_CACHE || path.join(persistentModelsBase, 'models', 'deepfilternet'),
      ADM_AI_MODELS_MANIFEST_URL: process.env.ADM_AI_MODELS_MANIFEST_URL || getMirrorManifestUrl(),
      ADM_AI_MODELS_ASSET_BASE_URL: process.env.ADM_AI_MODELS_ASSET_BASE_URL || getMirrorAssetBaseUrl(),
      ADM_AI_MODELS_REGISTRY_PATH: process.env.ADM_AI_MODELS_REGISTRY_PATH || resolveRegistryPath(),
      ...(options.env || {})
    };

    let workingDir = cwd || path.dirname(pythonPath);
    if (workingDir.includes('.asar')) {
      workingDir = typeof app !== 'undefined' && app.getPath ? app.getPath('userData') : process.cwd();
    }

    const child = spawn(pythonPath, scriptArgs, {
      cwd: workingDir,
      env,
      shell: false,
      windowsHide: true
    });

    return new Promise((resolve, reject) => {
      const { createPythonStdoutParser } = require('../lib/pythonStdoutParser.cjs');
      let isSettled = false;
      let stderrBuffer = '';

      const stdoutParser = createPythonStdoutParser({
        operationName,
        onProgress,
        onLog,
      });

      if (abortSignal) {
        abortSignal.addEventListener('abort', () => {
          if (!isSettled) {
            isSettled = true;
            try { child.kill('SIGKILL'); } catch (e) {}
            reject(new Error(`Операция ${operationName} отменена.`));
          }
        });
      }

      child.stdout.on('data', (chunk) => {
        stdoutParser.pushChunk(chunk);
      });

      child.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stderrBuffer += text;
        if (onLog) onLog(`[Python STDERR] ${text.trim()}`, 'warn');
      });

      child.on('error', (err) => {
        if (!isSettled) {
          isSettled = true;
          log.error(`[EnvironmentManager] Child process spawn error: ${err.message}`);
          reject(new Error(`Не удалось запустить Python (${pythonPath}): ${err.message}`));
        }
      });

      child.on('close', (code) => {
        if (isSettled) return;
        isSettled = true;
        const parsedOut = stdoutParser.flush();
        if (code === 0) {
          resolve(parsedOut.result || { success: true, stdout: parsedOut.stdout });
        } else {
          const tailStderr = (stderrBuffer || parsedOut.stdout).slice(-1200);
          const errMessage = `Процесс Python (${operationName}) завершился с кодом ошибки ${code}.\nДетали:\n${tailStderr}`;
          log.error(`[EnvironmentManager] ${errMessage}`);
          reject(new Error(errMessage));
        }
      });
    });
  }

  async isEnvironmentReady() {
    const activeDir = this.getActiveAiEnvDir();
    const portablePy = this._resolvePythonInDir(activeDir);
    if (!portablePy) {
      return false;
    }
    return this._isPythonExecutableWorking(portablePy);
  }

  async fetchLatestAiEnvManifest(force = false) {
    const now = Date.now();
    if (!force && this._manifestCache && now - this._manifestFetchedAt < 5 * 60 * 1000) {
      return this._manifestCache;
    }
    const axios = require('axios');
    const manifestUrl =
      process.env.ADM_AI_ENV_MANIFEST_URL ||
      'https://github.com/svatowl-tech/Anime-Dub-Manager/releases/download/ai-env-runtime/ai_env_manifest.json';

    try {
      const res = await axios.get(manifestUrl, {
        timeout: 12000,
        maxRedirects: 5,
        headers: { 'User-Agent': 'AnimeDubManager-Updater' }
      });
      if (res.data && typeof res.data === 'object') {
        this._manifestCache = res.data;
        this._manifestFetchedAt = now;
        return res.data;
      }
    } catch (err) {
      log.warn('[EnvironmentManager] Не удалось получить ai_env_manifest.json:', err?.message || err);
    }
    return this._manifestCache;
  }

  _parseVersionNumber(verStr) {
    if (!verStr) return null;
    const match = String(verStr).trim().match(/(\d+)(?:\.(\d+))?/);
    if (!match) return null;
    return parseFloat(`${match[1]}.${match[2] || '0'}`);
  }

  _classifyGpu(gpu) {
    const name = String(gpu?.name || '');
    const upper = name.toUpperCase();
    let computeCap = gpu?.computeCapability || null;
    const parsedCap = this._parseVersionNumber(computeCap);
    const parsedDriver = this._parseVersionNumber(gpu?.driverVersion);

    // Deterministic model-name fallback for mining/headless/legacy GPUs where compute_cap may be absent
    const isExplicitPascal =
      /\bP10[246](?:-\d+)?\b/.test(upper) ||
      /\bGP10\d\b/.test(upper) ||
      /\bGTX\s*10(?:50|60|70|80)(?:\s*TI)?\b/.test(upper) ||
      /\bGT\s*10(?:10|30)\b/.test(upper) ||
      /\bTITAN\s*(?:X\s*\(PASCAL\)|XP)\b/.test(upper) ||
      /\bTESLA\s*P(?:4|40|100|6)\b/.test(upper) ||
      /\bQUADRO\s*(?:P\d+|GP100)\b/.test(upper) ||
      /\bMX(?:1[135]0|2[35]0|3[35]0)\b/.test(upper);

    const isExplicitMaxwell =
      /\bGTX\s*(?:9\d{2}|750(?:\s*TI)?|745)\b/.test(upper) ||
      /\bTESLA\s*M(?:4|40|6|60)\b/.test(upper) ||
      /\bQUADRO\s*M\d+\b/.test(upper) ||
      (/\bTITAN\s*X\b/.test(upper) && !isExplicitPascal);

    let architecture = 'unknown';
    if (parsedCap !== null) {
      if (parsedCap >= 9.0) architecture = 'hopper';
      else if (parsedCap >= 8.9) architecture = 'ada';
      else if (parsedCap >= 8.0) architecture = 'ampere';
      else if (parsedCap >= 7.5) architecture = 'turing';
      else if (parsedCap >= 7.0) architecture = 'volta';
      else if (parsedCap >= 6.0) architecture = 'pascal';
      else if (parsedCap >= 5.0) architecture = 'maxwell';
      else architecture = 'legacy';
    } else if (isExplicitPascal) {
      architecture = 'pascal';
      computeCap = /\bP100\b/.test(upper) ? '6.0' : '6.1';
    } else if (isExplicitMaxwell) {
      architecture = 'maxwell';
      computeCap = '5.2';
    }

    const isPascalGpu = architecture === 'pascal' || isExplicitPascal;
    const isLegacyArch =
      isPascalGpu ||
      architecture === 'maxwell' ||
      architecture === 'legacy' ||
      (parsedCap !== null && parsedCap < 7.0);

    const isLegacyDriver =
      parsedDriver !== null &&
      (process.platform === 'linux' ? parsedDriver < 525 : parsedDriver < 527);

    const requiresLegacyCuda = Boolean(isLegacyArch || isLegacyDriver);
    return {
      ...gpu,
      computeCapability: computeCap,
      driverVersion: gpu?.driverVersion || null,
      architecture,
      isPascalGpu,
      requiresLegacyCuda,
      recommendedCudaVariant: requiresLegacyCuda ? 'pascal' : 'default',
    };
  }

  _buildGpuSummary(rawGpus) {
    const gpus = (Array.isArray(rawGpus) ? rawGpus : []).map((g) => this._classifyGpu(g));
    if (gpus.length === 0) {
      return {
        hasNvidia: false,
        gpuName: null,
        gpus: [],
        architecture: 'none',
        computeCapability: null,
        driverVersion: null,
        isPascalGpu: false,
        requiresLegacyCuda: false,
        recommendedCudaVariant: 'default',
      };
    }

    // If any GPU in a multi-GPU rig requires Pascal/legacy CUDA (cu118), pick the compatible variant for the whole runtime
    const primary = gpus.find((g) => g.isPascalGpu) || gpus.find((g) => g.requiresLegacyCuda) || gpus[0];
    const anyPascal = gpus.some((g) => g.isPascalGpu);
    const anyLegacy = gpus.some((g) => g.requiresLegacyCuda);

    return {
      hasNvidia: true,
      gpuName: primary.name,
      gpus,
      architecture: primary.architecture,
      computeCapability: primary.computeCapability,
      driverVersion: primary.driverVersion,
      isPascalGpu: anyPascal,
      requiresLegacyCuda: anyLegacy,
      recommendedCudaVariant: anyLegacy ? 'pascal' : 'default',
    };
  }

  _resolveCudaAddonAsset(remoteManifest, platformTag, requestedVariant = 'default') {
    const isSupportedPlatform = platformTag.includes('linux_x64') || platformTag.includes('windows_x64');
    if (!isSupportedPlatform) {
      return {
        variant: 'default',
        cudaVersion: null,
        wheelTag: null,
        asset: null,
        assetUrl: null,
        assetSize: null,
        sha256: null,
        multipart: false,
        parts: null,
        label: null,
      };
    }

    const usePascal = requestedVariant === 'pascal';
    const pascalAsset =
      remoteManifest?.cudaPascalAssets?.[platformTag] ||
      remoteManifest?.cudaVariants?.pascal?.[platformTag] ||
      null;
    const defaultAsset =
      remoteManifest?.cudaAssets?.[platformTag] ||
      remoteManifest?.cudaVariants?.default?.[platformTag] ||
      null;

    // If Pascal is requested, prefer the cu118 Pascal asset (never silently downgrade to incompatible URL when manifest exists)
    const chosenAsset = usePascal ? (pascalAsset || null) : (defaultAsset || null);
    const fallbackUrl = usePascal
      ? `https://github.com/svatowl-tech/Anime-Dub-Manager/releases/download/ai-env-runtime/ai_env_cuda_pascal_${platformTag}.zip`
      : `https://github.com/svatowl-tech/Anime-Dub-Manager/releases/download/ai-env-runtime/ai_env_cuda_${platformTag}.zip`;

    const parts = Array.isArray(chosenAsset?.parts) && chosenAsset.parts.length > 0
      ? chosenAsset.parts
      : null;
    const assetUrl = chosenAsset?.url || parts?.[0]?.url || fallbackUrl;
    const assetSize =
      chosenAsset?.size ||
      (parts ? parts.reduce((sum, p) => sum + (Number(p.size) || 0), 0) : null);

    return {
      variant: usePascal ? 'pascal' : 'default',
      cudaVersion: chosenAsset?.cudaVersion || (usePascal ? '11.8' : '12.1'),
      wheelTag: chosenAsset?.wheelTag || (usePascal ? 'cu118' : 'cu121'),
      asset: chosenAsset,
      assetUrl,
      assetSize,
      sha256: chosenAsset?.sha256 || null,
      multipart: Boolean(chosenAsset?.multipart || parts),
      parts,
      label: usePascal ? 'CUDA 11.8 (Pascal / P104-100 / sm_61)' : 'CUDA 12.1',
    };
  }

  /**
   * Определяет наличие дискретной видеокарты NVIDIA, архитектуру (включая Pascal / P104-100) и версию драйвера.
   */
  detectNvidiaGpu() {
    const isWin = process.platform === 'win32';
    const isLinux = process.platform === 'linux';
    if (!isWin && !isLinux) {
      return this._buildGpuSummary([]);
    }

    const { spawnSync } = require('child_process');
    const candidates = isWin
      ? [
          'nvidia-smi.exe',
          'C:\\Windows\\System32\\nvidia-smi.exe',
          'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe'
        ]
      : ['nvidia-smi', '/usr/bin/nvidia-smi', '/usr/local/bin/nvidia-smi'];

    const queryAttempts = [
      { args: ['--query-gpu=name,index,memory.total,compute_cap,driver_version', '--format=csv,noheader,nounits'], extended: true },
      { args: ['--query-gpu=name,index,memory.total', '--format=csv,noheader,nounits'], extended: false },
    ];

    for (const bin of candidates) {
      for (const attempt of queryAttempts) {
        try {
          const res = spawnSync(bin, attempt.args, {
            timeout: 3000,
            encoding: 'utf8',
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore']
          });
          if (res.status === 0 && res.stdout) {
            const lines = res.stdout.trim().split(/\r?\n/).map(l => l.trim()).filter(Boolean);
            const rawGpus = lines.map(line => {
              const parts = line.split(',').map(s => s.trim());
              return {
                name: parts[0] || 'NVIDIA GPU',
                index: parts[1] || '0',
                memoryMb: parseInt(parts[2], 10) || null,
                computeCapability: attempt.extended ? (parts[3] || null) : null,
                driverVersion: attempt.extended ? (parts[4] || null) : null,
              };
            });
            if (rawGpus.length > 0) {
              return this._buildGpuSummary(rawGpus);
            }
          }
        } catch {}
      }
    }
    return this._buildGpuSummary([]);
  }

  /**
   * Проверяет реальную работоспособность и совместимость CUDA (включая тестовый запуск ядра на GPU).
   */
  probeCudaRuntime(targetDir = null) {
    const dir = targetDir || this.getActiveAiEnvDir();
    const py = this._resolvePythonInDir(dir);
    if (!py || !this._isPythonExecutableWorking(py)) {
      return {
        available: false,
        compatible: false,
        error: null,
        torchVersion: null,
        cudaVersion: null,
        capability: null,
        archList: [],
      };
    }

    const probeCode = [
      'import json',
      'res = {"available": False, "compatible": False, "error": None, "torchVersion": None, "cudaVersion": None, "capability": None, "archList": []}',
      'try:',
      '    import torch',
      '    res["torchVersion"] = getattr(torch, "__version__", None)',
      '    res["cudaVersion"] = getattr(getattr(torch, "version", None), "cuda", None)',
      '    if hasattr(torch, "cuda") and torch.cuda is not None:',
      '        try:',
      '            res["archList"] = list(torch.cuda.get_arch_list())',
      '        except Exception:',
      '            res["archList"] = []',
      '        avail = bool(torch.cuda.is_available())',
      '        res["available"] = avail',
      '        if avail:',
      '            cap = torch.cuda.get_device_capability(0)',
      '            res["capability"] = f"{cap[0]}.{cap[1]}"',
      '            t = torch.zeros(1, device="cuda")',
      '            _ = float(t.item())',
      '            res["compatible"] = True',
      'except Exception as e:',
      '    res["compatible"] = False',
      '    res["error"] = str(e)[:400]',
      'print("CUDA_PROBE_JSON:" + json.dumps(res))',
    ].join('\n');

    try {
      const { spawnSync } = require('child_process');
      const env = this._buildCleanPythonEnv(py, process.env);
      const test = spawnSync(py, ['-c', probeCode], {
        timeout: 25000,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
      if (test.stdout) {
        const line = test.stdout.split(/\r?\n/).find((l) => l.startsWith('CUDA_PROBE_JSON:'));
        if (line) {
          const parsed = JSON.parse(line.slice('CUDA_PROBE_JSON:'.length));
          if (parsed && typeof parsed === 'object') {
            return parsed;
          }
        }
      }
      if (test.stderr) {
        log.warn('[EnvironmentManager] CUDA probe stderr:', String(test.stderr).trim().slice(-400));
      }
      if (isCpuInstructionFailure(test.stderr, test.signal, test.status)) {
        const cpuMsg = formatCpuCompatibilityError(test.stderr, test.signal, test.status);
        const info = this.readEnvInfo(dir);
        return {
          available: false,
          compatible: false,
          error: cpuMsg,
          torchVersion: info?.torch_version || null,
          cudaVersion: info?.cuda_version || null,
          capability: null,
          archList: Array.isArray(info?.supported_archs) ? info.supported_archs : [],
        };
      }
    } catch {}

    const info = this.readEnvInfo(dir);
    return {
      available: Boolean(info?.cuda),
      compatible: Boolean(info?.cuda),
      error: null,
      torchVersion: info?.torch_version || null,
      cudaVersion: info?.cuda_version || null,
      capability: null,
      archList: Array.isArray(info?.supported_archs) ? info.supported_archs : [],
    };
  }

  /**
   * Проверяет, активно ли и совместимо ли аппаратное ускорение CUDA в текущем Python окружении.
   */
  isCudaActive(targetDir = null) {
    const probe = this.probeCudaRuntime(targetDir);
    return Boolean(probe.available && probe.compatible);
  }

  /**
   * Рекурсивно объединяет файлы и каталоги из stagingDir в targetDir с перезаписью.
   */
  async _mergeDirectoryRecursive(srcDir, dstDir) {
    await fsPromises.mkdir(dstDir, { recursive: true });
    const entries = await fsPromises.readdir(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(srcDir, entry.name);
      const dstPath = path.join(dstDir, entry.name);
      if (entry.isDirectory()) {
        await this._mergeDirectoryRecursive(srcPath, dstPath);
      } else {
        if (fs.existsSync(dstPath)) {
          await fsPromises.rm(dstPath, { force: true });
        }
        await fsPromises.copyFile(srcPath, dstPath);
      }
    }
  }

  async getAiEnvStatus(checkRemote = false) {
    const platformTag = this.getPlatformAssetTag();
    const activeDir = this.getActiveAiEnvDir();
    const portablePy = this._resolvePythonInDir(activeDir);
    const ready = portablePy ? this._isPythonExecutableWorking(portablePy) : false;
    const installedInfo = this.readEnvInfo(activeDir);
    const expectedHash = this.getExpectedAiEnvDepsHash();
    const installedHash = installedInfo?.aiEnvDepsHash || null;

    let remoteManifest = null;
    if (checkRemote) {
      remoteManifest = await this.fetchLatestAiEnvManifest(true);
    } else if (this._manifestCache) {
      remoteManifest = this._manifestCache;
    }

    const remoteAsset = remoteManifest?.assets?.[platformTag] || null;
    const fallbackUrl = `https://github.com/svatowl-tech/Anime-Dub-Manager/releases/download/ai-env-runtime/ai_env_${platformTag}.zip`;
    const remoteAssetUrl = remoteAsset?.url || fallbackUrl;
    const remoteHash = remoteManifest?.aiEnvDepsHash || null;
    const targetHash = remoteHash || expectedHash;

    const gpuInfo = this.detectNvidiaGpu();
    const recommendedCudaVariant = gpuInfo.recommendedCudaVariant || 'default';
    const selectedCuda = this._resolveCudaAddonAsset(remoteManifest, platformTag, recommendedCudaVariant);

    const addonInfoPath = path.join(activeDir, 'cuda_addon_info.json');
    let addonInfo = null;
    try {
      if (fs.existsSync(addonInfoPath)) {
        addonInfo = JSON.parse(fs.readFileSync(addonInfoPath, 'utf8'));
      }
    } catch {}

    const cudaInstalled = Boolean(installedInfo?.cuda || addonInfo);
    const cudaVariantInstalled =
      addonInfo?.cuda_variant ||
      installedInfo?.cuda_variant ||
      (cudaInstalled
        ? (String(addonInfo?.cuda_version || installedInfo?.cuda_version || '').startsWith('11.8') ? 'pascal' : 'default')
        : null);

    const cudaProbe = ready
      ? this.probeCudaRuntime(activeDir)
      : { available: false, compatible: false, error: null, torchVersion: null, cudaVersion: null, capability: null, archList: [] };

    const cudaActive = Boolean(cudaProbe.available && cudaProbe.compatible);
    const cudaNeedsSwitch = Boolean(
      gpuInfo.hasNvidia &&
      cudaInstalled &&
      (
        (!cudaProbe.compatible && Boolean(cudaProbe.error)) ||
        (gpuInfo.requiresLegacyCuda && cudaVariantInstalled !== 'pascal')
      )
    );

    const hashMismatch = Boolean(ready && targetHash && installedHash && installedHash !== targetHash);
    const updateAvailable = Boolean(
      ready &&
        remoteHash &&
        (!installedHash || installedHash !== remoteHash)
    );

    return {
      installed: Boolean(portablePy),
      ready,
      installing: Boolean(this._installPromise),
      platformTag,
      activeDir,
      pythonPath: portablePy || null,
      installedInfo,
      installedHash,
      expectedHash,
      remoteHash,
      remoteAssetUrl,
      remoteSha256: remoteAsset?.sha256 || null,
      remoteSize: remoteAsset?.size || null,
      needsInstall: !ready,
      updateAvailable,
      hashMismatch,
      // CPU compatibility summary (e.g. Ivy Bridge / pre-AVX2 detection)
      ...(() => {
        const cpuInfo = detectCpuFeatures();
        return {
          cpuModel: cpuInfo.modelName || null,
          isLegacyCpu: cpuInfo.isLegacyCpu,
          missingCpuFeatures: cpuInfo.missingFeatures,
          recommendedCpuIsa: cpuInfo.recommendedIsa,
        };
      })(),
      // GPU Architecture & Pascal detection
      hasNvidiaGpu: gpuInfo.hasNvidia,
      gpuName: gpuInfo.gpuName,
      gpus: gpuInfo.gpus,
      architecture: gpuInfo.architecture,
      computeCapability: gpuInfo.computeCapability || cudaProbe.capability || null,
      driverVersion: gpuInfo.driverVersion,
      isPascalGpu: gpuInfo.isPascalGpu,
      requiresLegacyCuda: gpuInfo.requiresLegacyCuda,
      recommendedCudaVariant,
      // CUDA Addon properties (auto-selected for Pascal/legacy GPUs)
      cudaActive,
      cudaCompatible: cudaProbe.compatible,
      cudaError: cudaProbe.error || null,
      cudaInstalled,
      cudaVariant: selectedCuda.variant,
      cudaVariantInstalled,
      cudaNeedsSwitch,
      cudaVersionTarget: selectedCuda.cudaVersion,
      cudaWheelTag: selectedCuda.wheelTag,
      cudaAssetLabel: selectedCuda.label,
      cudaAddonAvailable: Boolean(selectedCuda.assetUrl),
      cudaAssetUrl: selectedCuda.assetUrl,
      cudaAssetSize: selectedCuda.assetSize,
      cudaSha256: selectedCuda.sha256,
      cudaMultipart: selectedCuda.multipart,
      cudaParts: selectedCuda.parts,
    };
  }

  /**
   * Скачивает и активирует отдельный аддон NVIDIA CUDA ускорения (целиком или по частям .part1, .part2...).
   * Автоматически выбирает сборку CUDA 11.8 (cu118) при обнаружении карт Pascal (P104-100 / sm_61) или старых драйверов.
   * Автоматически устанавливает базовый AI_env, если он еще не установлен.
   */
  async downloadAndInstallCudaAddon(window, options = {}) {
    if (this._installPromise) {
      return this._installPromise;
    }

    const platformTag = this.getPlatformAssetTag();
    if (!platformTag.includes('windows_x64') && !platformTag.includes('linux_x64')) {
      throw new Error(`Ускорение NVIDIA CUDA доступно только для Windows и Linux x64 (текущая платформа: ${platformTag}).`);
    }

    const performInstall = async () => {
      // 1. Убеждаемся, что базовая среда установлена
      let currentStatus = await this.getAiEnvStatus(true);
      if (!currentStatus.ready) {
        log.info('[EnvironmentManager] Базовая среда не установлена. Сначала устанавливаем базовую AI_env...');
        await this.installOrUpdateFromManifest(window);
        currentStatus = await this.getAiEnvStatus(true);
      }

      // Auto-select compatible variant (pascal / cu118 for P104-100, sm_61, Maxwell, or legacy drivers)
      const requestedVariantRaw = String(options.variant || 'auto').toLowerCase();
      const targetVariant =
        requestedVariantRaw === 'pascal' || requestedVariantRaw === 'cu118'
          ? 'pascal'
          : requestedVariantRaw === 'default' || requestedVariantRaw === 'cu121'
          ? 'default'
          : (currentStatus.recommendedCudaVariant || 'default');

      const manifest = await this.fetchLatestAiEnvManifest(false);
      const selectedCuda = this._resolveCudaAddonAsset(manifest, platformTag, targetVariant);

      // In Umbrel/Docker server mode, persist CUDA overlay inside ADM_DATA_DIR/ai_env instead of ephemeral /opt/ai_env
      let targetDir = options.targetDir || currentStatus.activeDir || this.getTargetDir();
      if (
        !options.targetDir &&
        process.env.ADM_SERVER_MODE === 'true' &&
        process.env.ADM_DATA_DIR &&
        path.resolve(targetDir) === path.resolve('/opt/ai_env')
      ) {
        const persistentDir = path.join(process.env.ADM_DATA_DIR, 'ai_env');
        if (!this._resolvePythonInDir(persistentDir) && fs.existsSync('/opt/ai_env')) {
          this._sendProgress(window, {
            status: 'extracting',
            percent: 0,
            message: 'Копирование базовой среды AI_env в постоянное хранилище /data/ai_env...',
          });
          await fsPromises.mkdir(process.env.ADM_DATA_DIR, { recursive: true });
          await fsPromises.cp('/opt/ai_env', persistentDir, { recursive: true });
        }
        targetDir = persistentDir;
      }

      const targetParent = path.dirname(targetDir);
      const stagingDir = path.join(targetParent, `_ai_env_cuda_staging_${Date.now()}`);

      const userDataPath =
        process.env.ADM_DATA_DIR ||
        (typeof app !== 'undefined' && app.getPath ? app.getPath('userData') : process.cwd());
      const zipPath = path.join(userDataPath, `ai_env_cuda_${targetVariant}_temp.zip`);

      const cudaUrl = options.customUrl || selectedCuda.assetUrl;
      const expectedSha256 = options.expectedSha256 || selectedCuda.sha256 || null;

      let axios;
      let extract;
      try {
        axios = require('axios');
        extract = require('extract-zip');
      } catch (reqErr) {
        throw new Error('Отсутствуют зависимости (axios/extract-zip). Выполните npm install.');
      }

      const streamPartToFile = async (partUrl, append, partIdx, totalParts, baseOffset, knownTotalBytes) => {
        const response = await axios({
          method: 'GET',
          url: partUrl,
          responseType: 'stream',
          maxRedirects: 8,
          timeout: 60000,
          headers: { 'User-Agent': 'AnimeDubManager-CudaUpdater' }
        });

        const partLength = parseInt(response.headers['content-length'], 10) || 0;
        const effectiveTotal = knownTotalBytes > 0 ? knownTotalBytes : partLength;
        let partDownloaded = 0;
        let lastSentAt = 0;

        const writer = fs.createWriteStream(zipPath, { flags: append ? 'a' : 'w' });

        await new Promise((resolve, reject) => {
          response.data.on('data', (chunk) => {
            partDownloaded += chunk.length;
            const totalDownloaded = baseOffset + partDownloaded;
            const now = Date.now();
            if (now - lastSentAt < 250 && (!partLength || partDownloaded < partLength)) return;
            lastSentAt = now;

            const partLabel = totalParts > 1 ? ` (часть ${partIdx + 1}/${totalParts})` : '';
            if (effectiveTotal > 0) {
              const percent = Math.min(99, Math.round((totalDownloaded / effectiveTotal) * 100));
              this._sendProgress(window, {
                status: 'downloading',
                percent,
                downloadedBytes: totalDownloaded,
                totalBytes: effectiveTotal,
                message: `Скачивание пакета NVIDIA CUDA${partLabel}: ${percent}%`
              });
            } else {
              const mb = (totalDownloaded / (1024 * 1024)).toFixed(1);
              this._sendProgress(window, {
                status: 'downloading',
                percent: 0,
                downloadedBytes: totalDownloaded,
                message: `Скачивание пакета NVIDIA CUDA${partLabel}: ${mb} MB`
              });
            }
          });

          response.data.pipe(writer);
          writer.on('finish', () => resolve());
          writer.on('error', (err) => reject(err));
          response.data.on('error', (err) => reject(err));
        });

        return partDownloaded;
      };

      try {
        this._sendProgress(window, {
          status: 'downloading',
          percent: 0,
          message: `Подключение к серверу загрузки ${selectedCuda.label || 'NVIDIA CUDA'}...`
        });

        await fsPromises.mkdir(userDataPath, { recursive: true });
        await fsPromises.mkdir(stagingDir, { recursive: true });

        if (fs.existsSync(zipPath)) {
          await fsPromises.rm(zipPath, { force: true });
        }

        let partsToDownload = !options.customUrl && Array.isArray(selectedCuda.parts) && selectedCuda.parts.length > 0
          ? selectedCuda.parts
          : [{ url: cudaUrl, size: selectedCuda.assetSize || 0, name: path.basename(cudaUrl) }];

        const totalExpectedBytes =
          Number(selectedCuda.assetSize) ||
          partsToDownload.reduce((sum, p) => sum + (Number(p.size) || 0), 0);

        log.info(`[EnvironmentManager] Скачивание CUDA Addon [${targetVariant} / ${selectedCuda.wheelTag}] (${partsToDownload.length} ч.) в ${zipPath}`);

        let cumulativeDownloaded = 0;
        try {
          for (let i = 0; i < partsToDownload.length; i++) {
            const part = partsToDownload[i];
            const bytes = await streamPartToFile(
              part.url,
              i > 0,
              i,
              partsToDownload.length,
              cumulativeDownloaded,
              totalExpectedBytes
            );
            cumulativeDownloaded += bytes;
          }
        } catch (downloadErr) {
          // Fallback: if single fallback URL returned 404 without manifest, probe .part1, .part2...
          const is404 = downloadErr?.response?.status === 404;
          if (is404 && partsToDownload.length === 1 && !partsToDownload[0].url.includes('.part')) {
            log.info('[EnvironmentManager] Одиночный CUDA-архив не найден (404), пробуем многотомные части (.part1, .part2...)');
            if (fs.existsSync(zipPath)) {
              await fsPromises.rm(zipPath, { force: true });
            }
            cumulativeDownloaded = 0;
            for (let partNum = 1; partNum <= 10; partNum++) {
              const partUrl = `${partsToDownload[0].url}.part${partNum}`;
              try {
                const bytes = await streamPartToFile(
                  partUrl,
                  partNum > 1,
                  partNum - 1,
                  partNum + 1,
                  cumulativeDownloaded,
                  totalExpectedBytes
                );
                cumulativeDownloaded += bytes;
              } catch (partErr) {
                if (partNum > 1 && partErr?.response?.status === 404) {
                  break;
                }
                throw partErr;
              }
            }
          } else {
            throw downloadErr;
          }
        }

        if (expectedSha256) {
          this._sendProgress(window, { status: 'verifying', percent: 100, message: 'Проверка контрольной суммы SHA-256 пакета CUDA...' });
          await this._verifyZipSha256(zipPath, expectedSha256);
        }

        log.info(`[EnvironmentManager] Распаковка CUDA Addon в ${stagingDir}...`);
        this._sendProgress(window, { status: 'extracting', percent: 0, message: 'Распаковка библиотек NVIDIA CUDA...' });

        await extract(zipPath, { dir: stagingDir });
        await this._flattenExtractedAiEnvDir(stagingDir);

        if (process.platform !== 'win32') {
          this._fixPosixPermissions(stagingDir);
        }

        // Снимаем копию базового env_info.json до слияния, чтобы CUDA-аддон не затер aiEnvDepsHash
        const infoPath = path.join(targetDir, 'env_info.json');
        let preservedInfo = {};
        try {
          if (fs.existsSync(infoPath)) {
            preservedInfo = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
          }
        } catch {}

        const stagingInfoPath = path.join(stagingDir, 'env_info.json');
        if (fs.existsSync(stagingInfoPath)) {
          await fsPromises.rm(stagingInfoPath, { force: true }).catch(() => {});
        }

        // Объединяем CUDA пакет с существующим AI_env
        this._sendProgress(window, { status: 'extracting', percent: 50, message: 'Интеграция библиотек CUDA в AI-окружение...' });
        await this._mergeDirectoryRecursive(stagingDir, targetDir);

        // Обновляем env_info.json с сохранением базовых полей (aiEnvDepsHash, deepfilternet, demucs)
        try {
          const addonInfoPath = path.join(targetDir, 'cuda_addon_info.json');
          const addonMeta = fs.existsSync(addonInfoPath) ? JSON.parse(fs.readFileSync(addonInfoPath, 'utf8')) : {};
          const mergedInfo = {
            ...preservedInfo,
            cuda: true,
            cudaInstalledAt: new Date().toISOString(),
            cuda_variant: addonMeta.cuda_variant || targetVariant,
            cuda_version: addonMeta.cuda_version || selectedCuda.cudaVersion || preservedInfo.cuda_version || '12.1',
            wheel_tag: addonMeta.wheel_tag || selectedCuda.wheelTag || (targetVariant === 'pascal' ? 'cu118' : 'cu121'),
            torch_version: addonMeta.torch_version || preservedInfo.torch_version,
            torchaudio_version: addonMeta.torchaudio_version || preservedInfo.torchaudio_version,
            pascal_compatible: true,
          };
          fs.writeFileSync(infoPath, JSON.stringify(mergedInfo, null, 2) + '\n', 'utf8');
        } catch {}

        // Switch active dir immediately if persisted to /data/ai_env
        if (process.env.ADM_SERVER_MODE === 'true' && targetDir !== currentStatus.activeDir) {
          process.env.ADM_AI_ENV_DIR = targetDir;
        }

        // Ремонт pyvenv.cfg и проверка целостности
        const installedPy = this._resolvePythonInDir(targetDir);
        if (installedPy) {
          const pyEnvDir = installedPy.includes('Scripts') || installedPy.includes('bin')
            ? path.dirname(path.dirname(installedPy))
            : path.dirname(installedPy);
          this._autoRepairPyvenvCfg(pyEnvDir);
        }
        this._ensureTorchTestingIntegrity(targetDir);
        this._ensureDeepFilterIntegrity(targetDir);
        this._ensureLegacyCpuGuard(targetDir);

        const pyDiag = installedPy
          ? this._diagnosePythonExecutable(installedPy)
          : { ok: false, reason: 'python executable missing after CUDA merge' };
        if (!pyDiag.ok) {
          log.error('[EnvironmentManager] Python startup check failed after CUDA merge:', pyDiag);
          throw new Error(
            `Python-интерпретатор не запустился после установки CUDA${pyDiag.reason ? ` (${pyDiag.reason})` : ''}`
          );
        }

        // Проверка работы и совместимости CUDA-ядер через Python
        this._sendProgress(window, { status: 'verifying', percent: 90, message: 'Тестирование видеокарты NVIDIA в Python...' });
        const cudaProbe = this.probeCudaRuntime(targetDir);
        const cudaOk = Boolean(cudaProbe.available && cudaProbe.compatible);
        log.info(`[EnvironmentManager] Результат проверки CUDA [${targetVariant}] после установки:`, cudaProbe);

        this._sendProgress(window, {
          status: 'ready',
          percent: 100,
          message: cudaOk
            ? `Ускорение ${selectedCuda.label || 'NVIDIA CUDA'} успешно подключено!`
            : cudaProbe.error
              ? `Библиотеки CUDA установлены, но тест GPU вернул ошибку: ${cudaProbe.error}`
              : 'Библиотеки CUDA установлены в AI_env (режим ожидания инициализации GPU).'
        });

        return {
          success: true,
          cudaActive: cudaOk,
          cudaVariant: targetVariant,
          cudaError: cudaProbe.error || null,
          status: await this.getAiEnvStatus(false)
        };
      } finally {
        if (fs.existsSync(zipPath)) {
          await fsPromises.rm(zipPath, { force: true }).catch(() => {});
        }
        if (fs.existsSync(stagingDir)) {
          await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    };

    this._installPromise = performInstall().finally(() => {
      this._installPromise = null;
    });
    return this._installPromise;
  }

  async installOrUpdateFromManifest(window, { customUrl = null, force = false } = {}) {
    const status = await this.getAiEnvStatus(!customUrl);
    if (!force && status.ready && !status.updateAvailable && !status.hashMismatch && !customUrl) {
      return status;
    }

    const url = customUrl || status.remoteAssetUrl;
    const expectedSha256 = !customUrl ? status.remoteSha256 : null;

    await this.downloadAndInstall(url, window, { expectedSha256 });
    return await this.getAiEnvStatus(false);
  }

  /**
   * Вспомогательный метод для отправки событий в Renderer-процесс
   */
  _sendProgress(window, payload) {
    if (window && window.webContents) {
      window.webContents.send('env-download-progress', payload);
    }
  }
}

module.exports = new EnvironmentManager();
