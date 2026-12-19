const { ipcMain, app } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const log = require('electron-log');
const { wrapIpcHandler } = require('../lib/IpcWrapper.cjs');
const MediaWorker = require('../lib/MediaWorker.cjs');
const ExportService = require('../services/ExportService.cjs');
const { 
  bakeSubtitles, 
  transcodeToMp4, 
  muxRelease, 
  takeScreenshot, 
  getVideoMetadata, 
  extractSubtitleTrack,
  setCustomFfmpegPath,
  getActiveProcesses
} = require('../services/ffmpegService.cjs');
const { extractHardsub } = require('../services/ocrService.cjs');
const { cleanAssFile, extractSignsAss } = require('../services/subtitleService.cjs');
const VideoEditorService = require('../services/VideoEditorService.cjs');

function registerMediaHandlers(getData, mainWindow, taskQueue, saveData) {
  const getWin = () => (typeof mainWindow === 'function' ? mainWindow() : mainWindow);


  ipcMain.handle('enqueue-ffmpeg-task', wrapIpcHandler(async (event, { type, payload, metadata }) => {
    log.info(`Enqueuing background task: ${type}`);
    let taskFn;
    let args = [];
    
    const config = await getData('config.json');
    const participantsData = await getData('participants.json');
    const projectsData = await getData('projects.json');

    switch (type) {
      case 'bake-subtitles': {
        const { videoPath, assPath, outputPath, options, episode } = payload;
        taskFn = async (id, v, a, o, opts, ep, onProgress, onCommand) => {
          if (a && !opts?.burnAllSubtitles) {
            const tempSignsPath = path.join(path.dirname(o || a), `temp_signs_bake_${Date.now()}.ass`);
            const proj = ep?.projectId ? (projectsData || []).find(p => p.id === ep.projectId) : ep?.project;
            try {
              const hasSigns = await extractSignsAss(a, tempSignsPath, {
                assignments: ep?.assignments,
                characterAliases: proj?.characterAliases
              });
              if (hasSigns) {
                return await MediaWorker.execute(bakeSubtitles, [v, tempSignsPath, o, onProgress, onCommand, opts]);
              } else {
                return await MediaWorker.execute(transcodeToMp4, [v, o, onProgress, onCommand, opts]);
              }
            } finally {
              await fs.unlink(tempSignsPath).catch(() => {});
            }
          }
          return await MediaWorker.execute(bakeSubtitles, [v, a, o, onProgress, onCommand, opts]);
        };
        args = [videoPath, assPath, outputPath, options || {}, episode || null];
        break;
      }
      case 'transcode-video': {
        const { videoPath, outputPath, options } = payload;
        if (taskQueue && Array.isArray(taskQueue.queue)) {
          const existingTask = taskQueue.queue.find(t =>
            t.type === 'transcode-video' &&
            (t.status === 'running' || t.status === 'pending') &&
            (
              (outputPath && (t.metadata?.outputPath === outputPath || (Array.isArray(t.args) && t.args[1] === outputPath))) ||
              (metadata?.episodeId && t.metadata?.episodeId === metadata.episodeId)
            )
          );
          if (existingTask) {
            log.info(`Skipping duplicate transcode-video task (already active as ${existingTask.id}) for ${outputPath || metadata?.episodeId}`);
            return existingTask.id;
          }
        }
        taskFn = (id, v, o, opts, onProgress, onCommand) => 
          MediaWorker.execute(transcodeToMp4, [v, o, onProgress, onCommand, opts]); 
        args = [videoPath, outputPath, options || {}];
        break;
      }
      case 'mux-release': {
        const { episode, targetDir, customAudioPath, customRawPath } = payload;
        const { rawPath, subPath, uploads, number, project } = episode;
        
        const finalRawPath = customRawPath || rawPath;
        if (!finalRawPath) throw new Error('Raw video is missing');
        
        let audioPath = customAudioPath;
        if (!audioPath) {
          const soundEngineerUpload = (uploads || [])
            .filter(u => u.role === 'SOUND_ENGINEER' || u.type === 'SOUND_ENGINEER_FILE')
            .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
            
          if (!soundEngineerUpload) throw new Error('Sound engineer audio is missing');
          audioPath = soundEngineerUpload.path;
        }
        
        let signsPath = null;
        if (subPath) {
          const tempSignsPath = path.join(path.dirname(subPath), `temp_signs_${Date.now()}.ass`);
          const fullProj = episode.projectId ? (projectsData || []).find(p => p.id === episode.projectId) : project;
          const hasSigns = await extractSignsAss(subPath, tempSignsPath, {
            assignments: episode.assignments,
            characterAliases: fullProj?.characterAliases || project?.characterAliases
          });
          if (hasSigns) {
            signsPath = tempSignsPath;
          }
        }
        
        const title = project?.title || 'Project';
        const typeAndSeason = project?.typeAndSeason || '';
        const fileName = `[${number} серия] ${title} ${typeAndSeason} [Оканэ].mp4`.replace(/\s+/g, ' ');
        const outputPath = path.join(targetDir, fileName);
        
        taskFn = async (id, v, a, s, o, onProgress, onCommand) => {
          try {
            const res = await MediaWorker.execute(muxRelease, [v, a, s, o, onProgress, onCommand]);
            if (s) await fs.unlink(s).catch(() => {});
            return res;
          } catch (err) {
            if (s) await fs.unlink(s).catch(() => {});
            throw err;
          }
        };
        args = [finalRawPath, audioPath, signsPath, outputPath];
        break;
      }
      case 'export-dabber-files': {
        const { episode, targetDir, skipConversion, additionalProcessing, uploadToYandex, options } = payload;
        const shouldUpload = Boolean(uploadToYandex ?? options?.uploadToYandex);
        taskFn = async (id, ep, tDir, sConv, addProc, doYandex, onProgress, onCommand) => {
          const freshConfig = await getData('config.json').catch(() => config || {});
          const freshParticipants = await getData('participants.json').catch(() => participantsData || []);
          const freshProjects = await getData('projects.json').catch(() => projectsData || []);
          const win = getWin();

          const emitYandexProgress = (stagePayload) => {
            if (win && !win.isDestroyed()) {
              win.webContents.send('export-yandex-progress', { taskId: id, ...stagePayload });
            }
          };

          if (doYandex) {
            emitYandexProgress({
              stage: 'building',
              role: 'DABBER',
              episodeId: ep?.id,
              episodeNumber: ep?.number,
              percent: 0,
              message: 'Сборка файлов для озвучки...'
            });
          }

          const wrappedProgress = (p) => {
            const rawPct = typeof p === 'number' ? p : Number(p?.percent || 0);
            if (doYandex) {
              const scaled = Math.min(60, Math.round(rawPct * 0.6));
              onProgress(typeof p === 'object' && p !== null ? { ...p, percent: scaled } : scaled);
              emitYandexProgress({
                stage: 'building',
                role: 'DABBER',
                episodeId: ep?.id,
                episodeNumber: ep?.number,
                percent: scaled,
                message: p?.message || 'Подготовка видео и субтитров для озвучки...'
              });
            } else {
              onProgress(p);
            }
          };

          const exportRes = await ExportService.exportDabberFiles({
            episode: ep,
            targetDir: tDir,
            options: {
              skipConversion: sConv ?? options?.skipConversion ?? false,
              additionalProcessing: addProc ?? options?.additionalProcessing ?? false
            },
            config: freshConfig,
            participantsData: freshParticipants,
            projectsData: freshProjects,
            onProgress: wrappedProgress,
            onCommand
          });

          if (!doYandex) return exportRes;

          const { uploadExportAndResolveLink } = require('../services/ExportYandexUploadService.cjs');
          const yandexRes = await uploadExportAndResolveLink({
            episode: ep,
            exportDir: exportRes?.targetDir || tDir,
            role: 'DABBER',
            config: freshConfig,
            getData,
            saveData,
            projectsData: freshProjects,
            onStageProgress: (st) => {
              const overallPct = Math.min(100, 60 + Math.round((Number(st.percent || 0) / 100) * 40));
              onProgress({ percent: overallPct, message: st.message });
              emitYandexProgress({ ...st, percent: overallPct });
            }
          });

          if (win && !win.isDestroyed() && yandexRes.episode) {
            win.webContents.send('episode-updated', yandexRes.episode);
          }

          return {
            ...exportRes,
            yandexUrl: yandexRes.yandexUrl,
            remoteFolder: yandexRes.remoteFolder,
            uploadedFiles: yandexRes.uploadedFiles,
            uploadedCount: yandexRes.uploadedCount,
            role: 'DABBER',
            episode: yandexRes.episode
          };
        };
        args = [episode, targetDir, skipConversion, additionalProcessing, shouldUpload];
        break;
      }
      case 'export-sound-engineer-files': {
        const { episode, targetDir, skipConversion, smartExport, additionalProcessing, autoApplyFixes, includeSubtitles, autoTiming, originalStems, selectedTrackIds, uploadToYandex, options } = payload;
        const resolvedSelectedTrackIds = Array.isArray(selectedTrackIds)
          ? selectedTrackIds
          : (Array.isArray(options?.selectedTrackIds) ? options.selectedTrackIds : null);
        const resolvedOriginalStems = originalStems || options?.originalStems || null;
        const shouldUpload = Boolean(uploadToYandex ?? options?.uploadToYandex);
        taskFn = async (id, ep, tDir, sConv, sExp, addProc, autoFix, incSubs, aTiming, selIds, origStems, doYandex, onProgress, onCommand) => {
          const freshConfig = await getData('config.json').catch(() => config || {});
          const freshParticipants = await getData('participants.json').catch(() => participantsData || []);
          const freshProjects = await getData('projects.json').catch(() => projectsData || []);
          const win = getWin();

          const emitYandexProgress = (stagePayload) => {
            if (win && !win.isDestroyed()) {
              win.webContents.send('export-yandex-progress', { taskId: id, ...stagePayload });
            }
          };

          if (doYandex) {
            emitYandexProgress({
              stage: 'building',
              role: 'SOUND_ENGINEER',
              episodeId: ep?.id,
              episodeNumber: ep?.number,
              percent: 0,
              message: 'Сборка дорожек и материалов для звукорежиссёра...'
            });
          }

          const wrappedProgress = (p) => {
            const rawPct = typeof p === 'number' ? p : Number(p?.percent || 0);
            if (doYandex) {
              const scaled = Math.min(60, Math.round(rawPct * 0.6));
              onProgress(typeof p === 'object' && p !== null ? { ...p, percent: scaled } : scaled);
              if (p?.percent !== undefined) {
                emitYandexProgress({
                  stage: 'building',
                  role: 'SOUND_ENGINEER',
                  episodeId: ep?.id,
                  episodeNumber: ep?.number,
                  percent: scaled,
                  message: p?.message || 'Экспорт материалов для звукорежиссёра...'
                });
              }
            } else {
              onProgress(p);
            }
          };

          const exportRes = await ExportService.exportSoundEngineerFiles({
            episode: ep,
            targetDir: tDir,
            options: {
              skipConversion: sConv ?? options?.skipConversion ?? false,
              smartExport: sExp ?? options?.smartExport ?? false,
              additionalProcessing: addProc ?? options?.additionalProcessing ?? false,
              autoApplyFixes: autoFix ?? options?.autoApplyFixes ?? false,
              includeSubtitles: (incSubs ?? options?.includeSubtitles) !== false,
              autoTiming: (aTiming ?? options?.autoTiming) === true,
              originalStems: origStems,
              selectedTrackIds: selIds
            },
            originalStems: origStems,
            selectedTrackIds: selIds,
            config: freshConfig,
            projectsData: freshProjects,
            participantsData: freshParticipants,
            onProgress: wrappedProgress,
            onCommand
          });

          if (!doYandex) return exportRes;

          const { uploadExportAndResolveLink } = require('../services/ExportYandexUploadService.cjs');
          const yandexRes = await uploadExportAndResolveLink({
            episode: ep,
            exportDir: exportRes?.targetDir || tDir,
            role: 'SOUND_ENGINEER',
            config: freshConfig,
            getData,
            saveData,
            projectsData: freshProjects,
            onStageProgress: (st) => {
              const overallPct = Math.min(100, 60 + Math.round((Number(st.percent || 0) / 100) * 40));
              onProgress({ percent: overallPct, message: st.message });
              emitYandexProgress({ ...st, percent: overallPct });
            }
          });

          if (win && !win.isDestroyed() && yandexRes.episode) {
            win.webContents.send('episode-updated', yandexRes.episode);
          }

          return {
            ...exportRes,
            yandexUrl: yandexRes.yandexUrl,
            remoteFolder: yandexRes.remoteFolder,
            uploadedFiles: yandexRes.uploadedFiles,
            uploadedCount: yandexRes.uploadedCount,
            role: 'SOUND_ENGINEER',
            episode: yandexRes.episode
          };
        };
        args = [episode, targetDir, skipConversion, smartExport, additionalProcessing, autoApplyFixes, includeSubtitles !== false, autoTiming === true, resolvedSelectedTrackIds, resolvedOriginalStems, shouldUpload];
        break;
      }
      default: throw new Error('Unknown task type');
    }
    
    return taskQueue.enqueue(type, taskFn, args, metadata);
  }));

  ipcMain.handle('bake-subtitles', wrapIpcHandler(async (event, { videoPath, finalAssPath, outputPath, episode, burnAllSubtitles }) => {
    if (!videoPath || !finalAssPath || !outputPath) throw new Error('Missing required paths');
    log.info(`Starting interactive subtitle baking (signs only=${!burnAllSubtitles}): ${videoPath} + ${finalAssPath} -> ${outputPath}`);
    const config = await getData('config.json');
    const projectsData = await getData('projects.json').catch(() => []);
    const baseDir = config.baseDir || app.getPath('userData');
    
    const absVideoPath = path.isAbsolute(videoPath) ? videoPath : path.join(baseDir, videoPath);
    const absAssPath = path.isAbsolute(finalAssPath) ? finalAssPath : path.join(baseDir, finalAssPath);
    const absOutputPath = path.isAbsolute(outputPath) ? outputPath : path.join(baseDir, outputPath);

    await fs.mkdir(path.dirname(absOutputPath), { recursive: true });

    const options = {
      useNvenc: config.useNvenc,
      gpuIndex: config.gpuIndex
    };

    const onProgress = (percent) => {
      const win = getWin();
      if (win && !win.isDestroyed()) win.webContents.send('ffmpeg-progress', percent);
    };

    if (!burnAllSubtitles) {
      const tempSignsPath = path.join(path.dirname(absOutputPath), `temp_signs_qa_${Date.now()}.ass`);
      const proj = episode?.projectId ? (projectsData || []).find(p => p.id === episode.projectId) : episode?.project;
      try {
        const hasSigns = await extractSignsAss(absAssPath, tempSignsPath, {
          assignments: episode?.assignments,
          characterAliases: proj?.characterAliases
        });
        if (hasSigns) {
          return await bakeSubtitles(absVideoPath, tempSignsPath, absOutputPath, onProgress, null, options);
        } else {
          log.info('[bake-subtitles] No signs found in subtitle file; transcoding video without burning dialogue subtitles.');
          return await transcodeToMp4(absVideoPath, absOutputPath, onProgress, null, options);
        }
      } finally {
        await fs.unlink(tempSignsPath).catch(() => {});
      }
    }

    return await bakeSubtitles(absVideoPath, absAssPath, absOutputPath, onProgress, null, options);
  }));

  ipcMain.handle('transcode-video', wrapIpcHandler(async (event, { videoPath, outputPath, audioStreamIndex }) => {
    if (!videoPath || !outputPath) throw new Error('Missing required paths');
    log.info(`Starting interactive transcoding: ${videoPath} -> ${outputPath}`);
    const config = await getData('config.json');
    const options = {
      useNvenc: config.useNvenc,
      gpuIndex: config.gpuIndex,
      audioStreamIndex
    };
    return await transcodeToMp4(videoPath, outputPath, (percent) => {
      const win = getWin();
      if (win && !win.isDestroyed()) win.webContents.send('ffmpeg-progress', percent);
    }, null, options);
  }));

  ipcMain.handle('get-video-metadata', wrapIpcHandler(async (event, videoPath) => {
    if (!videoPath) throw new Error('Missing video path');
    return await getVideoMetadata(videoPath);
  }));

  ipcMain.handle('analyze-mkv-subtitles', wrapIpcHandler(async (event, { videoPath, streamIndices }) => {
    if (!videoPath) throw new Error('Missing video path');
    const { analyzeMkvSubtitleStreams } = require('../services/subtitleService.cjs');
    return await analyzeMkvSubtitleStreams(videoPath, streamIndices);
  }));

  ipcMain.handle('extract-subtitle-track', wrapIpcHandler(async (event, { videoPath, outputPath, streamIndex }) => {
    if (!videoPath || !outputPath || streamIndex === undefined) throw new Error('Missing required parameters');
    await extractSubtitleTrack(videoPath, outputPath, streamIndex);
    await cleanAssFile(outputPath);
    return { path: outputPath };
  }));

  ipcMain.handle('take-screenshot', wrapIpcHandler(async (event, { videoPath, timestamp, outputPath }) => {
    if (!videoPath || !timestamp || !outputPath) throw new Error('Missing required parameters');
    await takeScreenshot(videoPath, timestamp, outputPath);
    return { path: outputPath };
  }));

  ipcMain.handle('extract-audio-peaks', wrapIpcHandler(async (event, payload = {}) => {
    const targetPath = payload.videoPath || payload.filePath;
    const pointsPerSecond = payload.pointsPerSecond || 10;
    if (!targetPath) throw new Error('Missing videoPath');
    const { extractAudioPeaks } = require('../services/ffmpegService.cjs');
    return await extractAudioPeaks(targetPath, pointsPerSecond);
  }));

  ipcMain.handle('extract-hardsub', wrapIpcHandler(async (event, { videoPath, outputAssPath, language, preprocess, crop }) => {
    if (!videoPath || !outputAssPath) throw new Error('Missing required paths');
    log.info(`Starting hardsub OCR extraction: ${videoPath} -> ${outputAssPath} (lang: ${language}, preprocess: ${preprocess}, crop: ${JSON.stringify(crop)})`);
    return await extractHardsub(videoPath, outputAssPath, (percent) => {
      const win = getWin();
      if (win && !win.isDestroyed()) win.webContents.send('ffmpeg-progress', percent);
    }, { language, preprocess, crop });
  }));

  ipcMain.handle('video-editor-probe', wrapIpcHandler(async (event, filePath) => {
    if (!filePath) throw new Error('Не указан путь к файлу');
    return await VideoEditorService.probeMediaFile(filePath);
  }));

  ipcMain.handle('video-editor-preview-plan', wrapIpcHandler(async (event, { sourceDurationSec, subPath, operations }) => {
    const plan = VideoEditorService.buildTimelinePlan(sourceDurationSec || 1, operations || {});
    let subPreview = null;
    if (subPath) {
      subPreview = await VideoEditorService.recalculateSubtitles(subPath, null, plan, () => {}, true);
    }
    return {
      plan,
      subPreview
    };
  }));

  ipcMain.handle('video-editor-render', wrapIpcHandler(async (event, payload) => {
    const sendLog = (level, message) => {
      log[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info'](message);
      const win = getWin();
      if (win && !win.isDestroyed()) {
        win.webContents.send('video-editor-log', {
          level,
          message,
          timestamp: new Date().toISOString()
        });
      }
    };

    const onProgress = (percent) => {
      const win = getWin();
      if (win && !win.isDestroyed()) {
        win.webContents.send('video-editor-progress', percent);
        win.webContents.send('ffmpeg-progress', percent);
      }
    };

    const result = await VideoEditorService.renderEditedVideo(
      payload,
      getData,
      saveData,
      onProgress,
      sendLog
    );

    const win = getWin();
    if (win && !win.isDestroyed() && result.updatedEpisode) {
      win.webContents.send('episode-updated', result.updatedEpisode);
    }

    return result;
  }));

  ipcMain.handle('video-editor-restore-original', wrapIpcHandler(async (event, payload) => {
    const sendLog = (level, message) => {
      log.info(message);
      const win = getWin();
      if (win && !win.isDestroyed()) {
        win.webContents.send('video-editor-log', {
          level,
          message,
          timestamp: new Date().toISOString()
        });
      }
    };

    const result = await VideoEditorService.restoreOriginalEpisodeMedia(payload, getData, saveData, sendLog);
    const win = getWin();
    if (win && !win.isDestroyed() && result.updatedEpisode) {
      win.webContents.send('episode-updated', result.updatedEpisode);
    }
    return result;
  }));
}

module.exports = { registerMediaHandlers };

