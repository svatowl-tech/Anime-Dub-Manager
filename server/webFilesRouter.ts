import express from 'express';
import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import multer from 'multer';
import { createRequire } from 'module';
import { resolveConfinedPath } from './authMiddleware.ts';
import type { ServerRuntimeConfig } from './serverConfig.ts';

const require = createRequire(import.meta.url);
const { sanitizeFileNamePart } = require('../electron/lib/pathSanitizer.cjs');

export function createWebFilesRouter(options: {
  config: ServerRuntimeConfig;
  getData: (filename: string) => Promise<any>;
}) {
  const router = express.Router();
  const { config, getData } = options;

  async function resolveStorageRoots(): Promise<{ baseDir: string; allowedRoots: string[] }> {
    const appCfg = (await getData('config.json').catch(() => ({}))) || {};
    const configuredBase = String(appCfg.baseDir || '').trim();
    const baseDir = configuredBase
      ? path.resolve(configuredBase)
      : config.dataDir;
    const allowedRoots = Array.from(new Set([config.dataDir, baseDir]));
    return { baseDir, allowedRoots };
  }

  const tmpUploadDir = path.join(config.dataDir, '.tmp_uploads');
  const upload = multer({
    storage: multer.diskStorage({
      destination: async (_req, _file, cb) => {
        try {
          await fs.mkdir(tmpUploadDir, { recursive: true });
          cb(null, tmpUploadDir);
        } catch (err: any) {
          cb(err, tmpUploadDir);
        }
      },
      filename: (_req, file, cb) => {
        const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        cb(null, `${unique}_${path.basename(file.originalname || 'upload.bin')}`);
      },
    }),
    limits: {
      fileSize: 8 * 1024 * 1024 * 1024, // 8 GB max for raw episodes
    },
  });

  // Browse server directories & files safely inside dataDir / baseDir
  router.get('/browse', async (req, res) => {
    try {
      const { baseDir, allowedRoots } = await resolveStorageRoots();
      const requestedDir = typeof req.query.dir === 'string' && req.query.dir.trim()
        ? req.query.dir.trim()
        : baseDir;

      const resolvedDir = resolveConfinedPath(requestedDir, baseDir, allowedRoots);
      await fs.mkdir(resolvedDir, { recursive: true });

      const entries = await fs.readdir(resolvedDir, { withFileTypes: true });
      const items = await Promise.all(
        entries
          .filter((entry) => !entry.name.startsWith('.tmp_'))
          .map(async (entry) => {
            const fullPath = path.join(resolvedDir, entry.name);
            let size = 0;
            let mtime = '';
            try {
              const st = await fs.stat(fullPath);
              size = st.size;
              mtime = st.mtime.toISOString();
            } catch {}
            return {
              name: entry.name,
              path: fullPath,
              isDirectory: entry.isDirectory(),
              size,
              mtime,
              ext: entry.isDirectory() ? '' : path.extname(entry.name).toLowerCase(),
            };
          })
      );

      items.sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name, 'ru');
      });

      const parentCandidate = path.dirname(resolvedDir);
      let parentDir: string | null = null;
      try {
        resolveConfinedPath(parentCandidate, baseDir, allowedRoots);
        if (parentCandidate !== resolvedDir) {
          parentDir = parentCandidate;
        }
      } catch {
        parentDir = null;
      }

      res.json({
        success: true,
        data: {
          rootDir: baseDir,
          currentDir: resolvedDir,
          parentDir,
          items,
        },
      });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || String(err) });
    }
  });

  // Create directory inside server storage
  router.post('/mkdir', async (req, res) => {
    try {
      const { baseDir, allowedRoots } = await resolveStorageRoots();
      const dirInput = String(req.body?.dir || '').trim();
      if (!dirInput) {
        return res.status(400).json({ success: false, error: 'Не указан путь папки' });
      }
      const targetDir = resolveConfinedPath(dirInput, baseDir, allowedRoots);
      await fs.mkdir(targetDir, { recursive: true });
      res.json({ success: true, data: { path: targetDir } });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || String(err) });
    }
  });

  // Upload file from PC or Phone browser straight onto the server
  router.post('/upload', upload.single('file'), async (req, res) => {
    const tempFilePath = req.file?.path;
    try {
      if (!req.file) {
        return res.status(400).json({ success: false, error: 'Файл не передан' });
      }

      const { baseDir, allowedRoots } = await resolveStorageRoots();
      const rawTargetDir = String(req.body?.targetDir || 'uploads').trim() || 'uploads';
      const targetDir = resolveConfinedPath(rawTargetDir, baseDir, allowedRoots);
      await fs.mkdir(targetDir, { recursive: true });

      const requestedName = String(req.body?.fileName || req.file.originalname || 'file.bin').trim();
      const rawExt = path.extname(requestedName);
      const rawBase = path.basename(requestedName, rawExt);
      const safeBase = sanitizeFileNamePart(rawBase, 'file');
      let finalFileName = `${safeBase}${rawExt.toLowerCase()}`;

      const shouldConvertSub =
        req.body?.convertSubtitles === 'true' ||
        finalFileName.startsWith('subtitles');
      const extLower = rawExt.toLowerCase();

      if (shouldConvertSub && (extLower === '.srt' || extLower === '.vtt' || extLower === '.ssa')) {
        finalFileName = `${safeBase}.ass`;
      }

      const finalPath = resolveConfinedPath(path.join(targetDir, finalFileName), baseDir, allowedRoots);

      if (shouldConvertSub && (extLower === '.srt' || extLower === '.vtt')) {
        const { convertSrtToAss } = require('../electron/services/subtitleService.cjs');
        await convertSrtToAss(req.file.path, finalPath);
        await fs.unlink(req.file.path).catch(() => {});
      } else {
        try {
          await fs.rename(req.file.path, finalPath);
        } catch {
          await fs.copyFile(req.file.path, finalPath);
          await fs.unlink(req.file.path).catch(() => {});
        }
        if (finalPath.toLowerCase().endsWith('.ass')) {
          const { cleanAssFile } = require('../electron/services/subtitleService.cjs');
          await cleanAssFile(finalPath).catch(() => {});
        }
      }

      const st = await fs.stat(finalPath);
      res.json({
        success: true,
        data: {
          path: finalPath,
          filePath: finalPath,
          fileName: path.basename(finalPath),
          size: st.size,
        },
      });
    } catch (err: any) {
      if (tempFilePath && fsSync.existsSync(tempFilePath)) {
        await fs.unlink(tempFilePath).catch(() => {});
      }
      res.status(400).json({ success: false, error: err?.message || String(err) });
    }
  });

  // Stream any file inside allowed server storage as a browser download
  router.get('/download', async (req, res) => {
    try {
      const rawPath = typeof req.query.path === 'string' ? req.query.path.trim() : '';
      if (!rawPath) {
        return res.status(400).json({ success: false, error: 'Missing path parameter' });
      }
      const { baseDir, allowedRoots } = await resolveStorageRoots();
      const safePath = resolveConfinedPath(rawPath, baseDir, allowedRoots);
      const stat = await fs.stat(safePath);
      if (!stat.isFile()) {
        return res.status(404).json({ success: false, error: 'File not found' });
      }
      res.download(safePath, path.basename(safePath));
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || String(err) });
    }
  });

  // Download multiple files or an entire output folder as a ZIP archive
  const handleDownloadZip = async (req: express.Request, res: express.Response) => {
    try {
      const { baseDir, allowedRoots } = await resolveStorageRoots();
      const AdmZip = require('adm-zip');
      const zip = new AdmZip();

      const bodyPaths = Array.isArray(req.body?.paths) ? req.body.paths : [];
      const queryPathsRaw = typeof req.query.paths === 'string' ? req.query.paths : '';
      const queryPaths = queryPathsRaw
        ? queryPathsRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : [];
      const allPaths = [...bodyPaths, ...queryPaths];

      const rawDir = typeof req.body?.dir === 'string'
        ? req.body.dir.trim()
        : (typeof req.query.dir === 'string' ? req.query.dir.trim() : '');

      const rawZipName = typeof req.body?.zipName === 'string'
        ? req.body.zipName.trim()
        : (typeof req.query.zipName === 'string' ? req.query.zipName.trim() : 'standalone_results.zip');
      const safeZipName = `${sanitizeFileNamePart(path.basename(rawZipName, '.zip'), 'results')}.zip`;

      let addedCount = 0;

      if (rawDir) {
        const safeDir = resolveConfinedPath(rawDir, baseDir, allowedRoots);
        const dirStat = await fs.stat(safeDir);
        if (!dirStat.isDirectory()) {
          return res.status(400).json({ success: false, error: 'Указанный путь не является папкой' });
        }
        const walkAndAdd = async (curDir: string) => {
          const entries = await fs.readdir(curDir, { withFileTypes: true });
          for (const entry of entries) {
            if (!entry.name || entry.name.startsWith('.tmp_') || entry.name.startsWith('.trash_') || entry.name.startsWith('.temp_')) {
              continue;
            }
            const fullP = path.join(curDir, entry.name);
            if (entry.isDirectory()) {
              await walkAndAdd(fullP);
            } else if (entry.isFile()) {
              const st = await fs.stat(fullP);
              if (st.size === 0) continue;
              const relDir = path.relative(safeDir, curDir).replace(/\\/g, '/');
              zip.addLocalFile(fullP, relDir === '.' ? '' : relDir);
              addedCount += 1;
            }
          }
        };
        await walkAndAdd(safeDir);
      }

      for (const rawP of allPaths) {
        if (!rawP || typeof rawP !== 'string') continue;
        const safeFile = resolveConfinedPath(rawP.trim(), baseDir, allowedRoots);
        const st = await fs.stat(safeFile);
        if (st.isFile() && st.size > 0) {
          zip.addLocalFile(safeFile);
          addedCount += 1;
        }
      }

      if (addedCount === 0) {
        return res.status(404).json({ success: false, error: 'Нет файлов для упаковки в ZIP' });
      }

      const zipBuffer = zip.toBuffer();
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeZipName)}`);
      res.setHeader('Content-Length', String(zipBuffer.length));
      res.send(zipBuffer);
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || String(err) });
    }
  };

  router.post('/download-zip', handleDownloadZip);
  router.get('/download-zip', handleDownloadZip);

  return router;
}

