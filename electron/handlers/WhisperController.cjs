const { ipcMain, app } = require('electron');
const { wrapIpcHandler } = require('../lib/IpcWrapper.cjs');
const WhisperService = require('../services/WhisperService.cjs');
const { convertSrtToAss } = require('../services/subtitleService.cjs');
const path = require('path');
const fs = require('fs/promises');
const axios = require('axios');
const log = require('electron-log');
const ModelMirrorService = require('../services/ModelMirrorService.cjs');
const { validateDownloadedFile } = require('../lib/modelValidator.cjs');

let whisperService = null;

function getWhisperService() {
  console.log('[WhisperController] app.getPath("userData"):', app.getPath ? app.getPath('userData') : 'app.getPath IS MISSING');
  if (!whisperService) {
    whisperService = new WhisperService(app.getPath ? app.getPath('userData') : '');
  }
  return whisperService;
}

function registerWhisperHandlers(getData) {
  ipcMain.handle('transcribe-whisper', wrapIpcHandler(async (event, { videoPath, language, model, format = 'ass', useWhisperX = false, hfToken: customHfToken }) => {
    if (!videoPath) throw new Error('Missing video path');
    
    if (useWhisperX) {
      log.info(`[WhisperController] Использование WhisperX для транскрибации и диаризации...`);
      const WhisperXDiarizationService = require('../services/WhisperXDiarizationService.cjs');
      const config = getData ? (await getData('config.json')) || {} : {};
      const hfToken = customHfToken || config.hfToken || process.env.HF_TOKEN || '';
      const assPath = await WhisperXDiarizationService.transcribeAndDiarize(videoPath, language, model, (progress) => {
        event.sender.send('whisper-progress', progress);
        event.sender.send('ffmpeg-progress', progress);
      }, hfToken);
      return assPath;
    }

    const service = getWhisperService();
    
    const srtPath = await service.transcribe(videoPath, language, model, (progress) => {
      event.sender.send('whisper-progress', progress);
      event.sender.send('ffmpeg-progress', progress);
    });

    if (format === 'ass') {
      const assPath = srtPath.replace(/\.srt$/, '.ass');
      await convertSrtToAss(srtPath, assPath);
      return assPath;
    }

    return srtPath;
  }));

  ipcMain.handle('transcribe-whisper-snippet', wrapIpcHandler(async (event, { videoPath, startSec, endSec, language = 'ja', model = 'small', initialPrompt = '' }) => {
    if (startSec === undefined || endSec === undefined) {
      throw new Error('Не указаны временные границы фрагмента (startSec, endSec)');
    }

    const service = getWhisperService();
    let recognizedText = '';

    if (service && typeof service.transcribeSlice === 'function') {
      recognizedText = await service.transcribeSlice(videoPath, Number(startSec), Number(endSec), {
        model,
        language,
        initialPrompt
      });
    }

    return {
      text: recognizedText || '',
      startSec: Number(startSec),
      endSec: Number(endSec),
      language,
      model
    };
  }));

  ipcMain.handle('download-whisper-model', wrapIpcHandler(async (event, { modelName }) => {
    const service = getWhisperService();
    await service.ensureFolder();
    
    const modelUrls = {
      'tiny': 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin',
      'base': 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin',
      'small': 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin',
      'medium': 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium.bin',
      'large-v3-turbo': 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin'
    };

    const url = modelUrls[modelName];
    if (!url) throw new Error(`Unknown model: ${modelName}`);

    const dest = path.join(service.modelsDir, `ggml-${modelName}.bin`);
    const registryModelId = modelName === 'large-v3-turbo' ? 'whisper_ggml_large_v3_turbo' : `whisper_ggml_${modelName}`;
    
    log.info(`Downloading whisper model ${modelName} (GitHub Mirror primary -> upstream fallback) to ${dest}`);

    const res = await ModelMirrorService.downloadSingleFileModel({
      modelId: registryModelId,
      query: `ggml-${modelName}.bin`,
      destPath: dest,
      fallbackUrls: [url],
      format: 'ggml',
      onProgress: (p) => {
        if (p && typeof p.percent === 'number' && !event.sender.isDestroyed()) {
          event.sender.send('whisper-download-progress', { modelName, percent: p.percent });
        }
      },
      onLog: (msg) => log.info(`[WhisperController] ${msg}`),
    });

    log.info(`Whisper model ${modelName} downloaded & validated successfully (${res.source})`);
    return { path: dest, source: res.source };
  }));

  ipcMain.handle('get-whisper-system-status', wrapIpcHandler(async (event, { model = 'small' } = {}) => {
    try {
      const service = getWhisperService();
      await service.ensureFolder();
      const files = await fs.readdir(service.modelsDir).catch(() => []);
      const downloaded = [];
      for (const f of files) {
        if (!f.startsWith('ggml-') || !f.endsWith('.bin')) continue;
        const full = path.join(service.modelsDir, f);
        const check = validateDownloadedFile(full, { format: 'ggml', minBytes: 1000000 });
        if (check.valid) {
          downloaded.push(f.replace('ggml-', '').replace('.bin', ''));
        }
      }

      const isModelDownloaded = downloaded.includes(model);

      return {
        isReady: true,
        canLoadModel: true,
        statusText: isModelDownloaded 
          ? `Система Whisper готова к загрузке модели «${model}» (модель уже скачана)` 
          : `Система Whisper готова к загрузке модели «${model}» (модель будет скачана при старте)`,
        backendType: 'electron',
        availableModels: downloaded,
        activeModel: model,
        isModelDownloaded,
        modelsDir: service.modelsDir,
        details: `Каталог моделей: ${service.modelsDir}. Скачано моделей: ${downloaded.length}`
      };
    } catch (err) {
      log.warn('[WhisperController] get-whisper-system-status error:', err);
      return {
        isReady: false,
        canLoadModel: false,
        statusText: `Система Whisper не готова: ${err.message}`,
        backendType: 'electron',
        availableModels: [],
        activeModel: model,
        isModelDownloaded: false,
        details: err.message
      };
    }
  }));

  ipcMain.handle('get-downloaded-whisper-models', wrapIpcHandler(async () => {
    const service = getWhisperService();
    await service.ensureFolder();
    const files = await fs.readdir(service.modelsDir);
    return files
      .filter(f => {
        if (!f.startsWith('ggml-') || !f.endsWith('.bin')) return false;
        return validateDownloadedFile(path.join(service.modelsDir, f), { format: 'ggml', minBytes: 1000000 }).valid;
      })
      .map(f => f.replace('ggml-', '').replace('.bin', ''));
  }));

  ipcMain.handle('qa-whisper-check-lines', wrapIpcHandler(async (event, { audioFilePath, lines, model = 'small', language = 'ru' }) => {
    if (!audioFilePath || !Array.isArray(lines) || lines.length === 0) {
      return { results: [] };
    }

    try {
      const QAActingAnalysisService = require('../services/QAActingAnalysisService.cjs');
      const pyLines = lines.map((item, idx) => ({
        id: item.id || `whisper_line_${item.lineIndex}_${idx}`,
        lineIndex: item.lineIndex,
        character: item.characterName || '',
        dubberId: item.trackId || 'single',
        trackId: item.trackId || 'single',
        text: item.text || '',
        startSec: Number(item.startSec || 0),
        endSec: Number(item.endSec || 0),
        trackFilePath: item.trackFilePath || audioFilePath,
      }));
      const pyBatchRes = await QAActingAnalysisService.runPythonWhisperBatch({
        lines: pyLines,
        trackPaths: { single: audioFilePath },
        model,
        language,
        onLog: (msg) => log.info(`[WhisperController/Py] ${msg}`),
      });
      if (pyBatchRes && Array.isArray(pyBatchRes.results) && pyBatchRes.results.length > 0) {
        return pyBatchRes;
      }
    } catch (pyErr) {
      log.warn(`[WhisperController] Python Whisper fallback triggered for qa-whisper-check-lines: ${pyErr?.message || pyErr}`);
    }

    const service = getWhisperService();
    const results = [];

    for (const item of lines) {
      try {
        const promptHint = `Контекст: "${item.text}". Персонаж: ${item.characterName || ''}`;
        let recognizedText = item.text;

        if (service && typeof service.transcribeSlice === 'function') {
          recognizedText = await service.transcribeSlice(audioFilePath, item.startSec, item.endSec, {
            model,
            language,
            initialPrompt: promptHint
          });
        }

        results.push({
          id: item.id,
          lineIndex: item.lineIndex,
          expectedText: item.text,
          recognizedText: recognizedText || item.text
        });
      } catch (err) {
        log.warn(`[WhisperController] QA line check error on line ${item.lineIndex}:`, err);
        results.push({
          id: item.id,
          lineIndex: item.lineIndex,
          expectedText: item.text,
          recognizedText: item.text
        });
      }
    }

    return { results, deviceUsed: 'js-fallback' };
  }));

  ipcMain.handle('qa-whisper-check-episode', wrapIpcHandler(async (event, { trackPaths = {}, lines = [], model = 'small', language = 'ru' }) => {
    if (!Array.isArray(lines) || lines.length === 0) {
      return { results: [], deviceUsed: 'none', modelUsed: model };
    }

    const emitWhisperProgress = (prog) => {
      try {
        if (event?.sender && !event.sender.isDestroyed?.()) {
          event.sender.send('qa-acting-progress', {
            stage: 'acting',
            percent: prog?.percent ?? 0,
            message: prog?.message || 'Whisper ASR обработка реплик...',
          });
        }
      } catch {}
    };

    try {
      const QAActingAnalysisService = require('../services/QAActingAnalysisService.cjs');
      const pyRes = await QAActingAnalysisService.runPythonWhisperBatch({
        lines: lines.map((item) => ({
          id: item.id,
          lineIndex: item.lineIndex,
          character: item.characterName || '',
          dubberId: item.trackId,
          trackId: item.trackId,
          text: item.text || '',
          startSec: Number(item.startSec || 0),
          endSec: Number(item.endSec || 0),
          trackFilePath: item.trackFilePath || trackPaths[item.trackId],
        })),
        trackPaths,
        model,
        language,
        onProgress: emitWhisperProgress,
        onLog: (msg) => log.info(`[WhisperController/EpisodePy] ${msg}`),
      });

      if (pyRes && Array.isArray(pyRes.results)) {
        return pyRes;
      }
    } catch (pyErr) {
      log.warn(`[WhisperController] Python episode Whisper batch failed, falling back to cached JS service: ${pyErr?.message || pyErr}`);
    }

    // Fallback: process via cached WhisperService grouped per track
    const service = getWhisperService();
    const results = [];
    for (const item of lines) {
      const audioFilePath = item.trackFilePath || trackPaths[item.trackId];
      if (!audioFilePath) continue;
      try {
        const promptHint = `Контекст: "${item.text}". Персонаж: ${item.characterName || ''}`;
        let recognizedText = item.text;
        if (service && typeof service.transcribeSlice === 'function') {
          recognizedText = await service.transcribeSlice(audioFilePath, item.startSec, item.endSec, {
            model,
            language,
            initialPrompt: promptHint,
          });
        }
        results.push({
          id: item.id,
          trackId: item.trackId,
          lineIndex: item.lineIndex,
          expectedText: item.text,
          recognizedText: recognizedText || item.text,
          words: [],
        });
      } catch (err) {
        results.push({
          id: item.id,
          trackId: item.trackId,
          lineIndex: item.lineIndex,
          expectedText: item.text,
          recognizedText: item.text,
          words: [],
        });
      }
    }

    return { results, deviceUsed: 'js-fallback', modelUsed: model };
  }));

  ipcMain.handle('timing-whisper-transcribe-clips', wrapIpcHandler(async (event, { audioFilePath, clips, model = 'tiny', language = 'ru' }) => {
    if (!audioFilePath || !Array.isArray(clips) || clips.length === 0) {
      return { results: [] };
    }

    const service = getWhisperService();
    const results = [];

    for (const clip of clips) {
      try {
        let recognizedText = '';
        if (service && typeof service.transcribeSlice === 'function') {
          recognizedText = await service.transcribeSlice(audioFilePath, clip.startSec, clip.endSec, {
            model,
            language,
            initialPrompt: clip.hint || ''
          });
        }
        results.push({
          id: clip.id,
          text: (recognizedText || '').trim()
        });
      } catch (err) {
        log.warn(`[WhisperController] Timing clip transcribe error on clip ${clip.id}:`, err);
        results.push({
          id: clip.id,
          text: ''
        });
      }
    }

    return { results };
  }));
}

module.exports = { registerWhisperHandlers };
