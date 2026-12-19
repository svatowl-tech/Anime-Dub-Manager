import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';
import os from 'os';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BIN_DIR = path.join(__dirname, '..', 'assets', 'bin');
const RELEASE_BASE = 'https://github.com/descriptinc/ffmpeg-ffprobe-static/releases/download/b6.1.2-rc.1';

function getBinaryUrls(targetArch = os.arch()) {
  const platform = os.platform();

  let ffmpegBinaryName = '';
  let ffprobeBinaryName = '';

  if (platform === 'win32') {
    ffmpegBinaryName = 'ffmpeg-win32-x64';
    ffprobeBinaryName = 'ffprobe-win32-x64';
  } else if (platform === 'darwin') {
    const suffix = targetArch === 'arm64' ? 'darwin-arm64' : 'darwin-x64';
    ffmpegBinaryName = `ffmpeg-${suffix}`;
    ffprobeBinaryName = `ffprobe-${suffix}`;
  } else if (platform === 'linux') {
    const suffix = targetArch === 'arm64' ? 'linux-arm64' : 'linux-x64';
    ffmpegBinaryName = `ffmpeg-${suffix}`;
    ffprobeBinaryName = `ffprobe-${suffix}`;
  }

  if (!ffmpegBinaryName || !ffprobeBinaryName) {
    return null;
  }

  return {
    ffmpegUrl: `${RELEASE_BASE}/${ffmpegBinaryName}`,
    ffprobeUrl: `${RELEASE_BASE}/${ffprobeBinaryName}`
  };
}

function canRunLipo() {
  if (os.platform() !== 'darwin') return false;
  try {
    execFileSync('lipo', ['-help'], { stdio: 'ignore' });
    return true;
  } catch (err) {
    // lipo -help may exit non-zero on some macOS versions while still existing; check xcrun -f lipo
    try {
      execFileSync('xcrun', ['-f', 'lipo'], { stdio: 'ignore' });
      return true;
    } catch {
      return err && err.code !== 'ENOENT';
    }
  }
}

function isUniversalMachO(filePath) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).size <= 1000000) return false;
  try {
    const out = execFileSync('lipo', ['-archs', filePath], { encoding: 'utf8' });
    return out.includes('x86_64') && out.includes('arm64');
  } catch {
    try {
      const info = execFileSync('lipo', ['-info', filePath], { encoding: 'utf8' });
      return info.includes('x86_64') && info.includes('arm64');
    } catch {
      return false;
    }
  }
}

async function downloadWithRetry(url, destPath, retries = 3) {
  const fileName = path.basename(destPath);
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      console.log(`[FFmpeg] [Попытка ${attempt}/${retries}] Скачивание ${fileName} с ${url}...`);
      const response = await axios({
        method: 'GET',
        url: url,
        responseType: 'stream',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; AnimeDubManager-Build/1.2)'
        },
        maxRedirects: 5,
        timeout: 120000
      });

      const tempPath = `${destPath}.tmp`;
      const writer = fs.createWriteStream(tempPath);
      response.data.pipe(writer);

      await new Promise((resolve, reject) => {
        writer.on('finish', resolve);
        writer.on('error', reject);
      });

      if (fs.existsSync(destPath)) {
        fs.unlinkSync(destPath);
      }
      fs.renameSync(tempPath, destPath);

      if (os.platform() !== 'win32') {
        fs.chmodSync(destPath, 0o755);
      }

      console.log(`[FFmpeg] Успешно загружен ${fileName} (${(fs.statSync(destPath).size / 1024 / 1024).toFixed(2)} MB)`);
      return;
    } catch (err) {
      console.error(`[FFmpeg] Ошибка при скачивании ${fileName} (попытка ${attempt}):`, err.message);
      if (attempt === retries) {
        throw err;
      }
      await new Promise(r => setTimeout(r, 2000 * attempt));
    }
  }
}

async function buildUniversalDarwinBinary(toolName, targetPath) {
  const x64Urls = getBinaryUrls('x64');
  const armUrls = getBinaryUrls('arm64');
  const x64Url = toolName === 'ffmpeg' ? x64Urls.ffmpegUrl : x64Urls.ffprobeUrl;
  const armUrl = toolName === 'ffmpeg' ? armUrls.ffmpegUrl : armUrls.ffprobeUrl;

  const tmpX64 = path.join(BIN_DIR, `${toolName}-darwin-x64.tmpbin`);
  const tmpArm = path.join(BIN_DIR, `${toolName}-darwin-arm64.tmpbin`);
  const tmpUni = path.join(BIN_DIR, `${toolName}-darwin-universal.tmpbin`);

  try {
    await downloadWithRetry(x64Url, tmpX64);
    await downloadWithRetry(armUrl, tmpArm);
    execFileSync('lipo', ['-create', tmpX64, tmpArm, '-output', tmpUni], { stdio: 'inherit' });
    fs.chmodSync(tmpUni, 0o755);
    if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
    fs.renameSync(tmpUni, targetPath);
    console.log(`[FFmpeg] Собран Universal (x86_64 + arm64) бинарник: ${path.basename(targetPath)} (${(fs.statSync(targetPath).size / 1024 / 1024).toFixed(2)} MB)`);
  } finally {
    for (const p of [tmpX64, tmpArm, tmpUni]) {
      if (fs.existsSync(p)) {
        try { fs.unlinkSync(p); } catch {}
      }
    }
  }
}

async function downloadFFmpeg() {
  if (!fs.existsSync(BIN_DIR)) {
    fs.mkdirSync(BIN_DIR, { recursive: true });
  }

  const isWin = os.platform() === 'win32';
  const isMac = os.platform() === 'darwin';
  const ffmpegTarget = path.join(BIN_DIR, isWin ? 'ffmpeg.exe' : 'ffmpeg');
  const ffprobeTarget = path.join(BIN_DIR, isWin ? 'ffprobe.exe' : 'ffprobe');

  const wantsUniversalMac = isMac && process.env.ADM_FFMPEG_SINGLE_ARCH !== '1' && canRunLipo();

  if (wantsUniversalMac) {
    const ffmpegUniValid = isUniversalMachO(ffmpegTarget);
    const ffprobeUniValid = isUniversalMachO(ffprobeTarget);

    if (ffmpegUniValid && ffprobeUniValid) {
      console.log(`[FFmpeg] Universal macOS FFmpeg и FFprobe (x86_64 + arm64) уже присутствуют в ${BIN_DIR}`);
      return;
    }

    try {
      if (!ffmpegUniValid) {
        await buildUniversalDarwinBinary('ffmpeg', ffmpegTarget);
      }
      if (!ffprobeUniValid) {
        await buildUniversalDarwinBinary('ffprobe', ffprobeTarget);
      }
      console.log('[FFmpeg] Все Universal macOS бинарные файлы FFmpeg и FFprobe готовы.');
      return;
    } catch (uniErr) {
      console.warn(`[FFmpeg] Не удалось собрать Universal бинарник (${uniErr.message}), откат на архитектуру хоста (${os.arch()})...`);
    }
  }

  const ffmpegValid = fs.existsSync(ffmpegTarget) && fs.statSync(ffmpegTarget).size > 1000000;
  const ffprobeValid = fs.existsSync(ffprobeTarget) && fs.statSync(ffprobeTarget).size > 1000000;

  if (ffmpegValid && ffprobeValid) {
    console.log(`[FFmpeg] FFmpeg и FFprobe уже присутствуют и валидны в ${BIN_DIR}`);
    return;
  }

  const urls = getBinaryUrls();
  if (!urls) {
    console.error(`[FFmpeg] Не удалось определить URL для платформы ${os.platform()} (${os.arch()})`);
    process.exit(1);
  }

  try {
    if (!ffmpegValid) {
      await downloadWithRetry(urls.ffmpegUrl, ffmpegTarget);
    }
    if (!ffprobeValid) {
      await downloadWithRetry(urls.ffprobeUrl, ffprobeTarget);
    }
    console.log('[FFmpeg] Все бинарные файлы FFmpeg и FFprobe готовы к использованию.');
  } catch (err) {
    console.error('[FFmpeg] Критическая ошибка при установке FFmpeg/FFprobe:', err.message);
    process.exit(1);
  }
}

downloadFFmpeg();
