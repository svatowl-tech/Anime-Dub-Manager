const { ipcMain, app, dialog } = require('electron');
const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');
const log = require('electron-log');
const { wrapIpcHandler } = require('../lib/IpcWrapper.cjs');
const MixingPipelineService = require('../services/MixingPipelineService.cjs');
const AudioNeuralService = require('../services/AudioNeuralService.cjs');

function registerMixingHandlers(getData, mainWindow) {
  const getWin = () => (typeof mainWindow === 'function' ? mainWindow() : mainWindow);

  const sendProgress = (channel, data) => {
    const win = getWin();
    if (win && !win.isDestroyed()) {
      win.webContents.send(channel, data);
    }
  };

  const createLogSender = (defaultStepId = null) => {
    return (msg, level = 'info', meta = null) => {
      const timestamp = new Date().toISOString();
      const payload = {
        stepId: defaultStepId,
        message: typeof msg === 'string' ? msg : JSON.stringify(msg),
        level: level || 'info',
        meta: meta || null,
        timestamp
      };
      sendProgress('mixing-log', payload);
      // Also log to Node.js backend console
      const prefix = defaultStepId ? `[MixingController:${defaultStepId}]` : '[MixingController]';
      if (level === 'error') {
        console.error(`${prefix} ❌ ${payload.message}`, meta || '');
      } else if (level === 'warn') {
        console.warn(`${prefix} ⚠️ ${payload.message}`, meta || '');
      } else {
        console.log(`${prefix} ${payload.message}`, meta || '');
      }
    };
  };

  ipcMain.handle('mixing-get-module-database', wrapIpcHandler(async () => {
    return {
      success: true,
      moduleDatabase: MixingPipelineService.getModuleDatabase()
    };
  }));

  ipcMain.handle('mixing-get-status', wrapIpcHandler(async (event, { episode, targetDir } = {}) => {
    if (!episode) {
      return {
        success: true,
        workingDir: '',
        manifest: null,
        rolesVolumeMap: {},
        timingMetadata: null,
        moduleDatabase: MixingPipelineService.getModuleDatabase()
      };
    }
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    console.log(`[MixingController] get-status: episode=${episode?.number || 'unknown'}, targetDir=${targetDir || 'default'}`);
    return await MixingPipelineService.getStatus({ episode, targetDir, baseDir });
  }));

  ipcMain.handle('create-video-preview-proxy', wrapIpcHandler(async (event, { videoPath, outputPath }) => {
    if (!videoPath) throw new Error('videoPath обязателен для создания MP4-прокси');
    const { createVideoProxy } = require('../services/ffmpegService.cjs');
    const onProgress = (percent) => {
      try {
        if (!event.sender.isDestroyed()) {
          event.sender.send('video-proxy-progress', { videoPath, percent });
        }
      } catch (e) {
        log.debug('[MixingController] Skipped video-proxy-progress event:', e.message);
      }
    };
    const proxyPath = await createVideoProxy(videoPath, outputPath, onProgress);
    return { success: true, proxyPath };
  }));

  ipcMain.handle('mixing-save-pipeline-config', wrapIpcHandler(async (event, { episode, targetDir, pipeline }) => {
    if (!episode || !pipeline) throw new Error('Параметры серии и конвейера обязательны');
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    console.log(`[MixingController] save-pipeline-config: ${pipeline.length} шагов`);
    return await MixingPipelineService.savePipelineConfig({ episode, targetDir, baseDir, pipeline });
  }));

  ipcMain.handle('mixing-save-timing-metadata', wrapIpcHandler(async (event, { episode, targetDir, timingMetadata }) => {
    if (!episode || !timingMetadata) throw new Error('Параметры серии и данных тайминга обязательны');
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    console.log(`[MixingController] save-timing-metadata: сохранение карты громкостей фраз тайминга`);
    return await MixingPipelineService.saveTimingMetadata({ episode, targetDir, baseDir, timingMetadata });
  }));

  ipcMain.handle('mixing-refresh-sources', wrapIpcHandler(async (event, { episode, targetDir }) => {
    if (!episode) throw new Error('Параметр серии обязателен');
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    console.log(`[MixingController] refresh-sources: пересканирование исходных файлов серии`);
    return await MixingPipelineService.rescanAndExtractSources({ episode, targetDir, baseDir });
  }));

  ipcMain.handle('mixing-import-sound-engineer-files', wrapIpcHandler(async (event, params) => {
    const { episode, targetDir, skipConversion, smartExport, additionalProcessing, autoApplyFixes, includeSubtitles, autoTiming } = params;
    if (!episode) throw new Error('Параметр серии обязателен');

    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    const projectsData = await getData('projects.json');
    const participantsData = await getData('participants.json');

    const onProgress = (p) => {
      sendProgress('mixing-progress', p);
    };

    const onLog = createLogSender('import');

    onLog(`Инициализация импорта файлов звукорежиссера для серии #${episode.number || 1}...`, 'info', { params });

    return await MixingPipelineService.importSoundEngineerFiles({
      episode,
      targetDir,
      baseDir,
      config,
      projectsData,
      participantsData,
      skipConversion: !!skipConversion,
      smartExport: !!smartExport,
      additionalProcessing: !!additionalProcessing,
      autoApplyFixes: autoApplyFixes !== false,
      includeSubtitles: includeSubtitles !== false,
      autoTiming: autoTiming !== false,
      selectedTrackIds: Array.isArray(params?.selectedTrackIds) ? params.selectedTrackIds : null,
      onProgress,
      onLog
    });
  }));

  ipcMain.handle('mixing-inspect-se-tracks', wrapIpcHandler(async (event, params) => {
    const { episode, workingDir, sourceStepId } = params || {};
    if (!episode) return { tracks: [], sourceStepTitle: '' };
    const config = await getData('config.json').catch(() => ({}));
    const baseDir = config.baseDir || app.getPath('userData');
    return await MixingPipelineService.inspectTracksForSoundEngineerExport({
      episode,
      workingDir,
      baseDir,
      sourceStepId: sourceStepId || 'latest'
    });
  }));

  ipcMain.handle('mixing-export-to-sound-engineer', wrapIpcHandler(async (event, params) => {
    const {
      episode,
      workingDir,
      targetDir,
      sourceStepId,
      skipConversion,
      includeSubtitles,
      additionalProcessing,
      selectedTrackPaths
    } = params || {};

    if (!episode) throw new Error('Не выбрана серия для экспорта звукорежиссеру');

    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    const projectsData = await getData('projects.json');
    const participantsData = await getData('participants.json');

    const onProgress = (p) => {
      sendProgress('mixing-progress', { stepId: 'export_se', ...p });
    };

    const onLog = createLogSender('export_se');

    onLog(`Запуск экспорта обработанных дорожек звукорежиссеру для серии #${episode.number || 1}...`, 'info', { params });

    return await MixingPipelineService.exportProcessedToSoundEngineer({
      episode,
      workingDir,
      targetDir,
      baseDir,
      config,
      projectsData,
      participantsData,
      sourceStepId: sourceStepId || 'latest',
      skipConversion: !!skipConversion,
      includeSubtitles: includeSubtitles !== false,
      additionalProcessing: !!additionalProcessing,
      selectedTrackPaths: Array.isArray(selectedTrackPaths) ? selectedTrackPaths : null,
      onProgress,
      onLog
    });
  }));

  ipcMain.handle('mixing-run-step', wrapIpcHandler(async (event, { episode, targetDir, stepId }) => {
    if (!episode || !stepId) throw new Error('Не указаны обязательные параметры (episode, stepId)');
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');

    const onProgress = (p) => {
      sendProgress('mixing-progress', { stepId, ...p });
    };

    const onLog = (msg, level = 'info', meta = null) => {
      createLogSender(stepId)(msg, level, meta);
    };

    return await MixingPipelineService.runStep({
      episode,
      targetDir,
      baseDir,
      stepId,
      onProgress,
      onLog
    });
  }));

  ipcMain.handle('mixing-run-all-steps', wrapIpcHandler(async (event, { episode, targetDir }) => {
    if (!episode) throw new Error('Параметр серии обязателен');
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');

    const onProgress = (p) => {
      sendProgress('mixing-progress', p);
    };

    const onLog = createLogSender('pipeline');

    return await MixingPipelineService.runAllSteps({
      episode,
      targetDir,
      baseDir,
      onProgress,
      onLog
    });
  }));

  ipcMain.handle('mixing-abort', wrapIpcHandler(async (event, { episode, targetDir } = {}) => {
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    const onLog = createLogSender('abort');
    onLog('⏹ Пользователь запросил принудительную остановку сведения...', 'warn');
    return await MixingPipelineService.abortProcessing({ episode, targetDir, baseDir });
  }));

  ipcMain.handle('mixing-clear-step', wrapIpcHandler(async (event, { episode, targetDir, stepId, trackPath, filePath }) => {
    if (!episode || !stepId) throw new Error('Не указаны обязательные параметры (episode, stepId)');
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    const onLog = createLogSender(stepId);
    const singleFile = trackPath || filePath || null;
    onLog(singleFile ? `🗑 Удаление обработанной дорожки "${path.basename(singleFile)}" из шага...` : '🧹 Очистка всех результатов выбранного шага...', 'info');
    return await MixingPipelineService.clearStepOutput({
      episode,
      targetDir,
      baseDir,
      stepId,
      trackPath: singleFile,
      filePath: singleFile
    });
  }));

  ipcMain.handle('mixing-update-step-tracks', wrapIpcHandler(async (event, { episode, targetDir, stepId, action, trackKey, trackPaths, slotId, excludedTrackKeys, customInputTracks, applyToAllSteps }) => {
    if (!episode || !stepId) throw new Error('Не указаны обязательные параметры (episode, stepId)');
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    return await MixingPipelineService.updateStepTracks({
      episode,
      targetDir,
      baseDir,
      stepId,
      action,
      trackKey,
      trackPaths,
      slotId,
      excludedTrackKeys,
      customInputTracks,
      applyToAllSteps
    });
  }));

  ipcMain.handle('mixing-save-final-video', wrapIpcHandler(async (event, { episode, targetDir, destinationPath }) => {
    let dest = destinationPath;
    if (!dest) {
      const win = getWin();
      const saveResult = await dialog.showSaveDialog(win, {
        title: 'Сохранить сведенное видео серии',
        defaultPath: `${episode?.project?.title || 'Project'}_Ep${episode?.number || 1}_release.mp4`,
        filters: [{ name: 'Видео MP4', extensions: ['mp4'] }]
      });
      if (saveResult.canceled || !saveResult.filePath) {
        return { canceled: true };
      }
      dest = saveResult.filePath;
    }

    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');

    return await MixingPipelineService.saveFinalVideo({
      episode,
      targetDir,
      baseDir,
      destinationPath: dest
    });
  }));

  ipcMain.handle('mixing-open-folder', wrapIpcHandler(async (event, { folderPath }) => {
    return await MixingPipelineService.openFolder(folderPath);
  }));

  // Presets of entire pipeline
  ipcMain.handle('mixing-get-pipeline-presets', wrapIpcHandler(async (event) => {
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    return await MixingPipelineService.getPipelinePresets({ baseDir });
  }));

  ipcMain.handle('mixing-save-pipeline-preset', wrapIpcHandler(async (event, { name, description, pipeline }) => {
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    return await MixingPipelineService.savePipelinePreset({ baseDir, name, description, pipeline });
  }));

  ipcMain.handle('mixing-delete-pipeline-preset', wrapIpcHandler(async (event, { presetId }) => {
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    return await MixingPipelineService.deletePipelinePreset({ baseDir, presetId });
  }));

  // Export / Import entire pipeline configuration to / from external JSON file
  ipcMain.handle('mixing-export-pipeline-file', wrapIpcHandler(async (event, { pipeline, defaultName }) => {
    const win = getWin();
    const res = await dialog.showSaveDialog(win, {
      title: 'Сохранить конвейер модулей в файл',
      defaultPath: defaultName || 'mixing_pipeline.json',
      filters: [{ name: 'JSON конфигурация конвейера', extensions: ['json'] }]
    });
    if (res.canceled || !res.filePath) return { canceled: true };
    await fs.writeFile(res.filePath, JSON.stringify(pipeline, null, 2), 'utf8');
    return { canceled: false, filePath: res.filePath };
  }));

  ipcMain.handle('mixing-import-pipeline-file', wrapIpcHandler(async (event, { episode, targetDir }) => {
    const win = getWin();
    const res = await dialog.showOpenDialog(win, {
      title: 'Загрузить конвейер модулей из файла',
      filters: [{ name: 'JSON конфигурация конвейера', extensions: ['json'] }],
      properties: ['openFile']
    });
    if (res.canceled || !res.filePaths || res.filePaths.length === 0) return { canceled: true };
    const filePath = res.filePaths[0];
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const pipeline = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.pipeline) ? parsed.pipeline : null);
    if (!pipeline || pipeline.length === 0) {
      throw new Error('В выбранном файле не найдена валидная цепочка модулей сведения');
    }
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    const saved = await MixingPipelineService.savePipelineConfig({ episode, targetDir, baseDir, pipeline });
    return { canceled: false, filePath, manifest: saved.manifest, pipeline };
  }));

  ipcMain.handle('mixing-reset-pipeline-default', wrapIpcHandler(async (event, { episode, targetDir }) => {
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    const defaultPipeline = MixingPipelineService.createFactoryPipeline();
    const saved = await MixingPipelineService.savePipelineConfig({ episode, targetDir, baseDir, pipeline: defaultPipeline });
    return { success: true, manifest: saved.manifest, pipeline: defaultPipeline };
  }));

  // External Standalone File Import
  ipcMain.handle('mixing-select-external-files', wrapIpcHandler(async (event, { type }) => {
    const win = getWin();
    let filters = [];
    let properties = ['openFile'];

    if (type === 'video') {
      filters = [{ name: 'Видеофайлы', extensions: ['mp4', 'mkv', 'mov', 'avi', 'webm'] }];
    } else if (type === 'subtitles') {
      filters = [{ name: 'Субтитры', extensions: ['ass', 'srt', 'vtt'] }];
    } else if (type === 'audio') {
      filters = [{ name: 'Аудио дорожки', extensions: ['wav', 'mp3', 'flac', 'ogg', 'm4a', 'aac'] }];
      properties = ['openFile', 'multiSelections'];
    }

    const res = await dialog.showOpenDialog(win, {
      title: type === 'video' ? 'Выберите видео серии' : (type === 'subtitles' ? 'Выберите файл субтитров' : 'Выберите аудиодорожки'),
      filters,
      properties
    });

    if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
      return { canceled: true, filePaths: [] };
    }

    return { canceled: false, filePaths: res.filePaths };
  }));

  ipcMain.handle('mixing-import-external-files', wrapIpcHandler(async (event, { episode, targetDir, videoPath, subPath, audioPaths }) => {
    if (!episode) throw new Error('Параметр серии обязателен');
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    const onLog = createLogSender('external_import');
    const onProgress = (p) => {
      sendProgress('mixing-progress', p);
    };
    onLog(`Импорт внешних файлов в сведение: video=${videoPath || 'нет'}, sub=${subPath || 'нет'}, audio=${audioPaths?.length || 0} шт.`, 'info');
    return await MixingPipelineService.importExternalFiles({
      episode,
      targetDir,
      baseDir,
      videoPath,
      subPath,
      audioPaths,
      onProgress,
      onLog
    });
  }));

  // UVR Models Management
  ipcMain.handle('mixing-check-uvr-model', wrapIpcHandler(async (event, { modelId } = {}) => {
    const onLog = createLogSender('model_check');
    onLog(`Проверка статуса модели: ${modelId || 'uvr_denoise_lite'}`, 'debug');
    return await MixingPipelineService.checkUvrModelStatus({ modelId });
  }));

  ipcMain.handle('mixing-download-uvr-model', wrapIpcHandler(async (event, { modelId } = {}) => {
    const onProgress = (p) => {
      sendProgress('mixing-progress', p);
    };
    const onLog = createLogSender(modelId || 'uvr_model');

    return await MixingPipelineService.downloadUvrModel({
      modelId,
      onProgress,
      onLog
    });
  }));
  // Neural AI Processor Handlers (DeepFilterNet3 & Demucs v4)
  ipcMain.handle('neural-check-environment', wrapIpcHandler(async () => {
    return await AudioNeuralService.checkEnvironment();
  }));

  ipcMain.handle('neural-process-denoise', wrapIpcHandler(async (event, params) => {
    const {
      inputPath,
      outputPath,
      modelPath,
      modelId,
      noiseReductionDb,
      attenuationLimitDb,
      postFilter,
      sensitivity,
      wetDryBlend
    } = params;
    const onProgress = (p) => sendProgress('mixing-progress', p);
    const onLog = createLogSender('deepfilternet_denoise');
    return await AudioNeuralService.denoiseAudio({
      inputPath,
      outputPath,
      modelPath,
      modelId,
      noiseReductionDb,
      attenuationLimitDb,
      postFilter,
      sensitivity,
      wetDryBlend,
      onProgress,
      onLog
    });
  }));

  ipcMain.handle('neural-process-dereverb', wrapIpcHandler(async (event, params) => {
    const {
      inputPath,
      outputPath,
      modelPath,
      modelId,
      reverbReduction,
      sensitivity,
      wetDryBlend
    } = params;
    const onProgress = (p) => sendProgress('mixing-progress', p);
    const onLog = createLogSender('deepfilternet_dereverb');
    return await AudioNeuralService.dereverbAudio({
      inputPath,
      outputPath,
      modelPath,
      modelId,
      reverbReduction,
      sensitivity,
      wetDryBlend,
      onProgress,
      onLog
    });
  }));

  ipcMain.handle('neural-process-separation', wrapIpcHandler(async (event, params) => {
    const {
      inputPath,
      outputDir,
      modelName,
      modelPath,
      modelId,
      shifts,
      overlap,
      stems,
      prefix
    } = params;
    const onProgress = (p) => sendProgress('mixing-progress', p);
    const onLog = createLogSender('demucs_separation');
    return await AudioNeuralService.separateStems({
      inputPath,
      outputDir,
      modelName,
      modelPath,
      modelId,
      shifts,
      overlap,
      stems,
      prefix,
      onProgress,
      onLog
    });
  }));

  ipcMain.handle('neural-process-pedalboard', wrapIpcHandler(async (event, params) => {
    const { inputPath, outputPath, moduleId, params: dspParams } = params;
    const onProgress = (p) => sendProgress('mixing-progress', p);
    const onLog = createLogSender('pedalboard_dsp');
    return await AudioNeuralService.processPedalboardDsp({
      inputPath,
      outputPath,
      moduleId: moduleId || 'voice_master_strip',
      params: dspParams || params,
      onProgress,
      onLog
    });
  }));

  ipcMain.handle('neural-process-voicefixer', wrapIpcHandler(async (event, params) => {
    const { inputPath, outputPath, modelPath, airBandBoostDb, harmonicSaturation, formantClarity, warmTubeEmulation, subBassProtect } = params;
    const onProgress = (p) => sendProgress('mixing-progress', p);
    const onLog = createLogSender('voicefixer');
    return await AudioNeuralService.voiceFixer({
      inputPath,
      outputPath,
      modelPath,
      airBandBoostDb,
      harmonicSaturation,
      formantClarity,
      warmTubeEmulation,
      subBassProtect,
      onProgress,
      onLog
    });
  }));

  // ============================================================================
  // VST3 NATIVE PLUGIN Rack & Editor IPC Handlers (iZotope Ozone, FabFilter, etc.)
  // ============================================================================
  const isDesktopHostSupported = () =>
    ['win32', 'darwin', 'linux'].includes(process.platform) &&
    ['x64', 'arm64'].includes(process.arch);

  ipcMain.handle('mixing-scan-vst3-plugins', wrapIpcHandler(async (event, params) => {
    if (!isDesktopHostSupported()) {
      return {
        supported: false,
        platform: process.platform,
        arch: process.arch,
        reason: 'Нативные VST3 плагины поддерживаются только на десктопных ОС (Windows, macOS, Linux x64/arm64).',
        plugins: []
      };
    }
    const { customDirs } = params || {};
    return await MixingPipelineService.scanSystemVst3Plugins({ customDirs });
  }));

  ipcMain.handle('mixing-select-vst3-file', wrapIpcHandler(async () => {
    if (!isDesktopHostSupported()) {
      return {
        canceled: true,
        vst3Path: '',
        reason: 'Выбор VST3 недоступен в текущей песочнице ОС.'
      };
    }
    const isMac = process.platform === 'darwin';
    const result = await dialog.showOpenDialog({
      title: 'Выбрать 64-bit VST3 плагин (.vst3)',
      properties: isMac ? ['openFile', 'openDirectory'] : ['openFile'],
      filters: [
        { name: 'Плагины VST3 (*.vst3)', extensions: ['vst3'] },
        { name: 'Все файлы', extensions: ['*'] }
      ]
    });

    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return { canceled: true, vst3Path: '' };
    }

    const vst3Path = result.filePaths[0];
    const baseName = path.basename(vst3Path, '.vst3');
    return {
      canceled: false,
      vst3Path,
      name: baseName
    };
  }));

  ipcMain.handle('mixing-inspect-vst3-plugin', wrapIpcHandler(async (event, params) => {
    const { vst3Path, subPluginName, stateFile } = params || {};
    const onLog = createLogSender('vst3_inspect');

    if (!isDesktopHostSupported()) {
      return {
        status: 'unsupported_platform',
        supported: false,
        message: 'Инспекция нативных VST3 плагинов не поддерживается в данной среде.',
        parameters: []
      };
    }

    const INSPECT_WATCHDOG_MS = 15000;
    let timeoutId = null;
    try {
      return await Promise.race([
        AudioNeuralService.inspectVst3Plugin({
          vst3Path,
          subPluginName,
          stateFile,
          onLog
        }),
        new Promise((_, reject) => {
          timeoutId = setTimeout(() => {
            onLog(`Превышен лимит времени инспекции VST3 (${INSPECT_WATCHDOG_MS / 1000}с): ${path.basename(vst3Path || '')}`, 'warn');
            reject(new Error(`Таймаут инспекции VST3 плагина (${INSPECT_WATCHDOG_MS / 1000}с). Проверьте, не ожидает ли плагин активации лицензии.`));
          }, INSPECT_WATCHDOG_MS);
        })
      ]);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }));

  ipcMain.handle('mixing-open-vst3-editor', wrapIpcHandler(async (event, params) => {
    const { episode, targetDir, workingDir, stepId, vst3Path, subPluginName, trackKey, stateFile } = params || {};
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    const onLog = createLogSender(stepId || 'vst3_editor');
    return await MixingPipelineService.openVst3NativeEditor({
      episode,
      workingDir: workingDir || targetDir,
      targetDir: targetDir || workingDir,
      baseDir,
      stepId,
      vst3Path,
      subPluginName,
      trackKey,
      stateFile,
      onLog
    });
  }));

  ipcMain.handle('mixing-close-vst3-editor', wrapIpcHandler(async (event, params) => {
    const { episode, targetDir, workingDir, stepId, vst3Path, subPluginName, trackKey, stateFile } = params || {};
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    return await MixingPipelineService.closeVst3PluginEditor({
      episode,
      workingDir: workingDir || targetDir,
      targetDir: targetDir || workingDir,
      baseDir,
      stepId,
      vst3Path,
      subPluginName,
      trackKey,
      stateFile
    });
  }));

  ipcMain.handle('mixing-preview-vst3-snippet', wrapIpcHandler(async (event, params) => {
    const {
      episode,
      targetDir,
      workingDir,
      stepId,
      vst3Path,
      subPluginName,
      stateFile,
      paramsJson,
      parametersPreview,
      inputPath,
      trackKey,
      wetMixPercent,
      outputGainDb,
      snippetStartSec,
      snippetDurationSec
    } = params || {};
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    const onProgress = (p) => sendProgress('mixing-progress', { ...p, stepId: stepId || 'vst3_preview' });
    const onLog = createLogSender(stepId || 'vst3_preview');
    return await MixingPipelineService.previewVst3Snippet({
      episode,
      workingDir: workingDir || targetDir,
      targetDir: targetDir || workingDir,
      baseDir,
      stepId,
      vst3Path,
      subPluginName,
      stateFile,
      paramsJson: paramsJson || parametersPreview || null,
      parametersPreview,
      inputPath,
      trackKey,
      wetMixPercent,
      outputGainDb,
      snippetStartSec,
      snippetDurationSec,
      onProgress,
      onLog
    });
  }));

  ipcMain.handle('mixing-list-vst3-presets', wrapIpcHandler(async () => {
    return await MixingPipelineService.listVst3UserPresets();
  }));

  ipcMain.handle('mixing-save-vst3-preset', wrapIpcHandler(async (event, params) => {
    const { title, name, description, vst3Path, pluginName, subPluginName, stateFile, wetMixPercent, outputGainDb } = params || {};
    return await MixingPipelineService.saveVst3UserPreset({
      title: title || name,
      name: name || title,
      description,
      vst3Path,
      pluginName,
      subPluginName,
      stateFile,
      wetMixPercent,
      outputGainDb
    });
  }));

  ipcMain.handle('mixing-apply-vst3-preset', wrapIpcHandler(async (event, params) => {
    const { episode, targetDir, workingDir, presetId, stepId, trackKey } = params || {};
    const config = await getData('config.json');
    const baseDir = config.baseDir || app.getPath('userData');
    return await MixingPipelineService.applyVst3UserPreset({
      presetId,
      episode,
      workingDir: workingDir || targetDir,
      targetDir: targetDir || workingDir,
      baseDir,
      stepId,
      trackKey
    });
  }));

  ipcMain.handle('mixing-delete-vst3-preset', wrapIpcHandler(async (event, params) => {
    const { presetId } = params || {};
    return await MixingPipelineService.deleteVst3UserPreset({ presetId });
  }));
}

module.exports = { registerMixingHandlers };
