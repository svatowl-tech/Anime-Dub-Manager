const { ipcMain, app, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');
const log = require('electron-log');
const { wrapIpcHandler } = require('../lib/IpcWrapper.cjs');
const { sanitizeFileNamePart } = require('../lib/pathSanitizer.cjs');

const SESSIONS_FILE = 'standalone_sessions.json';
const MAX_RECENT_SESSIONS = 30;

function getStandaloneSessionsRoot(getData) {
  return (async () => {
    const cfg = await getData('config.json').catch(() => ({}));
    const userDataPath = (app && typeof app.getPath === 'function') ? app.getPath('userData') : process.cwd();
    const baseDir = (cfg && cfg.baseDir && String(cfg.baseDir).trim()) ? String(cfg.baseDir).trim() : userDataPath;
    return {
      userDataPath,
      baseDir,
      sessionsRoot: path.join(baseDir, '_standalone_sessions'),
      userDataSessionsRoot: path.join(userDataPath, '_standalone_sessions')
    };
  })();
}

function isInsideRoot(targetPath, rootPath) {
  if (!targetPath || !rootPath) return false;
  const resolvedTarget = path.resolve(targetPath);
  const resolvedRoot = path.resolve(rootPath);
  return resolvedTarget.startsWith(resolvedRoot + path.sep) || resolvedTarget === resolvedRoot;
}

function classifyOutputFile(fileName, relPath) {
  const lower = fileName.toLowerCase();
  const relLower = relPath.toLowerCase();
  const ext = path.extname(lower);

  if (/\.(png|jpe?g|webp)$/i.test(ext) && (lower.includes('cover') || lower.includes('облож') || relLower.includes('cover'))) {
    return 'cover';
  }
  if (/\.(mp4|mkv|mov|webm)$/i.test(ext)) {
    if (lower.includes('[сведено]') || lower.includes('video_mux') || lower.includes('edited') || relLower.includes('сведения')) {
      return 'final_video';
    }
    return 'video';
  }
  if (/\.(ass|srt|vtt)$/i.test(ext)) {
    return 'subtitles';
  }
  if (/\.(txt|json|csv|md)$/i.test(ext) && (lower.includes('qa') || lower.includes('report') || lower.includes('отчет') || lower.includes('timing'))) {
    return 'report';
  }
  if (/\.(wav|flac|mp3|ogg|m4a|aac)$/i.test(ext)) {
    if (relLower.includes('00_исходные') || lower.startsWith('00_original')) {
      return 'source';
    }
    return 'step_audio';
  }
  return 'other';
}

async function walkOutputs(dirPath, rootDir, depth = 0, acc = []) {
  if (depth > 3 || !dirPath || !fsSync.existsSync(dirPath)) return acc;
  let entries = [];
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return acc;
  }

  for (const entry of entries) {
    if (!entry.name || entry.name.startsWith('.tmp_') || entry.name.startsWith('.trash_') || entry.name.startsWith('.temp_')) {
      continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      await walkOutputs(fullPath, rootDir, depth + 1, acc);
    } else if (entry.isFile()) {
      try {
        const st = await fs.stat(fullPath);
        if (st.size === 0) continue;
        const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
        const ext = path.extname(entry.name).toLowerCase();
        // Skip internal manifest JSON caches in listing unless useful
        if (entry.name === 'mixing_manifest.json' || entry.name === 'mixing_pipeline.json' || entry.name === 'timing_status.json') {
          continue;
        }
        acc.push({
          name: entry.name,
          path: fullPath,
          relativePath: relPath,
          size: st.size,
          mtime: st.mtime.toISOString(),
          mtimeMs: st.mtimeMs || 0,
          ext,
          category: classifyOutputFile(entry.name, relPath)
        });
      } catch {}
    }
  }
  return acc;
}

function registerStandaloneHandlers(getData, saveData, mainWindow) {
  ipcMain.handle('standalone-list-sessions', wrapIpcHandler(async () => {
    const list = await getData(SESSIONS_FILE).catch(() => []);
    const arr = Array.isArray(list) ? list : [];
    const sorted = arr
      .filter(s => s && s.id)
      .sort((a, b) => new Date(b.updatedAt || b.createdAt || 0).getTime() - new Date(a.updatedAt || a.createdAt || 0).getTime());
    return sorted;
  }));

  ipcMain.handle('standalone-save-session', wrapIpcHandler(async (_event, session) => {
    if (!session || !session.id) throw new Error('Invalid standalone session payload');
    const existing = await getData(SESSIONS_FILE).catch(() => []);
    const list = Array.isArray(existing) ? existing.filter(s => s && s.id) : [];
    const now = new Date().toISOString();
    const idx = list.findIndex(s => s.id === session.id);

    const sanitized = {
      ...session,
      updatedAt: now,
      createdAt: (idx !== -1 && list[idx].createdAt) ? list[idx].createdAt : (session.createdAt || now)
    };

    if (idx !== -1) {
      list[idx] = { ...list[idx], ...sanitized };
    } else {
      list.unshift(sanitized);
    }

    const trimmed = list
      .sort((a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime())
      .slice(0, MAX_RECENT_SESSIONS);

    await saveData(SESSIONS_FILE, trimmed);
    return sanitized;
  }));

  ipcMain.handle('standalone-delete-session', wrapIpcHandler(async (_event, sessionId) => {
    if (!sessionId) throw new Error('sessionId is required');
    const existing = await getData(SESSIONS_FILE).catch(() => []);
    const list = Array.isArray(existing) ? existing : [];
    const target = list.find(s => s && s.id === sessionId);
    const filtered = list.filter(s => s && s.id !== sessionId);
    await saveData(SESSIONS_FILE, filtered);

    // Only remove directory if it's an isolated server session inside _standalone_sessions
    if (target && target.isServerSession && target.sessionDir) {
      try {
        const roots = await getStandaloneSessionsRoot(getData);
        if (
          isInsideRoot(target.sessionDir, roots.sessionsRoot) ||
          isInsideRoot(target.sessionDir, roots.userDataSessionsRoot)
        ) {
          await fs.rm(target.sessionDir, { recursive: true, force: true }).catch(() => {});
          log.info(`[Standalone] Cleaned up isolated session dir: ${target.sessionDir}`);
        }
      } catch (e) {
        log.warn('[Standalone] Failed deleting isolated session dir:', e.message);
      }
    }

    return { success: true, sessions: filtered };
  }));

  ipcMain.handle('standalone-list-outputs', wrapIpcHandler(async (_event, params = {}) => {
    const { workingDir, sourceDir, extraPaths = [] } = params || {};
    const seen = new Set();
    const collected = [];

    const scanRoots = [];
    if (workingDir && fsSync.existsSync(workingDir)) scanRoots.push(workingDir);
    if (sourceDir && fsSync.existsSync(sourceDir)) {
      const subFolders = [
        path.join(sourceDir, 'Сведения'),
        path.join(sourceDir, 'Тайминг'),
        path.join(sourceDir, 'Subtitles'),
        sourceDir
      ];
      for (const sf of subFolders) {
        if (fsSync.existsSync(sf) && !scanRoots.some(r => path.resolve(r) === path.resolve(sf))) {
          scanRoots.push(sf);
        }
      }
    }

    for (const root of scanRoots) {
      const depthLimit = root === sourceDir ? 0 : 2;
      const items = await walkOutputs(root, root, depthLimit === 0 ? 3 : 0, []);
      for (const it of items) {
        const resolved = path.resolve(it.path);
        if (!seen.has(resolved)) {
          seen.add(resolved);
          collected.push(it);
        }
      }
    }

    for (const epPath of extraPaths) {
      if (!epPath || typeof epPath !== 'string' || !fsSync.existsSync(epPath)) continue;
      const resolved = path.resolve(epPath);
      if (seen.has(resolved)) continue;
      try {
        const st = await fs.stat(resolved);
        if (st.isFile() && st.size > 0) {
          seen.add(resolved);
          const name = path.basename(resolved);
          collected.push({
            name,
            path: resolved,
            relativePath: name,
            size: st.size,
            mtime: st.mtime.toISOString(),
            mtimeMs: st.mtimeMs || 0,
            ext: path.extname(name).toLowerCase(),
            category: classifyOutputFile(name, name)
          });
        }
      } catch {}
    }

    // Sort: final video & covers & subtitles first, then newest mtime
    const priority = {
      final_video: 1,
      cover: 2,
      subtitles: 3,
      report: 4,
      step_audio: 5,
      video: 6,
      source: 7,
      other: 8
    };
    collected.sort((a, b) => {
      const pa = priority[a.category] || 9;
      const pb = priority[b.category] || 9;
      if (pa !== pb) return pa - pb;
      return (b.mtimeMs || 0) - (a.mtimeMs || 0);
    });

    return { success: true, files: collected };
  }));

  ipcMain.handle('standalone-save-cover-png', wrapIpcHandler(async (_event, { dataUrl, targetDir, fileName, sessionId }) => {
    if (!dataUrl || typeof dataUrl !== 'string') throw new Error('dataUrl is required');
    const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(base64, 'base64');

    let destDir = targetDir;
    if (!destDir) {
      const roots = await getStandaloneSessionsRoot(getData);
      destDir = path.join(roots.sessionsRoot, sanitizeFileNamePart(sessionId || `cover_${Date.now()}`, 'cover'));
    }
    await fs.mkdir(destDir, { recursive: true });
    const safeName = `${sanitizeFileNamePart(path.basename(fileName || 'cover', '.png'), 'cover')}.png`;
    const outPath = path.join(destDir, safeName);
    await fs.writeFile(outPath, buffer);
    return { success: true, path: outPath, fileName: safeName, size: buffer.length };
  }));

  ipcMain.handle('standalone-save-ass-text', wrapIpcHandler(async (_event, { content, targetDir, fileName, sessionId }) => {
    if (typeof content !== 'string') throw new Error('content string is required');
    let destDir = targetDir;
    if (!destDir) {
      const roots = await getStandaloneSessionsRoot(getData);
      destDir = path.join(roots.sessionsRoot, sanitizeFileNamePart(sessionId || `subs_${Date.now()}`, 'subs'));
    }
    await fs.mkdir(destDir, { recursive: true });
    const ext = path.extname(fileName || '.ass').toLowerCase() || '.ass';
    const base = path.basename(fileName || 'subtitles.ass', ext);
    const safeName = `${sanitizeFileNamePart(base, 'subtitles')}${ext}`;
    const outPath = path.join(destDir, safeName);
    await fs.writeFile(outPath, content, 'utf8');
    const st = await fs.stat(outPath);
    return { success: true, path: outPath, fileName: safeName, size: st.size };
  }));

  ipcMain.handle('standalone-export-desktop', wrapIpcHandler(async (_event, { paths = [], defaultDir, asZip = false, zipName = 'standalone_results.zip' }) => {
    const validPaths = (Array.isArray(paths) ? paths : []).filter(p => p && fsSync.existsSync(p));
    if (validPaths.length === 0) throw new Error('Нет доступных файлов для экспорта');

    if (asZip) {
      const win = typeof mainWindow === 'function' ? mainWindow() : mainWindow;
      const saveRes = await dialog.showSaveDialog(win || undefined, {
        title: 'Сохранить архив результатов',
        defaultPath: path.join(defaultDir || path.dirname(validPaths[0]), zipName),
        filters: [{ name: 'ZIP Archive', extensions: ['zip'] }]
      });
      if (saveRes.canceled || !saveRes.filePath) return { canceled: true };

      const AdmZip = require('adm-zip');
      const zip = new AdmZip();
      for (const fp of validPaths) {
        zip.addLocalFile(fp);
      }
      zip.writeZip(saveRes.filePath);
      return { canceled: false, zipPath: saveRes.filePath, copiedCount: validPaths.length };
    }

    const win = typeof mainWindow === 'function' ? mainWindow() : mainWindow;
    const openRes = await dialog.showOpenDialog(win || undefined, {
      title: 'Выберите папку для сохранения результатов',
      defaultPath: defaultDir || path.dirname(validPaths[0]),
      properties: ['openDirectory', 'createDirectory']
    });
    if (openRes.canceled || !openRes.filePaths?.[0]) return { canceled: true };

    const destDir = openRes.filePaths[0];
    let copiedCount = 0;
    for (const fp of validPaths) {
      const destPath = path.join(destDir, path.basename(fp));
      await fs.copyFile(fp, destPath);
      copiedCount += 1;
    }
    return { canceled: false, targetDir: destDir, copiedCount };
  }));

  ipcMain.handle('standalone-open-folder', wrapIpcHandler(async (_event, { dirPath }) => {
    if (!dirPath) throw new Error('dirPath is required');
    if (shell && typeof shell.openPath === 'function') {
      await shell.openPath(dirPath);
    }
    return { success: true };
  }));
}

module.exports = { registerStandaloneHandlers };
