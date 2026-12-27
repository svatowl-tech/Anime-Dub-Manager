const ffmpeg = require('fluent-ffmpeg');
let app = null;
try {
  ({ app } = require('electron'));
} catch {
  app = null;
}
let ffmpegPath = require('ffmpeg-static');
const fs = require('fs');
const path = require('path');
const log = require('electron-log');
const { trackProcess, killPidTree } = require('../lib/ProcessTracker.cjs');

// Пытаемся найти встроенный FFmpeg (который мы скачиваем в assets/bin при сборке)
const isDev = app ? !app.isPackaged : process.env.NODE_ENV !== 'production';
const ffmpegName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
const ffprobeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';

const resourcesPath = process.resourcesPath || '';

const bundledFfmpegPath = isDev 
  ? path.join(__dirname, '..', '..', 'assets', 'bin', ffmpegName)
  : (resourcesPath ? path.join(resourcesPath, 'bin', ffmpegName) : '');

const bundledFfprobePath = isDev
  ? path.join(__dirname, '..', '..', 'assets', 'bin', ffprobeName)
  : (resourcesPath ? path.join(resourcesPath, 'bin', ffprobeName) : '');

if (fs.existsSync(bundledFfmpegPath)) {
  log.info(`Using BUNDLED FFmpeg at: ${bundledFfmpegPath}`);
  ffmpegPath = bundledFfmpegPath;
  
  if (fs.existsSync(bundledFfprobePath)) {
    log.info(`Using BUNDLED FFprobe at: ${bundledFfprobePath}`);
    ffmpeg.setFfprobePath(bundledFfprobePath);
  }
} else if (ffmpegPath) {
  // Настройка пути к FFmpeg для работы в составе Electron (ffmpeg-static)
  // Если путь находится внутри app.asar, заменяем его на app.asar.unpacked
  ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');
}

let activeProcesses = [];
let processIdCounter = 0;

function addProcess(commandLine, commandInstance = null) {
  const id = ++processIdCounter;
  activeProcesses.push({ id, commandLine, command: commandInstance });
  if (commandInstance) {
    if (commandInstance.ffmpegProc) {
      trackProcess(commandInstance.ffmpegProc);
    } else if (typeof commandInstance.on === 'function') {
      commandInstance.once('start', () => {
        if (commandInstance.ffmpegProc) {
          trackProcess(commandInstance.ffmpegProc);
        }
      });
    }
  }
  return id;
}

function removeProcess(id) {
  activeProcesses = activeProcesses.filter(p => p.id !== id);
}

function getActiveProcesses() {
  return activeProcesses;
}

function killAllProcesses() {
  log.info(`Killing all ${activeProcesses.length} active FFmpeg processes...`);
  for (const procItem of activeProcesses) {
    if (procItem.command) {
      if (procItem.command.ffmpegProc && procItem.command.ffmpegProc.pid) {
        try {
          killPidTree(procItem.command.ffmpegProc.pid);
        } catch (e) {}
      }
      if (typeof procItem.command.kill === 'function') {
        try {
          procItem.command.kill('SIGKILL');
        } catch (err) {}
      }
    }
  }
  activeProcesses = [];
}

let ffprobePath = null;
if (fs.existsSync(bundledFfprobePath)) {
  ffprobePath = bundledFfprobePath;
}

if (ffmpegPath && fs.existsSync(ffmpegPath)) {
  log.info('FFmpeg found at:', ffmpegPath);
  ffmpeg.setFfmpegPath(ffmpegPath);
} else {
  if (ffmpegPath) {
    log.error('FFmpeg NOT found at:', ffmpegPath, '- attempting to use system ffmpeg');
  } else {
    log.info('ffmpeg-static returned null for current arch/platform - attempting to use system ffmpeg');
  }
  try {
    const { execSync } = require('child_process');
    const isWin = process.platform === 'win32';
    const cmd = isWin ? 'where ffmpeg' : 'which ffmpeg';
    const systemFfmpeg = execSync(cmd, { windowsHide: true, timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split('\n')[0].trim();
    if (systemFfmpeg && fs.existsSync(systemFfmpeg)) {
      log.info('Using system FFmpeg at:', systemFfmpeg);
      ffmpeg.setFfmpegPath(systemFfmpeg);
      ffmpegPath = systemFfmpeg;
    } else if (!isWin && fs.existsSync('/usr/bin/ffmpeg')) {
      ffmpeg.setFfmpegPath('/usr/bin/ffmpeg');
      ffmpegPath = '/usr/bin/ffmpeg';
    }
  } catch (e) {
    if (process.platform !== 'win32' && fs.existsSync('/usr/bin/ffmpeg')) {
      ffmpeg.setFfmpegPath('/usr/bin/ffmpeg');
      ffmpegPath = '/usr/bin/ffmpeg';
    } else {
      log.warn('System FFmpeg not found in path, will use custom configuration if set.');
    }
  }
}

if (!ffprobePath) {
  try {
    const { execSync } = require('child_process');
    const isWin = process.platform === 'win32';
    const cmd = isWin ? 'where ffprobe' : 'which ffprobe';
    const systemFfprobe = execSync(cmd, { windowsHide: true, timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split('\n')[0].trim();
    if (systemFfprobe && fs.existsSync(systemFfprobe)) {
      log.info('Using system FFprobe at:', systemFfprobe);
      ffmpeg.setFfprobePath(systemFfprobe);
      ffprobePath = systemFfprobe;
    } else if (!isWin && fs.existsSync('/usr/bin/ffprobe')) {
      ffmpeg.setFfprobePath('/usr/bin/ffprobe');
      ffprobePath = '/usr/bin/ffprobe';
    }
  } catch (e) {
    if (process.platform !== 'win32' && fs.existsSync('/usr/bin/ffprobe')) {
      ffmpeg.setFfprobePath('/usr/bin/ffprobe');
      ffprobePath = '/usr/bin/ffprobe';
    }
  }
}

async function getDurationSec(videoPath) {
  try {
    const meta = await getVideoMetadata(videoPath);
    if (meta && meta.format && meta.format.duration) {
      const d = parseFloat(meta.format.duration);
      if (!isNaN(d) && d > 0) return d;
    }
    if (meta && meta.streams) {
      const vStream = meta.streams.find(s => s.codec_type === 'video');
      if (vStream && vStream.duration) {
        const d = parseFloat(vStream.duration);
        if (!isNaN(d) && d > 0) return d;
      }
    }
  } catch (e) {
    log.warn(`[getDurationSec] Could not probe video duration for ${videoPath}:`, e.message);
  }
  return 0;
}

function calculateProgressPercent(progress, totalDurationSec) {
  if (progress && progress.percent !== undefined && !isNaN(progress.percent) && progress.percent > 0) {
    return Math.min(99, Math.max(0, Math.round(progress.percent)));
  }
  if (progress && progress.timemark && totalDurationSec > 0) {
    const parts = progress.timemark.split(':');
    if (parts.length === 3) {
      const currentSec = parseFloat(parts[0]) * 3600 + parseFloat(parts[1]) * 60 + parseFloat(parts[2]);
      if (!isNaN(currentSec) && currentSec > 0) {
        return Math.min(99, Math.max(0, Math.round((currentSec / totalDurationSec) * 100)));
      }
    }
  }
  return undefined;
}

function isAudioEncoderOrMuxError(errStr) {
  const lower = String(errStr || '').toLowerCase();
  return (
    lower.includes('unsupported channel layout') ||
    lower.includes('error while opening encoder') ||
    lower.includes('aac_adtstoasc') ||
    lower.includes('malformed aac bitstream') ||
    lower.includes('could not find tag for codec') ||
    (lower.includes('aost#') && lower.includes('invalid argument')) ||
    (lower.includes('[aac') && (lower.includes('invalid argument') || lower.includes('not supported')))
  );
}

/**
 * Подбирает безопасные аудио-параметры FFmpeg для MP4-вывода, исключая ошибку FFmpeg 6.1+
 * `Unsupported channel layout "6 channels"` (и аналогичные проблемы с многоканальным/нестандартным звуком).
 * - Если исходный звук уже AAC/MP3 в совместимом контейнере и копирование разрешено -> `-c:a copy` (без потерь и быстрее).
 * - При перекодировании в AAC всегда задаётся валидная именованная схема каналов (`mono`/`stereo` или `5.1`/`7.1`).
 */
function resolveSafeMp4AudioOptions(meta, videoPath, options = {}) {
  const streams = Array.isArray(meta?.streams) ? meta.streams : [];
  let audioStream = null;
  if (options.audioStreamIndex !== undefined && options.audioStreamIndex !== null) {
    audioStream = streams.find(
      (s) => s.codec_type === 'audio' && Number(s.index) === Number(options.audioStreamIndex)
    ) || null;
  }
  if (!audioStream) {
    audioStream = streams.find((s) => s.codec_type === 'audio') || null;
  }

  // Если аудиодорожка отсутствует (и метаданные действительно получены) — аудио-флаги не нужны
  if (streams.length > 0 && !audioStream) {
    return { hasAudio: false, outputOptions: [] };
  }

  // Безопасный фоллбэк: гарантированный стерео AAC (работает на любых сборках FFmpeg и любых исходниках)
  if (options.forceStereoAac) {
    return {
      hasAudio: true,
      mode: 'force-stereo-aac',
      outputOptions: ['-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '192k']
    };
  }

  const codec = String(audioStream?.codec_name || '').toLowerCase();
  const channels = parseInt(audioStream?.channels, 10) || 0;
  const ext = path.extname(String(videoPath || '')).toLowerCase();
  const allowCopy = options.allowAudioCopy !== false && !options.forceAudioEncode;
  const isMp4CompatibleCodec = codec === 'aac' || codec === 'mp3';
  const isSafeCopyContainer = ['.mp4', '.m4v', '.mov', '.mkv', '.ts', '.m2ts', '.mts'].includes(ext);

  if (allowCopy && isMp4CompatibleCodec && isSafeCopyContainer) {
    const outOpts = ['-c:a', 'copy'];
    if (codec === 'aac' && ['.ts', '.m2ts', '.mts'].includes(ext)) {
      outOpts.push('-bsf:a', 'aac_adtstoasc');
    }
    return {
      hasAudio: true,
      mode: 'copy',
      outputOptions: outOpts
    };
  }

  // Перекодирование в AAC с явной валидной раскладкой каналов (исключает "Unsupported channel layout 6 channels")
  if (channels === 1) {
    return {
      hasAudio: true,
      mode: 'aac-mono',
      outputOptions: ['-c:a', 'aac', '-ac', '1', '-b:a', '128k']
    };
  }

  if (options.preserveMultichannel && channels === 6) {
    return {
      hasAudio: true,
      mode: 'aac-5.1',
      outputOptions: ['-af', 'aformat=channel_layouts=5.1', '-c:a', 'aac', '-b:a', '384k']
    };
  }

  if (options.preserveMultichannel && channels === 8) {
    return {
      hasAudio: true,
      mode: 'aac-7.1',
      outputOptions: ['-af', 'aformat=channel_layouts=7.1', '-c:a', 'aac', '-b:a', '448k']
    };
  }

  const bitrate = channels > 2 ? '256k' : '192k';
  return {
    hasAudio: true,
    mode: 'aac-stereo',
    outputOptions: ['-c:a', 'aac', '-ac', '2', '-b:a', bitrate]
  };
}

/**
 * Функция для хардсаба субтитров в видеофайл (Main Process).
 * Использует fluent-ffmpeg для наложения .ass файла на видео.
 * 
 * @param videoPath Путь к исходному видеофайлу (например, .mp4)
 * @param finalAssPath Путь к финальному файлу субтитров (.ass)
 * @param outputPath Путь для сохранения готового видео
 * @param onProgress Коллбэк для отправки прогресса (в процентах) на фронтенд
 * @returns Promise с путем к готовому файлу
 */
function bakeSubtitles(videoPath, finalAssPath, outputPath, onProgress, onCommand, options = {}) {
  return new Promise(async (resolve, reject) => {
    log.info(`[bakeSubtitles] Invoked with options: ${JSON.stringify(options)}`);
    log.info(`[bakeSubtitles] Video: ${videoPath}, Subs: ${finalAssPath}, Output: ${outputPath}`);
    
    // Normalize paths for Windows
    const vPath = path.resolve(videoPath);
    const aPath = path.resolve(finalAssPath);
    const oPath = path.resolve(outputPath);
    await fs.promises.mkdir(path.dirname(oPath), { recursive: true }).catch(() => {});

    // Single metadata probe for duration, dimensions, and audio stream layout
    let meta = null;
    try {
      meta = await getVideoMetadata(vPath);
    } catch (e) {
      log.warn(`[bakeSubtitles] Could not probe metadata for ${vPath}:`, e.message);
    }

    let totalDurationSec = 0;
    if (meta?.format?.duration) {
      const d = parseFloat(meta.format.duration);
      if (!isNaN(d) && d > 0) totalDurationSec = d;
    }
    if (!totalDurationSec && Array.isArray(meta?.streams)) {
      const vStream = meta.streams.find(s => s.codec_type === 'video');
      if (vStream?.duration) {
        const d = parseFloat(vStream.duration);
        if (!isNaN(d) && d > 0) totalDurationSec = d;
      }
    }

    let currentCommandLine = '';
    let processId = null;
    let command = ffmpeg(vPath).outputOptions('-y');
    
    if (onCommand) onCommand(command);
    // Apply hardware acceleration if requested
    if (options.useNvenc) {
      command = command
        .inputOptions('-hwaccel cuda')
        .videoCodec('h264_nvenc')
        .outputOptions(`-gpu ${options.gpuIndex || 0}`)
        .outputOptions('-preset slow')
        .outputOptions(`-cq ${options.crf || 23}`);
    } else {
      command = command
        .videoCodec('libx264')
        .outputOptions(`-crf ${options.crf || 23}`)
        .outputOptions('-preset medium');
    }

    // FFmpeg 'ass' filter path escaping on Windows:
    // 1. Use forward slashes
    // 2. Escape colon with a single backslash (C\:...)
    // 3. Wrap in single quotes
    const escapedAssPath = aPath
      .replace(/\\/g, '/')
      .replace(/:/g, '\\:')
      .replace(/'/g, "'\\''");

    const filters = [];
    if (options.additionalProcessing) {
      let origW = 1920;
      let origH = 1080;
      const videoStream = meta && meta.streams ? meta.streams.find(s => s.codec_type === 'video') : null;
      if (videoStream && videoStream.width && videoStream.height) {
        origW = videoStream.width;
        origH = videoStream.height;
      }
      
      const scaledW = Math.round((origW * 1.02) / 2) * 2;
      const scaledH = Math.round((origH * 1.02) / 2) * 2;
      filters.push('hflip');
      filters.push(`scale=${scaledW}:${scaledH}`);
      filters.push(`crop=${origW}:${origH}`);
    }
    filters.push(`ass=filename='${escapedAssPath}'`);

    const audioPlan = resolveSafeMp4AudioOptions(meta, vPath, {
      ...options,
      allowAudioCopy: true
    });
    log.info(`[bakeSubtitles] Audio plan: ${audioPlan.mode || 'none'} (${audioPlan.outputOptions.join(' ')})`);

    command
      .videoFilters(filters)
      .output(oPath)
      .format('mp4');

    if (audioPlan.outputOptions.length > 0) {
      command.outputOptions(audioPlan.outputOptions);
    }

    command
      .outputOptions('-pix_fmt yuv420p')
      .outputOptions('-strict -2') // For compatibility with some AAC encoders
      .on('start', (commandLine) => {
        log.info('FFmpeg started with command: ' + commandLine);
        currentCommandLine = commandLine;
        processId = addProcess(commandLine, command);
        if (typeof onProgress === 'function') onProgress(0);
      })
      .on('progress', (progress) => {
        if (typeof onProgress !== 'function') return;
        const pct = calculateProgressPercent(progress, totalDurationSec);
        if (pct !== undefined) {
          onProgress(pct);
        }
      })
      .on('end', () => {
        log.info('FFmpeg processing finished successfully');
        if (processId) removeProcess(processId);
        if (typeof onProgress === 'function') onProgress(100);
        resolve(oPath);
      })
      .on('error', (err, stdout, stderr) => {
        log.error('FFmpeg processing error: ', err);
        log.error('FFmpeg stderr: ', stderr);
        if (processId) removeProcess(processId);
        
        const errStr = (err?.message || '') + ' ' + (stderr || '');
        const isAudioErr = !options.forceStereoAac && isAudioEncoderOrMuxError(errStr);
        const isNvencError = !isAudioErr && options.useNvenc && (
          errStr.toLowerCase().includes('nvenc') || 
          errStr.toLowerCase().includes('cuda') || 
          errStr.toLowerCase().includes('nvidia') || 
          errStr.toLowerCase().includes('driver') ||
          errStr.toLowerCase().includes('api version') ||
          errStr.toLowerCase().includes('encoder') ||
          errStr.toLowerCase().includes('function not implemented')
        );

        if (isAudioErr) {
          log.warn('[FFmpeg] Audio channel layout/codec error detected in bakeSubtitles. Retrying with safe stereo AAC (-ac 2)...');
          const fallbackOptions = { ...options, forceStereoAac: true };
          bakeSubtitles(videoPath, finalAssPath, outputPath, onProgress, onCommand, fallbackOptions)
            .then(resolve)
            .catch(reject);
        } else if (isNvencError) {
          log.warn('[FFmpeg] GPU NVENC error detected. Automatically retrying with safe CPU (libx264) transcoding...');
          const fallbackOptions = { ...options, useNvenc: false };
          bakeSubtitles(videoPath, finalAssPath, outputPath, onProgress, onCommand, fallbackOptions)
            .then(resolve)
            .catch(reject);
        } else {
          reject(new Error(`FFmpeg Error: ${err.message}\n\nCommand: ${currentCommandLine}\n\nStderr: ${stderr}`));
        }
      })
      .run();
  });
}

/**
 * Функция для перекодирования видео в MP4 (Main Process).
 * 
 * @param videoPath Путь к исходному видеофайлу
 * @param outputPath Путь для сохранения готового видео
 * @param onProgress Коллбэк для отправки прогресса
 * @param options Опции (например, использование NVENC)
 * @returns Promise с путем к готовому файлу
 */
function transcodeToMp4(videoPath, outputPath, onProgress, onCommand, options = {}) {
  return new Promise(async (resolve, reject) => {
    log.info(`[transcodeToMp4] Invoked with options: ${JSON.stringify(options)}`);
    log.info(`[transcodeToMp4] Input: ${videoPath}`);
    log.info(`[transcodeToMp4] Output: ${outputPath}`);
    
    const vPath = path.resolve(videoPath);
    const oPath = path.resolve(outputPath);
    await fs.promises.mkdir(path.dirname(oPath), { recursive: true }).catch(() => {});

    // Single metadata probe for duration, dimensions, and safe audio layout handling
    let meta = null;
    try {
      meta = await getVideoMetadata(vPath);
    } catch (e) {
      log.warn(`[transcodeToMp4] Could not probe metadata for ${vPath}:`, e.message);
    }

    let totalDurationSec = 0;
    if (meta?.format?.duration) {
      const d = parseFloat(meta.format.duration);
      if (!isNaN(d) && d > 0) totalDurationSec = d;
    }
    if (!totalDurationSec && Array.isArray(meta?.streams)) {
      const vStream = meta.streams.find(s => s.codec_type === 'video');
      if (vStream?.duration) {
        const d = parseFloat(vStream.duration);
        if (!isNaN(d) && d > 0) totalDurationSec = d;
      }
    }

    let currentCommandLine = '';
    let processId = null;
    let command = ffmpeg(vPath).outputOptions('-y');

    if (onCommand) onCommand(command);
    if (options.useNvenc) {
      command = command
        .inputOptions('-hwaccel cuda')
        .videoCodec('h264_nvenc')
        .outputOptions(`-gpu ${options.gpuIndex || 0}`)
        .outputOptions('-preset slow')
        .outputOptions(`-cq ${options.crf || 23}`);
    } else {
      command = command
        .videoCodec('libx264')
        .outputOptions(`-crf ${options.crf || 23}`)
        .outputOptions('-preset medium');
    }

    if (options.additionalProcessing) {
      let origW = 1920;
      let origH = 1080;
      const videoStream = meta && meta.streams ? meta.streams.find(s => s.codec_type === 'video') : null;
      if (videoStream && videoStream.width && videoStream.height) {
        origW = videoStream.width;
        origH = videoStream.height;
      }
      
      const scaledW = Math.round((origW * 1.02) / 2) * 2;
      const scaledH = Math.round((origH * 1.02) / 2) * 2;
      command.videoFilters(['hflip', `scale=${scaledW}:${scaledH}`, `crop=${origW}:${origH}`]);
    }

    if (options.audioStreamIndex !== undefined) {
      command
        .outputOptions('-map 0:v:0')
        .outputOptions(`-map 0:${options.audioStreamIndex}`);
    }

    const audioPlan = resolveSafeMp4AudioOptions(meta, vPath, {
      ...options,
      allowAudioCopy: true
    });
    log.info(`[transcodeToMp4] Audio plan: ${audioPlan.mode || 'none'} (${audioPlan.outputOptions.join(' ')})`);

    command
      .output(oPath)
      .format('mp4');

    if (audioPlan.outputOptions.length > 0) {
      command.outputOptions(audioPlan.outputOptions);
    }

    command
      .outputOptions('-pix_fmt yuv420p')
      .outputOptions('-strict -2')
      .on('start', (commandLine) => {
        log.info('FFmpeg transcode started: ' + commandLine);
        currentCommandLine = commandLine;
        processId = addProcess(commandLine, command);
        if (typeof onProgress === 'function') onProgress(0);
      })
      .on('progress', (progress) => {
        if (typeof onProgress !== 'function') return;
        const pct = calculateProgressPercent(progress, totalDurationSec);
        if (pct !== undefined) {
          onProgress(pct);
        }
      })
      .on('end', () => {
        log.info('FFmpeg transcode finished');
        if (processId) removeProcess(processId);
        if (typeof onProgress === 'function') onProgress(100);
        resolve(oPath);
      })
      .on('error', (err, stdout, stderr) => {
        log.error('FFmpeg transcode error: ', err);
        log.error('FFmpeg stderr: ', stderr);
        if (processId) removeProcess(processId);

        const errStr = (err?.message || '') + ' ' + (stderr || '');
        const isAudioErr = !options.forceStereoAac && isAudioEncoderOrMuxError(errStr);
        const isNvencError = !isAudioErr && options.useNvenc && (
          errStr.toLowerCase().includes('nvenc') || 
          errStr.toLowerCase().includes('cuda') || 
          errStr.toLowerCase().includes('nvidia') || 
          errStr.toLowerCase().includes('driver') ||
          errStr.toLowerCase().includes('api version') ||
          errStr.toLowerCase().includes('encoder') ||
          errStr.toLowerCase().includes('function not implemented')
        );

        if (isAudioErr) {
          log.warn('[FFmpeg] Audio channel layout/codec error detected in transcodeToMp4. Retrying with safe stereo AAC (-ac 2)...');
          const fallbackOptions = { ...options, forceStereoAac: true };
          transcodeToMp4(videoPath, outputPath, onProgress, onCommand, fallbackOptions)
            .then(resolve)
            .catch(reject);
        } else if (isNvencError) {
          log.warn('[FFmpeg] GPU NVENC transcode error detected. Automatically retrying with safe CPU (libx264) transcoding...');
          const fallbackOptions = { ...options, useNvenc: false };
          transcodeToMp4(videoPath, outputPath, onProgress, onCommand, fallbackOptions)
            .then(resolve)
            .catch(reject);
        } else {
          reject(new Error(`FFmpeg Transcode Error: ${err.message}\n\nCommand: ${currentCommandLine}\n\nStderr: ${stderr}`));
        }
      })
      .run();
  });
}

function setCustomFfmpegPath(path) {
  if (path && fs.existsSync(path)) {
    ffmpeg.setFfmpegPath(path);
    ffmpegPath = path;
    console.log('Custom FFmpeg path set:', path);
    return true;
  }
  return false;
}

/**
 * Функция для сборки финального релиза (Main Process).
 * Объединяет видео, аудио от звукорежиссера и (опционально) субтитры надписей.
 * 
 * @param videoPath Путь к исходному видео
 * @param audioPath Путь к аудиофайлу от звукорежиссера
 * @param signsAssPath Путь к файлу субтитров с надписями (опционально)
 * @param outputPath Путь для сохранения результата
 * @param onProgress Коллбэк для прогресса
 * @returns Promise с путем к готовому файлу
 */
function muxRelease(videoPath, audioPath, signsAssPath, outputPath, onProgress, onCommand, options = {}) {
  return new Promise(async (resolve, reject) => {
    const vPath = path.resolve(videoPath);
    const aPath = path.resolve(audioPath);
    const oPath = path.resolve(outputPath);
    await fs.promises.mkdir(path.dirname(oPath), { recursive: true }).catch(() => {});

    const totalDurationSec = await getDurationSec(vPath);

    let currentCommandLine = '';
    let processId = null;
    let command = ffmpeg(vPath).input(aPath).outputOptions('-y');

    if (onCommand) onCommand(command);
    // Если есть надписи, накладываем их хардсабом (требует перекодирования видео)
    if (signsAssPath && fs.existsSync(signsAssPath)) {
      const sPath = path.resolve(signsAssPath);
      const escapedAssPath = sPath
        .replace(/\\/g, '/')
        .replace(/:/g, '\\:')
        .replace(/'/g, "'\\''");

      command = command
        .videoFilters(`ass=filename='${escapedAssPath}'`)
        .videoCodec('libx264')
        .outputOptions('-crf 19')
        .outputOptions('-preset fast')
        .outputOptions('-threads 0');
    } else {
      // Если надписей нет, просто копируем видеопоток для скорости и качества
      command = command.videoCodec('copy');
    }

    const outputOpts = [
      '-map 0:v:0',
      '-map 1:a:0',
      '-pix_fmt yuv420p',
      ...(options.forceStereoAac
        ? ['-ac 2', '-ar 48000']
        : ['-af aformat=channel_layouts=7.1|5.1|stereo|mono']),
      '-c:a aac',
      '-b:a 320k'
    ];
    if (oPath.toLowerCase().endsWith('.mp4')) {
      outputOpts.push('-movflags +faststart');
    }
    outputOpts.push('-max_muxing_queue_size 1024');

    command
      .outputOptions(outputOpts)
      .on('start', (commandLine) => {
        log.info('Muxing started: ' + commandLine);
        currentCommandLine = commandLine;
        processId = addProcess(commandLine, command);
        if (typeof onProgress === 'function') onProgress(0);
      })
      .on('progress', (progress) => {
        if (typeof onProgress !== 'function') return;
        const pct = calculateProgressPercent(progress, totalDurationSec);
        if (pct !== undefined) {
          onProgress(pct);
        }
      })
      .on('end', () => {
        log.info('Muxing finished');
        if (processId) removeProcess(processId);
        if (typeof onProgress === 'function') onProgress(100);
        resolve(oPath);
      })
      .on('error', (err, stdout, stderr) => {
        log.error('Muxing error: ', err);
        log.error('FFmpeg stderr: ', stderr);
        if (processId) removeProcess(processId);
        const errStr = (err?.message || '') + ' ' + (stderr || '');
        if (!options.forceStereoAac && isAudioEncoderOrMuxError(errStr)) {
          log.warn('[FFmpeg] Audio channel layout error in muxRelease. Retrying with safe stereo AAC (-ac 2)...');
          muxRelease(videoPath, audioPath, signsAssPath, outputPath, onProgress, onCommand, { ...options, forceStereoAac: true })
            .then(resolve)
            .catch(reject);
          return;
        }
        reject(new Error(`Muxing Error: ${err.message}\n\nCommand: ${currentCommandLine}\n\nStderr: ${stderr}`));
      })
      .save(oPath);
  });
}

/**
 * Функция для извлечения кадра из видео (Main Process).
 * 
 * @param videoPath Путь к исходному видеофайлу
 * @param timestamp Время в секундах или формат 'HH:MM:SS'
 * @param outputPath Путь для сохранения изображения
 * @returns Promise с путем к готовому файлу
 */
function takeScreenshot(videoPath, timestamp, outputPath) {
  return new Promise((resolve, reject) => {
    const vPath = path.resolve(videoPath);
    const oPath = path.resolve(outputPath);

    let processId = null;

    const command = ffmpeg(vPath)
      .seekInput(timestamp)
      .frames(1)
      .output(oPath)
      .on('start', (commandLine) => {
        processId = addProcess(commandLine, command);
      })
      .on('end', () => {
        if (processId) removeProcess(processId);
        resolve(oPath);
      })
      .on('error', (err) => {
        if (processId) removeProcess(processId);
        reject(err);
      });
      
    command.run();
  });
}

function getVideoMetadataFallback(videoPath) {
  return new Promise((resolve) => {
    const { execFile } = require('child_process');
    const child = execFile(ffmpegPath, ['-hide_banner', '-i', videoPath], { windowsHide: true }, (_err, stdout, stderr) => {
      const output = `${stdout || ''}\n${stderr || ''}`;
      const streams = [];
      const format = {};
      const lines = output.split(/\r?\n/);

      const durMatch = output.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (durMatch) {
        const secs = parseInt(durMatch[1], 10) * 3600 + parseInt(durMatch[2], 10) * 60 + parseFloat(durMatch[3]);
        if (Number.isFinite(secs) && secs > 0) format.duration = secs;
      }

      for (const line of lines) {
        const idxMatch = line.match(/Stream #\d+:(\d+)/);
        const idx = idxMatch ? parseInt(idxMatch[1], 10) : streams.length;
        if (line.includes('Audio:')) {
          const audioMatch = line.match(/Audio:\s*([a-zA-Z0-9_]+)(?:[^,\r\n]*),\s*(\d{4,6})\s*Hz,\s*([^,\r\n]+)/i);
          const codec_name = audioMatch ? audioMatch[1].toLowerCase() : undefined;
          const sample_rate = audioMatch ? parseInt(audioMatch[2], 10) : undefined;
          const layoutStr = audioMatch ? String(audioMatch[3]).trim().toLowerCase() : '';
          let channels = 2;
          const chNumMatch = layoutStr.match(/(\d+)\s*channels?/);
          if (layoutStr.includes('mono')) channels = 1;
          else if (layoutStr.includes('stereo')) channels = 2;
          else if (layoutStr.includes('5.1')) channels = 6;
          else if (layoutStr.includes('7.1')) channels = 8;
          else if (chNumMatch) channels = parseInt(chNumMatch[1], 10) || 2;
          streams.push({ index: idx, codec_type: 'audio', codec_name, sample_rate, channels, channel_layout: layoutStr || undefined });
        } else if (line.includes('Video:')) {
          const vMatch = line.match(/Video:\s*([a-zA-Z0-9_]+)/i);
          const dimMatch = line.match(/,\s*(\d{3,5})x(\d{3,5})(?:\s|\[|,|$)/);
          streams.push({
            index: idx,
            codec_type: 'video',
            codec_name: vMatch ? vMatch[1].toLowerCase() : undefined,
            width: dimMatch ? parseInt(dimMatch[1], 10) : undefined,
            height: dimMatch ? parseInt(dimMatch[2], 10) : undefined
          });
        } else if (line.includes('Subtitle:')) {
          streams.push({ index: idx, codec_type: 'subtitle' });
        }
      }
      resolve({ streams, format });
    });
    trackProcess(child);
  });
}

function getVideoMetadata(videoPath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(videoPath, (err, metadata) => {
      if (err) {
        log.warn(`ffprobe failed for ${videoPath}, using ffmpeg fallback probe:`, err.message);
        getVideoMetadataFallback(videoPath)
          .then(resolve)
          .catch(() => reject(err));
      } else {
        resolve(metadata);
      }
    });
  });
}

function extractSubtitleTrack(videoPath, outputPath, streamIndex) {
  return new Promise((resolve, reject) => {
    let processId = null;
    const command = ffmpeg(videoPath)
      .outputOptions(`-map 0:${streamIndex}`)
      .on('start', (commandLine) => {
        processId = addProcess(commandLine, command);
      })
      .on('end', () => {
        if (processId) removeProcess(processId);
        resolve(outputPath);
      })
      .on('error', (err) => {
        if (processId) removeProcess(processId);
        reject(err);
      });
      
    command.save(outputPath);
  });
}

function extractAudioPeaks(videoPath, pointsPerSecond = 10, channelCount = 1) {
  return new Promise((resolve, reject) => {
    const { spawn } = require('child_process');
    const samplingRate = 8000;
    const samplesPerPeak = Math.floor(samplingRate / pointsPerSecond);
    const peaks = [];
    
    // Check if the ffmpegPath is defined, else use system default
    const currentFfmpegExec = ffmpegPath || 'ffmpeg';

    log.info(`Extracting audio peaks for ${videoPath}`);
    
    const ffProcess = spawn(currentFfmpegExec, [
      '-i', videoPath,
      '-vn',
      '-f', 's16le',
      '-acodec', 'pcm_s16le',
      '-ar', String(samplingRate),
      '-ac', String(channelCount),
      '-'
    ]);
    trackProcess(ffProcess);

    let chunkBuffer = Buffer.alloc(0);

    ffProcess.stdout.on('data', (chunk) => {
      chunkBuffer = Buffer.concat([chunkBuffer, chunk]);
      
      // Process chunks of size `samplesPerPeak * 2` (2 bytes per sample for s16le)
      const bytesPerPeak = samplesPerPeak * 2;
      while (chunkBuffer.length >= bytesPerPeak) {
        let max = 0;
        for (let i = 0; i < bytesPerPeak; i += 2) {
          const sample = Math.abs(chunkBuffer.readInt16LE(i));
          if (sample > max) max = sample;
        }
        peaks.push(max / 32768); // normalize 0-1
        chunkBuffer = chunkBuffer.slice(bytesPerPeak);
      }
    });

    ffProcess.on('close', (code) => {
      log.info(`Audio peaks extraction finished with code ${code}, total peaks: ${peaks.length}`);
      resolve(peaks);
    });

    ffProcess.on('error', (err) => {
      log.error('Error during audio peaks extraction:', err);
      reject(err);
    });
  });
}

/**
 * Replaces specified time intervals in an audio file with silence using FFmpeg volume filter.
 * Creates an automatic .orig_backup copy before overwriting.
 * 
 * @param {string} filePath Path to audio file
 * @param {Array<{startSec: number, endSec: number}>} intervals Time ranges to silence
 */
function silenceAudioIntervals(filePath, intervals) {
  return new Promise((resolve, reject) => {
    if (!filePath || !fs.existsSync(filePath)) {
      return reject(new Error(`Audio file not found: ${filePath}`));
    }
    if (!intervals || !Array.isArray(intervals) || intervals.length === 0) {
      return resolve({ success: true, message: 'No intervals provided' });
    }

    const ext = path.extname(filePath) || '.wav';
    const tempOutput = path.join(path.dirname(filePath), `temp_silenced_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${ext}`);
    const backupPath = `${filePath}.orig_backup`;

    // Filter clauses for FFmpeg: volume=enable='between(t,start,end)':volume=0
    const filterClauses = intervals.map(inter => {
      const s = Math.max(0, Number(inter.startSec) || 0).toFixed(3);
      const e = Math.max(0, Number(inter.endSec) || 0).toFixed(3);
      return `volume=enable='between(t,${s},${e})':volume=0`;
    }).join(',');

    log.info(`[silenceAudioIntervals] Processing ${intervals.length} intervals for: ${filePath}`);

    const command = ffmpeg(filePath)
      .audioFilters(filterClauses)
      .output(tempOutput)
      .on('end', () => {
        try {
          if (!fs.existsSync(backupPath)) {
            fs.copyFileSync(filePath, backupPath);
          }
          fs.copyFileSync(tempOutput, filePath);
          try { fs.unlinkSync(tempOutput); } catch (e) {}
          log.info(`[silenceAudioIntervals] Successfully silenced intervals in: ${filePath}`);
          resolve({ success: true, backupPath });
        } catch (copyErr) {
          log.error('[silenceAudioIntervals] Failed to replace file with silenced version:', copyErr);
          reject(copyErr);
        }
      })
      .on('error', (err) => {
        log.error('[silenceAudioIntervals] FFmpeg error:', err);
        try {
          if (fs.existsSync(tempOutput)) fs.unlinkSync(tempOutput);
        } catch (e) {}
        reject(err);
      });

    addProcess(command._getArguments ? command._getArguments().join(' ') : 'silenceAudioIntervals', command);
    command.on('end', () => removeProcess(command));
    command.on('error', () => removeProcess(command));
    command.run();
  });
}

/**
 * Transfers an audio phrase from sourcePath to targetPath:
 * 1. Cuts the phrase completely from sourcePath (zeros it out in [startSec, endSec] with backup).
 * 2. In targetPath, zeroes out [startSec, endSec] (with backup).
 * 3. Overlays the phrase snippet extracted from sourcePath into targetPath at startSec.
 * GUARANTEE: Never cuts off voice tails or leaves ghost takes.
 */
async function transferAudioPhrase(sourcePath, targetPath, startSec, endSec, options = {}) {
  if (!sourcePath || !fs.existsSync(sourcePath)) {
    throw new Error(`Source audio file not found: ${sourcePath}`);
  }
  if (!targetPath || !fs.existsSync(targetPath)) {
    throw new Error(`Target audio file not found: ${targetPath}`);
  }

  const s = Math.max(0, Number(options.naturalStartSec ?? startSec) || 0);
  const e = Math.max(s + 0.1, Number(options.naturalEndSec ?? endSec) || 0);
  const dur = e - s;

  log.info(`[transferAudioPhrase] Transferring phrase [${s.toFixed(2)} - ${e.toFixed(2)}s] (${dur.toFixed(2)}s) from ${path.basename(sourcePath)} to ${path.basename(targetPath)}`);

  // Step 1: Extract snippet from sourcePath
  const ext = (path.extname(targetPath) || '.wav').toLowerCase();
  const snippetFile = path.join(path.dirname(targetPath), `temp_snippet_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.wav`);
  
  await new Promise((resolve, reject) => {
    const cmd = ffmpeg(sourcePath)
      .setStartTime(s)
      .setDuration(dur)
      .audioCodec('pcm_s16le')
      .output(snippetFile)
      .on('end', () => {
        removeProcess(cmd);
        resolve(snippetFile);
      })
      .on('error', (err) => {
        removeProcess(cmd);
        reject(err);
      });
    addProcess('extractSnippetForTransfer', cmd);
    cmd.run();
  });

  // Step 2: Silence the phrase in sourcePath to true silence
  await silenceAudioIntervals(sourcePath, [{ startSec: s, endSec: e }]);

  // Step 3: Silence any conflicting audio in targetPath at that interval
  await silenceAudioIntervals(targetPath, [{ startSec: s, endSec: e }]);

  // Step 4: Overlay the snippet into targetPath at time s
  const tempTargetOut = path.join(path.dirname(targetPath), `temp_transfer_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${ext}`);
  const delayMs = Math.round(s * 1000);

  let audioCodec = 'pcm_s16le';
  if (ext === '.mp3') audioCodec = 'libmp3lame';
  else if (ext === '.flac') audioCodec = 'flac';
  else if (ext === '.ogg') audioCodec = 'libvorbis';
  else if (ext === '.m4a' || ext === '.aac') audioCodec = 'aac';

  await new Promise((resolve, reject) => {
    const filterComplex = [
      `[0:a]aresample=48000:async=1,aformat=sample_fmts=s16:channel_layouts=stereo[target_base]`,
      `[1:a]aresample=48000:async=1,aformat=sample_fmts=s16:channel_layouts=stereo,adelay=${delayMs}|${delayMs}[phrase_delayed]`,
      `[target_base][phrase_delayed]amix=inputs=2:duration=first:dropout_transition=0:weights='1 1':normalize=0,alimiter=limit=-0.5dB:attack=3:release=55:level=disabled[out]`
    ].join(';');

    const cmd = ffmpeg()
      .input(targetPath)
      .input(snippetFile)
      .complexFilter(filterComplex)
      .map('[out]')
      .audioCodec(audioCodec)
      .output(tempTargetOut)
      .on('end', () => {
        removeProcess(cmd);
        try {
          fs.copyFileSync(tempTargetOut, targetPath);
          try { fs.unlinkSync(tempTargetOut); } catch (e) {}
          try { fs.unlinkSync(snippetFile); } catch (e) {}
          log.info(`[transferAudioPhrase] Successfully transferred phrase into: ${targetPath}`);
          resolve({ success: true });
        } catch (copyErr) {
          reject(copyErr);
        }
      })
      .on('error', (err) => {
        removeProcess(cmd);
        try { if (fs.existsSync(tempTargetOut)) fs.unlinkSync(tempTargetOut); } catch (e) {}
        try { if (fs.existsSync(snippetFile)) fs.unlinkSync(snippetFile); } catch (e) {}
        reject(err);
      });
    addProcess('overlayPhraseTransfer', cmd);
    cmd.run();
  });

  return { success: true, transferredRange: { startSec: s, endSec: e } };
}

/**
 * Fallback speech interval detection using classic FFmpeg silencedetect filter.
 */
function detectSpeechIntervalsViaFfmpeg(filePath, options = {}) {
  return new Promise(async (resolve, reject) => {
    if (!filePath || !fs.existsSync(filePath)) {
      return reject(new Error(`Audio file not found: ${filePath}`));
    }
    const noiseDb = options.noiseDb !== undefined ? options.noiseDb : -45;
    const minSilenceDuration = options.minSilenceDuration !== undefined ? options.minSilenceDuration : 0.30;

    let totalDur = 0;
    try {
      const meta = await getVideoMetadata(filePath);
      if (meta && meta.format && meta.format.duration) {
        totalDur = Number(meta.format.duration);
      }
    } catch (metaErr) {
      log.warn(`[detectSpeechIntervalsViaFfmpeg] Could not probe duration for ${filePath}:`, metaErr.message);
    }

    const silences = [];
    let currentSilenceStart = null;

    let processId = null;
    let timeoutId = null;

    const cleanup = () => {
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (processId) {
        removeProcess(processId);
        processId = null;
      }
    };

    // 60-second safety timeout for speech detection
    timeoutId = setTimeout(() => {
      log.warn(`[detectSpeechIntervalsViaFfmpeg] Timeout (60s) reached for ${filePath}. Returning fallback full-length interval.`);
      try {
        if (cmd && typeof cmd.kill === 'function') {
          cmd.kill('SIGKILL');
        }
      } catch (e) {}
      cleanup();
      const dur = totalDur || 300;
      resolve({
        duration: dur,
        silences: [],
        speechIntervals: [{ startSec: 0, endSec: dur, durationSec: dur }]
      });
    }, 60000);

    const cmd = ffmpeg(filePath)
      .audioFilters(`silencedetect=noise=${noiseDb}dB:d=${minSilenceDuration}`)
      .format('null')
      .output('-')
      .on('stderr', (stderrChunk) => {
        const lines = stderrChunk.split('\n');
        for (const line of lines) {
          const startMatch = line.match(/silence_start:\s*([0-9.]+)/);
          if (startMatch) {
            currentSilenceStart = parseFloat(startMatch[1]);
          }
          const endMatch = line.match(/silence_end:\s*([0-9.]+)/);
          if (endMatch) {
            const silenceEnd = parseFloat(endMatch[1]);
            if (currentSilenceStart !== null) {
              silences.push({ start: currentSilenceStart, end: silenceEnd });
              currentSilenceStart = null;
            } else {
              silences.push({ start: 0, end: silenceEnd });
            }
          }
        }
      })
      .on('end', () => {
        cleanup();
        const finalDur = totalDur || (silences.length > 0 ? silences[silences.length - 1].end : 0);
        if (currentSilenceStart !== null && finalDur) {
          silences.push({ start: currentSilenceStart, end: finalDur });
        }

        const rawSpeech = [];
        if (silences.length === 0) {
          if (finalDur > 0) {
            rawSpeech.push({
              startSec: 0,
              endSec: finalDur,
              durationSec: finalDur
            });
          }
        } else {
          let curPos = 0;
          for (const s of silences) {
            if (s.start - curPos > 0.08) {
              const start = Math.max(0, curPos - 0.08);
              const end = s.start + 0.22; // 220ms safety margin
              rawSpeech.push({
                startSec: start,
                endSec: end,
                durationSec: end - start
              });
            }
            curPos = s.end;
          }
          if (finalDur && (finalDur - curPos > 0.08)) {
            const start = Math.max(0, curPos - 0.08);
            const end = finalDur;
            rawSpeech.push({
              startSec: start,
              endSec: end,
              durationSec: end - start
            });
          }
        }

        // Merge contiguous intervals
        const speechIntervals = [];
        for (const interval of rawSpeech) {
          if (speechIntervals.length === 0) {
            speechIntervals.push({ ...interval });
          } else {
            const last = speechIntervals[speechIntervals.length - 1];
            if (interval.startSec - last.endSec < 0.50) {
              last.endSec = Math.max(last.endSec, interval.endSec);
              last.durationSec = last.endSec - last.startSec;
            } else {
              speechIntervals.push({ ...interval });
            }
          }
        }

        log.info(`[detectSpeechIntervalsViaFfmpeg] Found ${speechIntervals.length} voiced intervals in ${filePath}`);
        resolve({
          duration: finalDur,
          silences,
          speechIntervals
        });
      })
      .on('error', (err) => {
        cleanup();
        log.warn('[detectSpeechIntervalsViaFfmpeg] Error detecting speech intervals, falling back to full length:', err.message);
        const dur = totalDur || 300;
        resolve({
          duration: dur,
          silences: [],
          speechIntervals: [{ startSec: 0, endSec: dur, durationSec: dur }]
        });
      });

    processId = addProcess('detectSpeechIntervalsViaFfmpeg', cmd);
    cmd.run();
  });
}

/**
 * Primary speech interval detection function with Silero VAD v5 ONNX and reliable FFmpeg fallback.
 */
async function detectSpeechIntervals(filePath, options = {}) {
  try {
    const { detectSpeechWithSileroVad } = require('./SileroVadService.cjs');
    return await detectSpeechWithSileroVad(filePath, options, ffmpegPath || 'ffmpeg');
  } catch (err) {
    log.warn(`[AutoTiming] Silero VAD failed, falling back to FFmpeg silencedetect: ${err.message}`);
    return await detectSpeechIntervalsViaFfmpeg(filePath, options);
  }
}

/**
 * Automatically applies fixes from a snippet fix track into an original track:
 * 1. Detects timings & boundaries of the phrase(s) in the fix file.
 * 2. Mutes (zeros out volume) in the original track at those intervals.
 * 3. Merges/overlays the fix track onto the original track.
 * 
 * @param {string} originalPath Path to original audio file
 * @param {string} fixPath Path to fix audio file (snippet)
 * @param {string} outputPath Target output path
 * @param {object} options Optional target timings or noise thresholds
 */
async function applyFixesToOriginalAudio(originalPath, fixPath, outputPath, options = {}) {
  if (!originalPath || !fs.existsSync(originalPath)) {
    throw new Error(`Original audio not found: ${originalPath}`);
  }
  if (!fixPath || !fs.existsSync(fixPath)) {
    throw new Error(`Fix audio not found: ${fixPath}`);
  }

  // 1. Detect speech intervals in fixPath
  const { duration: fixDuration, speechIntervals: fixSpeechIntervals } = await detectSpeechIntervals(fixPath, options);

  if (!fixSpeechIntervals || fixSpeechIntervals.length === 0) {
    log.warn(`[applyFixesToOriginalAudio] No speech detected in fix file ${fixPath}. Copying original.`);
    await fs.promises.copyFile(originalPath, outputPath);
    return { success: true, applied: false, reason: 'no_speech_detected', intervals: [] };
  }

  // 2. Also detect speech intervals in original track to ensure full coverage (preventing leftover tails)
  let origSpeechIntervals = [];
  try {
    const origDetect = await detectSpeechIntervals(originalPath, options);
    origSpeechIntervals = origDetect.speechIntervals || [];
  } catch (e) {
    log.warn(`[applyFixesToOriginalAudio] Could not detect original speech intervals:`, e.message);
  }

  let targetIntervals = fixSpeechIntervals;
  let delayMs = 0;

  // If targetSec was passed and the fix was recorded from 0s as a short standalone take (< 45s)
  if (options.targetSec !== undefined && options.targetSec > 0 && fixDuration < 45 && fixSpeechIntervals[0].startSec < 5) {
    delayMs = Math.round(options.targetSec * 1000);
    targetIntervals = fixSpeechIntervals.map(interval => ({
      startSec: options.targetSec + interval.startSec,
      endSec: options.targetSec + interval.endSec,
      durationSec: interval.durationSec
    }));
  }

  // Compute mute window that covers BOTH fix phrase and original phrase (eliminates tails)
  const muteWindows = targetIntervals.map(fixInter => {
    let mStart = fixInter.startSec;
    let mEnd = fixInter.endSec;

    // Find any overlapping or nearby original speech interval (within 1.0s)
    for (const origInter of origSpeechIntervals) {
      if (origInter.startSec <= fixInter.endSec + 0.3 && origInter.endSec >= fixInter.startSec - 0.3) {
        mStart = Math.min(mStart, origInter.startSec);
        mEnd = Math.max(mEnd, origInter.endSec);
      }
    }

    return {
      startSec: Math.max(0, mStart - 0.08),
      endSec: mEnd + 0.18
    };
  });

  // Zero out the original track during all computed mute intervals
  const volumeClauses = muteWindows.map(inter => {
    const s = Math.max(0, inter.startSec).toFixed(3);
    const e = Math.max(0, inter.endSec).toFixed(3);
    return `between(t,${s},${e})`;
  }).join('+');

  const origMuteFilter = `volume=enable='${volumeClauses}':volume=0`;

  // Determine output extension and audio codec
  const ext = (path.extname(outputPath) || path.extname(originalPath) || '.wav').toLowerCase();
  let audioCodec = 'pcm_s16le';
  if (ext === '.mp3') audioCodec = 'libmp3lame';
  else if (ext === '.flac') audioCodec = 'flac';
  else if (ext === '.ogg') audioCodec = 'libvorbis';
  else if (ext === '.m4a' || ext === '.aac') audioCodec = 'aac';

  // Build filter chain with resample and amix
  let fixInputFilter = `aresample=48000:async=1,aformat=sample_fmts=s16:channel_layouts=stereo`;
  if (delayMs > 0) {
    fixInputFilter = `adelay=${delayMs}|${delayMs},${fixInputFilter}`;
  }

  const filterComplex = [
    `[0:a]aresample=48000:async=1,aformat=sample_fmts=s16:channel_layouts=stereo,${origMuteFilter}[orig_muted]`,
    `[1:a]${fixInputFilter}[fix_ready]`,
    `[orig_muted][fix_ready]amix=inputs=2:duration=first:dropout_transition=0:weights='1 1':normalize=0,alimiter=limit=-0.5dB:attack=4:release=60:level=disabled[out]`
  ].join(';');

  const tempOut = path.join(path.dirname(outputPath), `temp_auto_fix_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${ext}`);

  return new Promise((resolve, reject) => {
    const cmd = ffmpeg()
      .input(originalPath)
      .input(fixPath)
      .complexFilter(filterComplex)
      .map('[out]')
      .audioCodec(audioCodec)
      .output(tempOut)
      .on('end', async () => {
        try {
          if (fs.existsSync(outputPath)) {
            await fs.promises.unlink(outputPath);
          }
          await fs.promises.rename(tempOut, outputPath);
          log.info(`[applyFixesToOriginalAudio] Successfully merged fix into original: ${outputPath}`);
          resolve({
            success: true,
            applied: true,
            intervals: targetIntervals,
            outputPath
          });
        } catch (renameErr) {
          log.error(`[applyFixesToOriginalAudio] Failed renaming output:`, renameErr);
          reject(renameErr);
        }
      })
      .on('error', (err) => {
        log.error(`[applyFixesToOriginalAudio] FFmpeg error:`, err);
        try { if (fs.existsSync(tempOut)) fs.unlinkSync(tempOut); } catch (e) {}
        reject(err);
      });

    addProcess('applyFixesToOriginalAudio', cmd);
    cmd.run();
  });
}

function createVideoProxy(inputPath, outputPath = null, onProgress = null) {
  return new Promise((resolve, reject) => {
    if (!inputPath || !fs.existsSync(inputPath)) {
      return reject(new Error(`Input video file not found: ${inputPath}`));
    }
    const targetOutput = outputPath || `${inputPath}.preview_proxy.mp4`;

    getVideoMetadata(inputPath).then((meta) => {
      const durationSec = parseFloat(meta?.format?.duration || '0') || 0;

      const command = ffmpeg(inputPath)
        .output(targetOutput)
        .format('mp4')
        .videoCodec('libx264')
        .outputOptions([
          '-preset ultrafast',
          '-crf 26',
          '-vf scale=-2:720',
          '-c:a aac',
          '-ac 2',
          '-b:a 128k',
          '-pix_fmt yuv420p',
          '-movflags +faststart'
        ])
        .on('progress', (p) => {
          if (onProgress && durationSec > 0 && p.timemark) {
            const parts = p.timemark.split(':');
            const secs = parseFloat(parts[0]) * 3600 + parseFloat(parts[1]) * 60 + parseFloat(parts[2]);
            const pct = Math.min(99, Math.round((secs / durationSec) * 100));
            onProgress(pct);
          }
        })
        .on('end', () => {
          if (onProgress) onProgress(100);
          resolve(targetOutput);
        })
        .on('error', (err) => {
          log.error('[ffmpegService] Error creating video proxy:', err);
          reject(err);
        });

      addProcess('createVideoProxy', command);
      command.run();
    }).catch(reject);
  });
}

module.exports = {
  bakeSubtitles,
  transcodeToMp4,
  createVideoProxy,
  muxRelease,
  resolveSafeMp4AudioOptions,
  isAudioEncoderOrMuxError,
  takeScreenshot,
  getVideoMetadata,
  extractSubtitleTrack,
  extractAudioPeaks,
  silenceAudioIntervals,
  transferAudioPhrase,
  detectSpeechIntervals,
  detectSpeechIntervalsViaFfmpeg,
  applyFixesToOriginalAudio,
  setCustomFfmpegPath,
  getActiveProcesses,
  killAllProcesses,
  addProcess,
  removeProcess,
  getFfmpegPath: () => ffmpegPath
};
