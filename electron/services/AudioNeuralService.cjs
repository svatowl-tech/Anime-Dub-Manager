const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const fsPromises = fs.promises;
const log = require('electron-log');
const { app } = require('electron');
const { trackProcess } = require('../lib/ProcessTracker.cjs');
const EnvironmentManager = require('./EnvironmentManager.cjs');
const {
  getMirrorManifestUrl,
  getMirrorAssetBaseUrl,
  resolveRegistryPath,
} = require('../lib/modelValidator.cjs');

class AudioNeuralService {
  constructor() {
    this._cachedEnvStatus = null;
    this._activeJobs = new Set();
    this._activeVst3EditorStateFiles = new Set();
  }

  /**
   * Immediately aborts all running Python AI sidecar processes
   */
  abortAll() {
    for (const job of Array.from(this._activeJobs)) {
      try {
        job.abort();
      } catch (e) {}
    }
    this._activeJobs.clear();
  }

  /**
   * Resolves absolute path to audio_ai_processor.py.
   * Always extracts/synchronizes the latest bundled version to userData/sidecars
   * and updates any stale sidecars in ai_env so that external python.exe can execute it directly on disk.
   */
  getSidecarScriptPath() {
    const userData = typeof app !== 'undefined' && app.getPath ? app.getPath('userData') : process.cwd();
    const targetScript = path.join(userData, 'sidecars', 'audio_ai_processor.py');
    const aiEnvSidecarScript = path.join(userData, 'ai_env', 'sidecars', 'audio_ai_processor.py');

    // 1. Look for the application's latest bundled sidecar script
    const appBundledCandidates = [
      path.join(__dirname, 'audio_ai_processor.py'),
      path.join(__dirname, '..', 'sidecars', 'audio_ai_processor.py'),
      path.join(process.cwd(), 'electron', 'services', 'audio_ai_processor.py'),
      path.join(process.cwd(), 'electron', 'sidecars', 'audio_ai_processor.py'),
    ];

    if (process.resourcesPath) {
      appBundledCandidates.unshift(path.join(process.resourcesPath, 'app.asar.unpacked', 'electron', 'sidecars', 'audio_ai_processor.py'));
      appBundledCandidates.unshift(path.join(process.resourcesPath, 'app.asar.unpacked', 'electron', 'services', 'audio_ai_processor.py'));
      appBundledCandidates.push(path.join(process.resourcesPath, 'electron', 'services', 'audio_ai_processor.py'));
      appBundledCandidates.push(path.join(process.resourcesPath, 'electron', 'sidecars', 'audio_ai_processor.py'));
      appBundledCandidates.push(path.join(process.resourcesPath, 'audio_ai_processor.py'));
    }

    let sourceContent = null;
    let fallbackContent = null;
    for (const cand of appBundledCandidates) {
      if (cand && fs.existsSync(cand)) {
        try {
          const content = fs.readFileSync(cand, 'utf8');
          if (content && content.length > 500) {
            if (!fallbackContent || content.length > fallbackContent.length) {
              fallbackContent = content;
            }
            if (
              content.includes('--noise_reduction_db') &&
              content.includes('vst3_open_editor') &&
              content.includes('VST3_WAVESHELL_V7') &&
              content.includes('HTDEMUCS_SAFE_SEGMENT_V8') &&
              content.includes('INWORLD_VOICE_ISOLATOR_V9') &&
              content.includes('INWORLD_NATIVE_CHUNK_V10') &&
              content.includes('DFN3_CPU_INPUT_V11') &&
              content.includes('TORCH_CPU_NUMPY_SAFE_V12')
            ) {
              sourceContent = content;
              break;
            }
          }
        } catch (e) {}
      }
    }
    if (!sourceContent && fallbackContent) {
      sourceContent = fallbackContent;
    }

    // 2. If bundled master source found, sync to disk so Python can run the latest code
    if (sourceContent) {
      try {
        fs.mkdirSync(path.dirname(targetScript), { recursive: true });
        fs.writeFileSync(targetScript, sourceContent, 'utf8');
        log.info(`[AudioNeuralService] Synchronized sidecar script to ${targetScript}`);
      } catch (e) {}

      // Also overwrite the stale copy in ai_env/sidecars if it exists
      try {
        if (fs.existsSync(path.dirname(aiEnvSidecarScript))) {
          fs.writeFileSync(aiEnvSidecarScript, sourceContent, 'utf8');
          log.info(`[AudioNeuralService] Updated ai_env sidecar script at ${aiEnvSidecarScript}`);
        }
      } catch (e) {}

      return targetScript;
    }

    // 3. Fallbacks
    if (fs.existsSync(targetScript)) {
      this._sanitizeSidecarScript(targetScript);
      return targetScript;
    }
    if (fs.existsSync(aiEnvSidecarScript)) {
      this._sanitizeSidecarScript(aiEnvSidecarScript);
      return aiEnvSidecarScript;
    }

    return path.join(__dirname, 'audio_ai_processor.py');
  }

  /**
   * Очищает целевой скрипт на диске от устаревших meta_path хуков (_TorchTestingFinder)
   * и гарантирует наличие актуальных аргументов CLI (--noise_reduction_db, --post_filter, parse_known_args, HTDEMUCS_SAFE_SEGMENT_V8).
   */
  _sanitizeSidecarScript(scriptPath) {
    if (!scriptPath || !fs.existsSync(scriptPath)) return;
    try {
      const code = fs.readFileSync(scriptPath, 'utf8');
      if (
        code.includes('_TorchTestingFinder') ||
        code.includes('_TestingDynamicShim') ||
        code.includes('process_func(chunk, sr)') ||
        !code.includes('airwindows_restore') ||
        !code.includes('loudness_norm') ||
        !code.includes('_match_audio_length') ||
        !code.includes('--noise_reduction_db') ||
        !code.includes('--post_filter') ||
        !code.includes('parse_known_args') ||
        !code.includes('VST3_WAVESHELL_V7') ||
        !code.includes('HTDEMUCS_SAFE_SEGMENT_V8') ||
        !code.includes('INWORLD_VOICE_ISOLATOR_V9') ||
        !code.includes('INWORLD_NATIVE_CHUNK_V10')
      ) {
        const bundledCandidates = [
          path.join(__dirname, 'audio_ai_processor.py'),
          path.join(__dirname, '..', 'sidecars', 'audio_ai_processor.py'),
          path.join(process.cwd(), 'electron', 'services', 'audio_ai_processor.py'),
          path.join(process.cwd(), 'electron', 'sidecars', 'audio_ai_processor.py')
        ];
        if (process.resourcesPath) {
          bundledCandidates.unshift(path.join(process.resourcesPath, 'app.asar.unpacked', 'electron', 'sidecars', 'audio_ai_processor.py'));
          bundledCandidates.unshift(path.join(process.resourcesPath, 'app.asar.unpacked', 'electron', 'services', 'audio_ai_processor.py'));
          bundledCandidates.push(path.join(process.resourcesPath, 'electron', 'sidecars', 'audio_ai_processor.py'));
        }
        for (const c of bundledCandidates) {
          if (fs.existsSync(c)) {
            try {
              const fresh = fs.readFileSync(c, 'utf8');
              if (
                fresh &&
                !fresh.includes('_TorchTestingFinder') &&
                fresh.includes('VST3_WAVESHELL_V7') &&
                fresh.includes('HTDEMUCS_SAFE_SEGMENT_V8') &&
                fresh.includes('INWORLD_VOICE_ISOLATOR_V9') &&
                fresh.includes('INWORLD_NATIVE_CHUNK_V10')
              ) {
                fs.writeFileSync(scriptPath, fresh, 'utf8');
                log.info(`[AudioNeuralService] Скрипт ${scriptPath} обновлен на актуальную версию.`);
                break;
              }
            } catch (e) {}
          }
        }
      }
    } catch (err) {
      log.warn('[AudioNeuralService] Ошибка при санитации скрипта:', err);
    }
  }

  /**
   * Spawns Python sidecar CLI process directly without cmd.exe / shell: true
   * and handles streaming stdout / stderr / progress.
   */
  async _runPythonSidecar(args, { onProgress, onLog, abortSignal, operationName = 'AudioNeural', allowGuiWindow = false, timeoutMs = 0 }) {
    const pythonPath = EnvironmentManager.getPythonPath();
    const scriptPath = this.getSidecarScriptPath();

    // Превентивное восстановление torch/testing/_internal/common_dtype.py и SciPy/NumPy 2.x совместимости на диске
    try {
      const pyDir = path.dirname(pythonPath);
      EnvironmentManager._ensureTorchTestingIntegrity(pyDir);
      EnvironmentManager._ensureTorchTestingIntegrity(path.dirname(pyDir));
      EnvironmentManager._ensureScipyNumpyIntegrity(pyDir);
      EnvironmentManager._ensureScipyNumpyIntegrity(path.dirname(pyDir));
    } catch (e) {}

    // Гарантированная санитация скрипта процессора
    this._sanitizeSidecarScript(scriptPath);

    const pythonExists = Boolean(pythonPath && fs.existsSync(pythonPath));
    const scriptExists = Boolean(scriptPath && fs.existsSync(scriptPath));

    if (onLog) {
      onLog(`[Neural AI Диагностика] Интерпретатор: ${pythonPath} (найден: ${pythonExists ? 'Да' : 'НЕТ'})`, 'info');
      onLog(`[Neural AI Диагностика] Скрипт процессора: ${scriptPath} (найден: ${scriptExists ? 'Да' : 'НЕТ'})`, 'info');
    }

    if (!pythonExists) {
      const errMsg = `Интерпретатор Python не найден по указанному пути: "${pythonPath}". Проверьте путь или переустановите AI-окружение в настройках.`;
      if (onLog) onLog(`❌ [Neural AI Ошибка] ${errMsg}`, 'error');
      throw new Error(errMsg);
    }

    if (!scriptExists) {
      const errMsg = `Скрипт нейросетевого процессора не найден: "${scriptPath}".`;
      if (onLog) onLog(`❌ [Neural AI Ошибка] ${errMsg}`, 'error');
      throw new Error(errMsg);
    }

    if (!EnvironmentManager._isPythonExecutableWorking(pythonPath)) {
      const errDetail = `Python (${pythonPath}) недоступен или поврежден (код ошибки ENOENT/Crash). ` +
        `Убедитесь, что AI-окружение установлено в настройках или установите Python 3.10+ в систему.`;
      if (onLog) onLog(`❌ [Neural AI Ошибка] ${errDetail}`, 'error');
      throw new Error(errDetail);
    }

    const fullArgs = [scriptPath, ...args];
    const displayCmd = `"${pythonPath}" "${scriptPath}" ${args.map(a => `"${a}"`).join(' ')}`;

    if (onLog) {
      onLog(`[Neural AI] Запуск команды: ${displayCmd}`, 'info');
    }
    log.info(`[AudioNeuralService] Spawning directly (shell: false): ${displayCmd}`);

    return new Promise((resolve, reject) => {
      let isSettled = false;
      let lastProgress = 0;
      let resultData = null;
      let stdoutBuffer = '';
      let stderrBuffer = '';

      // Prepend python dir and pythonBaseDir to PATH so all native DLLs (CUDA/Torch/SoundFile) resolve cleanly
      const pythonDir = path.dirname(pythonPath);
      const pythonBaseDir = path.dirname(pythonDir);
      const extraPaths = [pythonDir, pythonBaseDir];
      if (process.platform === 'win32') {
        extraPaths.push(path.join(pythonBaseDir, 'Library', 'bin'));
      }
      const delimiter = path.delimiter || (process.platform === 'win32' ? ';' : ':');
      const updatedPath = `${extraPaths.join(delimiter)}${delimiter}${process.env.PATH || ''}`;

      // Propagate AI_env site-packages to PYTHONPATH
      const sitePackages = EnvironmentManager.getPythonSitePackagesDirs(pythonPath);
      const existingPythonPath = process.env.PYTHONPATH || '';
      const fullPythonPath = sitePackages.length > 0 
        ? `${sitePackages.join(delimiter)}${delimiter}${existingPythonPath}`
        : existingPythonPath;

      if (onLog && sitePackages.length > 0) {
        onLog(`[Neural AI] Подключены библиотеки нейросети (${sitePackages.length}): ${sitePackages.join('; ')}`, 'info');
      }

      const { applyLegacyCpuEnv } = require('../lib/cpuCompat.cjs');
      const env = applyLegacyCpuEnv({
        ...process.env,
        SystemRoot: process.env.SystemRoot || (process.platform === 'win32' ? 'C:\\Windows' : undefined),
        ComSpec: process.env.ComSpec || (process.platform === 'win32' ? 'C:\\Windows\\system32\\cmd.exe' : undefined),
        PATH: updatedPath,
        PYTHONPATH: fullPythonPath,
        PYTHONUNBUFFERED: '1',
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        TORCH_HOME: path.join(typeof app !== 'undefined' && app.getPath ? app.getPath('userData') : process.cwd(), 'models', 'torch'),
        HF_HOME: path.join(typeof app !== 'undefined' && app.getPath ? app.getPath('userData') : process.cwd(), 'models', 'huggingface'),
        ADM_AI_MODELS_MANIFEST_URL: process.env.ADM_AI_MODELS_MANIFEST_URL || getMirrorManifestUrl(),
        ADM_AI_MODELS_ASSET_BASE_URL: process.env.ADM_AI_MODELS_ASSET_BASE_URL || getMirrorAssetBaseUrl(),
        ADM_AI_MODELS_REGISTRY_PATH: process.env.ADM_AI_MODELS_REGISTRY_PATH || resolveRegistryPath(),
      });

      // Determine safe working directory: NEVER use a path inside an app.asar
      let workingDir = path.dirname(scriptPath);
      if (workingDir.includes('.asar')) {
        workingDir = typeof app !== 'undefined' && app.getPath ? app.getPath('userData') : process.cwd();
      }

      // Launch python executable directly without cmd.exe / shell: true
      const child = spawn(pythonPath, fullArgs, {
        cwd: workingDir,
        env,
        shell: false,
        windowsHide: !allowGuiWindow
      });

      // Track process for emergency SIGKILL cancellation
      trackProcess(child, operationName);

      let timeoutHandle = null;
      const jobHandle = {
        operationName,
        abort: (reasonMsg) => {
          if (!isSettled) {
            isSettled = true;
            if (timeoutHandle) clearTimeout(timeoutHandle);
            this._activeJobs.delete(jobHandle);
            try {
              if (process.platform === 'win32' && child.pid) {
                spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
              } else {
                child.kill('SIGKILL');
              }
            } catch (e) {}
            reject(new Error(reasonMsg || `Операция «${operationName}» остановлена пользователем.`));
          }
        }
      };
      this._activeJobs.add(jobHandle);

      if (timeoutMs && timeoutMs > 0) {
        timeoutHandle = setTimeout(() => {
          jobHandle.abort(`Превышено время ожидания операции «${operationName}» (${Math.round(timeoutMs / 1000)} сек).`);
        }, timeoutMs);
      }

      if (abortSignal) {
        abortSignal.addEventListener('abort', () => {
          jobHandle.abort();
        });
      }

      let stdoutLineRemainder = '';
      const processStdoutLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line) return;

        if (line.startsWith('PROGRESS:')) {
          const numStr = line.replace('PROGRESS:', '').trim();
          const pct = parseFloat(numStr);
          if (!isNaN(pct)) {
            lastProgress = pct;
            if (onProgress) {
              onProgress({ percent: Math.round(pct), message: `${operationName}: ${Math.round(pct)}%` });
            }
          }
        } else if (line.startsWith('LOG:')) {
          const msg = line.replace('LOG:', '').trim();
          if (onLog) onLog(msg, 'info');
        } else if (line.startsWith('DEVICE:')) {
          const dev = line.replace('DEVICE:', '').trim();
          if (onLog) onLog(`Используемое аппаратное ускорение: ${dev}`, 'info');
        } else if (line.startsWith('RESULT:')) {
          try {
            resultData = JSON.parse(line.replace('RESULT:', '').trim());
          } catch (e) {}
        } else if (line.startsWith('VST3_INFO_JSON:')) {
          try {
            resultData = JSON.parse(line.replace('VST3_INFO_JSON:', '').trim());
          } catch (e) {}
        } else if (line.startsWith('VST3_EDITOR_SAVED_JSON:')) {
          try {
            resultData = JSON.parse(line.replace('VST3_EDITOR_SAVED_JSON:', '').trim());
          } catch (e) {}
        } else if (line.startsWith('VST3_PREVIEW_JSON:')) {
          try {
            resultData = JSON.parse(line.replace('VST3_PREVIEW_JSON:', '').trim());
          } catch (e) {}
        } else if (line.startsWith('ENV_STATUS:')) {
          try {
            resultData = JSON.parse(line.replace('ENV_STATUS:', '').trim());
          } catch (e) {}
        } else {
          if (onLog) onLog(line, 'info');
        }
      };

      child.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stdoutBuffer += text;
        const combined = stdoutLineRemainder + text;
        const lines = combined.split('\n');
        stdoutLineRemainder = lines.pop() || '';

        for (const rawLine of lines) {
          processStdoutLine(rawLine);
        }
      });

      child.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stderrBuffer += text;
        if (onLog) onLog(`[Python STDERR] ${text.trim()}`, 'warn');
      });

      child.on('error', (err) => {
        this._activeJobs.delete(jobHandle);
        if (!isSettled) {
          isSettled = true;
          log.error(`[AudioNeuralService] Child process error: ${err.message}`);
          const msg = `Не удалось запустить Python-окружение (${pythonPath}): ${err.message}. Проверьте наличие Python 3.10+ или переустановите AI_env в настройках.`;
          if (onLog) onLog(`❌ [Neural AI Ошибка запуска] ${msg}`, 'error');
          reject(new Error(msg));
        }
      });

      child.on('close', (code) => {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        this._activeJobs.delete(jobHandle);
        if (isSettled) return;
        isSettled = true;

        if (stdoutLineRemainder) {
          processStdoutLine(stdoutLineRemainder);
          stdoutLineRemainder = '';
        }

        if (code === 0) {
          log.info(`[AudioNeuralService] ${operationName} finished successfully.`);
          resolve(resultData || { success: true });
        } else {
          const tailStderr = (stderrBuffer || stdoutBuffer).slice(-1200);
          const errMessage = `Скрипт ${operationName} завершился с кодом ошибки ${code}.\nДетали:\n${tailStderr}`;
          log.error(`[AudioNeuralService] ${errMessage}`);
          if (onLog) onLog(`❌ [Neural AI Сбой] ${errMessage}`, 'error');
          reject(new Error(errMessage));
        }
      });
    });
  }

  /**
   * Diagnostic environment check for DeepFilterNet & Demucs
   */
  async checkEnvironment() {
    try {
      const res = await this._runPythonSidecar(['--mode', 'check_env'], {
        operationName: 'CheckEnvironment'
      });
      this._cachedEnvStatus = res;
      return res;
    } catch (e) {
      return {
        torch: false,
        deepfilternet: false,
        demucs: false,
        onnxruntime: false,
        safetensors: false,
        inworld_voice_isolator: false,
        error: e.message
      };
    }
  }

  /**
   * Neural AI Speech Denoising (DeepFilterNet 3 ONNX / VR Architecture Denoise)
   */
  async denoiseAudio({ inputPath, outputPath, modelPath = null, modelId = 'deepfilternet3', noiseReductionDb = 18.0, attenuationLimitDb = 24.0, postFilter = false, sensitivity = 5.0, wetDryBlend = 100.0, onProgress, onLog, abortSignal }) {
    if (!fs.existsSync(inputPath)) {
      throw new Error(`Входной файл не существует: ${inputPath}`);
    }

    await fsPromises.mkdir(path.dirname(outputPath), { recursive: true });

    const args = [
      '--mode', 'denoise',
      '--input', inputPath,
      '--output', outputPath,
      '--model_id', String(modelId),
      '--noise_reduction_db', String(noiseReductionDb),
      '--attenuation_limit_db', String(attenuationLimitDb),
      '--post_filter', String(Boolean(postFilter)),
      '--sensitivity', String(sensitivity),
      '--wet_dry_blend', String(wetDryBlend)
    ];

    if (modelPath && fs.existsSync(modelPath)) {
      args.push('--model_path', modelPath);
    }

    await this._runPythonSidecar(args, {
      onProgress,
      onLog,
      abortSignal,
      operationName: `Neural Denoise [${modelId}]`
    });

    return outputPath;
  }

  /**
   * Neural AI 48 kHz Voice Isolation & Speech Denoising (Inworld Voice Isolator v1)
   * https://github.com/inworld-ai/voice-isolator
   */
  async isolateVoiceInworld({
    inputPath,
    outputPath,
    modelPath = null,
    modelId = 'inworld_voice_isolator',
    isolatorMode = 'offline',
    lookaheadFrames = 2,
    wetDryBlend = 100.0,
    onProgress,
    onLog,
    abortSignal
  }) {
    if (!fs.existsSync(inputPath)) {
      throw new Error(`Входной файл не существует: ${inputPath}`);
    }

    await fsPromises.mkdir(path.dirname(outputPath), { recursive: true });

    const safeMode = isolatorMode === 'streaming' ? 'streaming' : 'offline';
    const rawLa = Number(lookaheadFrames ?? 2);
    const allowedLookahead = [0, 2, 4];
    const safeLookahead = allowedLookahead.reduce((best, cand) =>
      Math.abs(cand - rawLa) < Math.abs(best - rawLa) ? cand : best
    , 2);
    const args = [
      '--mode', 'inworld_voice_isolator',
      '--input', inputPath,
      '--output', outputPath,
      '--model_id', String(modelId),
      '--isolator_mode', safeMode,
      '--lookahead_frames', String(safeLookahead),
      '--wet_dry_blend', String(Math.max(10, Math.min(100, Number(wetDryBlend ?? 100.0))))
    ];

    if (modelPath && fs.existsSync(modelPath)) {
      args.push('--model_path', modelPath);
    }

    await this._runPythonSidecar(args, {
      onProgress,
      onLog,
      abortSignal,
      operationName: `Inworld Voice Isolator [${safeMode}]`
    });

    return outputPath;
  }

  /**
   * Universal Voice Timbre & Frequency Response Harmonization (Match EQ to Studio Standard)
   */
  async matchVoiceTimbre({ inputPath, outputPath, matchIntensity = 75, targetProfile = 'studio_neutral', subBassCutoff = 75, airLimitDb = 3.0, smoothness = 3, onProgress, onLog, abortSignal }) {
    if (!fs.existsSync(inputPath)) {
      throw new Error(`Входной файл не существует: ${inputPath}`);
    }

    await fsPromises.mkdir(path.dirname(outputPath), { recursive: true });

    const args = [
      '--mode', 'voice_timbre_match',
      '--input', inputPath,
      '--output', outputPath,
      '--match_intensity', String(matchIntensity),
      '--target_profile', String(targetProfile),
      '--sub_bass_cutoff', String(subBassCutoff),
      '--air_limit_db', String(airLimitDb),
      '--smoothness', String(smoothness)
    ];

    await this._runPythonSidecar(args, {
      onProgress,
      onLog,
      abortSignal,
      operationName: `Voice Timbre Match EQ [${targetProfile}]`
    });

    return outputPath;
  }

  /**
   * Neural AI Room & Flutter Echo Dereverberation (DeepFilterNet3 / Reverb HQ FoxJoy ONNX / UVR De-Echo Normal / Aggressive)
   */
  async dereverbAudio({ inputPath, outputPath, modelPath = null, modelId = 'uvr_deecho_normal', reverbReduction = 0.8, sensitivity = 1.0, wetDryBlend = 100.0, onProgress, onLog, abortSignal }) {
    if (!fs.existsSync(inputPath)) {
      throw new Error(`Входной файл не существует: ${inputPath}`);
    }

    await fsPromises.mkdir(path.dirname(outputPath), { recursive: true });

    const args = [
      '--mode', 'dereverb',
      '--input', inputPath,
      '--output', outputPath,
      '--model_id', String(modelId),
      '--reverb_reduction', String(reverbReduction),
      '--sensitivity', String(sensitivity),
      '--wet_dry_blend', String(wetDryBlend)
    ];

    if (modelPath && fs.existsSync(modelPath)) {
      args.push('--model_path', modelPath);
    }

    await this._runPythonSidecar(args, {
      onProgress,
      onLog,
      abortSignal,
      operationName: `Neural Dereverb [${modelId}]`
    });

    return outputPath;
  }

  /**
   * Neural AI Stem Separation (Demucs v4, MDX-Net ONNX, RoFormer, Kim, Karaoke)
   */
  async separateStems({ inputPath, outputDir, model = 'htdemucs', modelName, modelPath = null, modelId = 'htdemucs', shifts = 1, overlap = 0.25, stems = 'both', prefix = '', onProgress, onLog, abortSignal }) {
    if (!fs.existsSync(inputPath)) {
      throw new Error(`Входной файл не существует: ${inputPath}`);
    }

    await fsPromises.mkdir(outputDir, { recursive: true });

    const selectedModel = modelName || model || 'htdemucs';
    const args = [
      '--mode', 'separate',
      '--input', inputPath,
      '--output_dir', outputDir,
      '--model_name', selectedModel,
      '--model_id', String(modelId),
      '--shifts', String(shifts),
      '--overlap', String(overlap),
      '--stems', stems,
      '--prefix', prefix
    ];

    if (modelPath && fs.existsSync(modelPath)) {
      args.push('--model_path', modelPath);
    }

    const result = await this._runPythonSidecar(args, {
      onProgress,
      onLog,
      abortSignal,
      operationName: `Neural Stem Separation [${selectedModel}]`
    });

    return result;
  }

  /**
   * VoiceFixer Neural Harmonic Restorer (High-frequency harmonic synthesizer & formant presence)
   */
  async voiceFixer({ inputPath, outputPath, modelPath = null, airBandBoostDb = 3.5, harmonicSaturation = 0.45, formantClarity = 0.65, warmTubeEmulation = true, subBassProtect = true, onProgress, onLog, abortSignal }) {
    if (!fs.existsSync(inputPath)) {
      throw new Error(`Входной файл не существует: ${inputPath}`);
    }

    await fsPromises.mkdir(path.dirname(outputPath), { recursive: true });

    const args = [
      '--mode', 'voicefixer',
      '--input', inputPath,
      '--output', outputPath,
      '--air_boost', String(airBandBoostDb),
      '--saturation', String(harmonicSaturation),
      '--clarity', String(formantClarity),
      '--warm_tube', String(warmTubeEmulation),
      '--sub_bass', String(subBassProtect)
    ];

    if (modelPath && fs.existsSync(modelPath)) {
      args.push('--model_path', modelPath);
    }

    await this._runPythonSidecar(args, {
      onProgress,
      onLog,
      abortSignal,
      operationName: 'VoiceFixer Harmonic Restorer'
    });

    return outputPath;
  }

  /**
   * Spotify Pedalboard Studio Voice DSP Engine
   * (Voice EQ, Vocal Compressor, De-Esser, Reverb, Limiter, Master Strip)
   */
  async processPedalboardDsp({ inputPath, outputPath, moduleId = 'voice_master_strip', params = {}, onProgress, onLog, abortSignal }) {
    if (!fs.existsSync(inputPath)) {
      throw new Error(`Входной файл не существует: ${inputPath}`);
    }

    await fsPromises.mkdir(path.dirname(outputPath), { recursive: true });

    const args = [
      '--mode', 'pedalboard_dsp',
      '--input', inputPath,
      '--output', outputPath,
      '--model_id', moduleId,
      '--params_json', JSON.stringify({ ...params, moduleId })
    ];

    await this._runPythonSidecar(args, {
      onProgress,
      onLog,
      abortSignal,
      operationName: `Pedalboard DSP [${moduleId}]`
    });

    return outputPath;
  }

  /**
   * Airwindows DSP Suite (DeEss, Pop, Slew3, VoiceTrick / Density)
   */
  async processAirwindowsDsp({ inputPath, outputPath, moduleId = 'airwindows_restore', params = {}, onProgress, onLog, abortSignal }) {
    if (!fs.existsSync(inputPath)) {
      throw new Error(`Входной файл не существует: ${inputPath}`);
    }

    await fsPromises.mkdir(path.dirname(outputPath), { recursive: true });

    const mode = moduleId === 'airwindows_saturate' ? 'airwindows_saturate' : (moduleId === 'airwindows_dsp' ? 'airwindows_dsp' : 'airwindows_restore');
    const enableRestore = mode === 'airwindows_restore' || mode === 'airwindows_dsp';
    const enableSaturate = mode === 'airwindows_saturate' || mode === 'airwindows_dsp';

    const deessVal = enableRestore ? (params.deessIntensity ?? params.deess_intensity ?? 0.50) : 0.0;
    const popVal = enableRestore ? (params.popIntensity ?? params.pop_intensity ?? 0.50) : 0.0;
    const slewVal = enableRestore ? (params.slewIntensity ?? params.slew_intensity ?? 0.40) : 0.0;
    const densityVal = enableSaturate ? (params.densityDrive ?? params.density_drive ?? 0.40) : 0.0;

    const args = [
      '--mode', mode,
      '--input', inputPath,
      '--output', outputPath,
      '--model_id', moduleId,
      '--deess_intensity', String(deessVal),
      '--pop_intensity', String(popVal),
      '--slew_intensity', String(slewVal),
      '--density_drive', String(densityVal),
      '--params_json', JSON.stringify({ ...params, moduleId, mode })
    ];

    await this._runPythonSidecar(args, {
      onProgress,
      onLog,
      abortSignal,
      operationName: `Airwindows DSP [${moduleId}]`
    });

    return outputPath;
  }

  /**
   * Aeneas Forced Alignment (Audio & Subtitles Synchronization)
   */
  async aeneasAlign({ inputPath, subtitlesJsonPath, outputPath, language = 'ru', onProgress, onLog, abortSignal }) {
    if (!fs.existsSync(inputPath)) {
      throw new Error(`Входной файл не существует: ${inputPath}`);
    }

    const args = [
      '--mode', 'aeneas_align',
      '--input', inputPath,
      '--subtitles_json', subtitlesJsonPath,
      '--language', language
    ];

    if (outputPath) {
      args.push('--output', outputPath);
    }

    const res = await this._runPythonSidecar(args, {
      onProgress,
      onLog,
      abortSignal,
      operationName: 'Aeneas Forced Alignment'
    });

    return res;
  }

  /**
   * Montreal Forced Aligner (MFA) Phonetic Lipsync Analysis
   */
  async mfaAnalyze({ dubAudioPath, origAudioPath = '', subtitlesJsonPath, outputPath, acousticModel = 'russian_mfa', dictionary = 'russian_mfa', minTimeStretch = 0.75, maxTimeStretch = 1.35, maxDriftMs = 50.0, onProgress, onLog, abortSignal }) {
    if (!fs.existsSync(dubAudioPath)) {
      throw new Error(`Файл дубляжа не существует: ${dubAudioPath}`);
    }

    const args = [
      '--mode', 'mfa_analyze',
      '--dub_audio', dubAudioPath,
      '--orig_audio', origAudioPath || '',
      '--subtitles_json', subtitlesJsonPath,
      '--acoustic_model', acousticModel,
      '--dictionary', dictionary,
      '--min_time_stretch', String(minTimeStretch),
      '--max_time_stretch', String(maxTimeStretch),
      '--max_drift_ms', String(maxDriftMs)
    ];

    if (outputPath) {
      args.push('--output', outputPath);
    }

    const res = await this._runPythonSidecar(args, {
      onProgress,
      onLog,
      abortSignal,
      operationName: 'MFA Phonetic Lipsync Analysis'
    });

    return res;
  }

  /**
   * EBU R128 Loudness Normalization (pyloudnorm)
   */
  async loudnessNorm({ inputPath, outputPath, targetLufs = -23.0, truePeak = -1.0, modeType = 'track', maxGainDb = 10.0, onProgress, onLog, abortSignal }) {
    if (!fs.existsSync(inputPath)) {
      throw new Error(`Входной файл не существует: ${inputPath}`);
    }

    const args = [
      '--mode', 'loudness_norm',
      '--input', inputPath,
      '--output', outputPath,
      '--target_lufs', String(targetLufs),
      '--true_peak', String(truePeak),
      '--mode_type', modeType,
      '--max_gain_db', String(maxGainDb)
    ];

    const res = await this._runPythonSidecar(args, {
      onProgress,
      onLog,
      abortSignal,
      operationName: `EBU R128 Loudness Norm (${targetLufs} LUFS)`
    });

    return res;
  }

  _abortActiveVst3Inspections() {
    try {
      for (const job of Array.from(this._activeJobs)) {
        if (job && typeof job.operationName === 'string' && job.operationName.startsWith('Инспекция VST3')) {
          job.abort('Прервано для запуска основного окна/обработки VST3');
        }
      }
    } catch (_) {}
  }

  /**
   * Batch-enumerates sub-plugins inside multi-plugin VST3 shell containers (e.g. WaveShell1-VST3*.vst3)
   */
  async listVst3ShellSubPlugins(vst3Paths = []) {
    const validPaths = (Array.isArray(vst3Paths) ? vst3Paths : []).filter((p) => p && fs.existsSync(p));
    if (validPaths.length === 0) return {};

    const args = [
      '--mode', 'vst3_list_shells',
      '--params_json', JSON.stringify({ vst3Paths: validPaths })
    ];

    try {
      const res = await this._runPythonSidecar(args, {
        operationName: 'Инспекция VST3 контейнеров (WaveShell)',
        timeoutMs: 12000
      });
      return (res && res.shells && typeof res.shells === 'object') ? res.shells : {};
    } catch (err) {
      log.warn('[AudioNeuralService] Предупреждение при чтении суб-плагинов WaveShell:', err.message);
      return {};
    }
  }

  /**
   * Inspects a 64-bit VST3 plugin bundle/file and returns metadata, sub-plugins, and parameters
   */
  async inspectVst3Plugin({ vst3Path, subPluginName = '', stateFile = '', onLog, abortSignal }) {
    if (!vst3Path || !fs.existsSync(vst3Path)) {
      throw new Error(`VST3 плагин не найден по пути: ${vst3Path}`);
    }

    const args = [
      '--mode', 'vst3_inspect',
      '--vst3_path', vst3Path,
      '--sub_plugin_name', subPluginName || '',
      '--state_file', stateFile || ''
    ];

    return await this._runPythonSidecar(args, {
      onLog,
      abortSignal,
      operationName: `Инспекция VST3 [${path.basename(vst3Path)}]`,
      timeoutMs: 10000
    });
  }

  /**
   * Opens the native OS VST3 GUI window (plugin.show_editor()) and saves the resulting binary raw_state to stateFile
   */
  async openVst3NativeEditor({ vst3Path, subPluginName = '', stateFile, onLog, abortSignal }) {
    if (!vst3Path || !fs.existsSync(vst3Path)) {
      throw new Error(`VST3 плагин не найден по пути: ${vst3Path}`);
    }
    if (!stateFile) {
      throw new Error('Не указан файл состояния (.vststate) для сохранения настроек VST3 плагина.');
    }

    this._abortActiveVst3Inspections();
    await fsPromises.mkdir(path.dirname(stateFile), { recursive: true });

    const args = [
      '--mode', 'vst3_open_editor',
      '--vst3_path', vst3Path,
      '--sub_plugin_name', subPluginName || '',
      '--state_file', stateFile
    ];

    this._activeVst3EditorStateFiles.add(stateFile);
    try {
      return await this._runPythonSidecar(args, {
        onLog,
        abortSignal,
        allowGuiWindow: true,
        operationName: `Нативный интерфейс VST3 [${subPluginName || path.basename(vst3Path)}]`
      });
    } finally {
      this._activeVst3EditorStateFiles.delete(stateFile);
      try {
        const sig = `${stateFile}.close_signal`;
        if (fs.existsSync(sig)) fs.unlinkSync(sig);
      } catch (_) {}
    }
  }

  /**
   * Signals any open VST3 native editor window to cleanly close and save its binary raw_state (.vststate)
   */
  async closeActiveVst3Editor({ stateFile = '' } = {}) {
    const targets = new Set(this._activeVst3EditorStateFiles);
    if (stateFile) targets.add(stateFile);

    let signaled = 0;
    for (const sf of targets) {
      if (!sf) continue;
      try {
        const sigFile = `${sf}.close_signal`;
        await fsPromises.mkdir(path.dirname(sigFile), { recursive: true });
        await fsPromises.writeFile(sigFile, 'CLOSE', 'utf8');
        signaled++;
      } catch (e) {
        log.warn('[AudioNeuralService] Не удалось записать close_signal для VST3 окна:', e.message);
      }
    }
    return { success: true, signaled };
  }

  /**
   * Renders a fast 5-15s active speech preview snippet (Before Dry WAV + After Wet WAV) through a VST3 plugin
   */
  async previewVst3Snippet({
    inputPath,
    outputPath,
    dryOutputPath,
    vst3Path,
    subPluginName = '',
    stateFile = '',
    paramsJson = null,
    snippetStartSec = -1,
    snippetDurationSec = 12,
    wetMixPercent = 100,
    outputGainDb = 0,
    onProgress,
    onLog,
    abortSignal
  }) {
    if (!inputPath || !fs.existsSync(inputPath)) {
      throw new Error(`Входная аудиодорожка для превью не найдена: ${inputPath}`);
    }
    if (!vst3Path || !fs.existsSync(vst3Path)) {
      throw new Error(`VST3 плагин не найден по пути: ${vst3Path}`);
    }

    await fsPromises.mkdir(path.dirname(outputPath), { recursive: true });

    const args = [
      '--mode', 'vst3_preview_snippet',
      '--input', inputPath,
      '--output', outputPath,
      '--dry_output', dryOutputPath || '',
      '--vst3_path', vst3Path,
      '--sub_plugin_name', subPluginName || '',
      '--state_file', stateFile || '',
      '--snippet_start_sec', String(snippetStartSec ?? -1),
      '--snippet_duration_sec', String(snippetDurationSec ?? 12),
      '--wet_mix_percent', String(wetMixPercent ?? 100),
      '--output_gain_db', String(outputGainDb ?? 0)
    ];

    if (paramsJson) {
      args.push('--params_json', typeof paramsJson === 'string' ? paramsJson : JSON.stringify(paramsJson));
    }

    return await this._runPythonSidecar(args, {
      onProgress,
      onLog,
      abortSignal,
      operationName: `Превью VST3 [${path.basename(vst3Path)}]`
    });
  }

  /**
   * Processes a full audio track through a 64-bit VST3 plugin using its binary raw_state (.vststate)
   */
  async processVst3Plugin({
    inputPath,
    outputPath,
    vst3Path,
    subPluginName = '',
    stateFile = '',
    paramsJson = null,
    wetMixPercent = 100,
    outputGainDb = 0,
    resetBetweenTracks = true,
    onProgress,
    onLog,
    abortSignal
  }) {
    if (!inputPath || !fs.existsSync(inputPath)) {
      throw new Error(`Входной аудиофайл не существует: ${inputPath}`);
    }
    if (!vst3Path || !fs.existsSync(vst3Path)) {
      throw new Error(`VST3 плагин не найден по пути: ${vst3Path}`);
    }

    await fsPromises.mkdir(path.dirname(outputPath), { recursive: true });

    const args = [
      '--mode', 'vst3_process',
      '--input', inputPath,
      '--output', outputPath,
      '--vst3_path', vst3Path,
      '--sub_plugin_name', subPluginName || '',
      '--state_file', stateFile || '',
      '--wet_mix_percent', String(wetMixPercent ?? 100),
      '--output_gain_db', String(outputGainDb ?? 0),
      '--reset_between_tracks', resetBetweenTracks === false ? 'false' : 'true'
    ];

    if (paramsJson) {
      args.push('--params_json', typeof paramsJson === 'string' ? paramsJson : JSON.stringify(paramsJson));
    }

    return await this._runPythonSidecar(args, {
      onProgress,
      onLog,
      abortSignal,
      operationName: `VST3 Обработка [${path.basename(vst3Path)}]`
    });
  }
}

module.exports = new AudioNeuralService();
