const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const {
  getMirrorManifestUrl,
  getMirrorAssetBaseUrl,
  resolveRegistryPath,
  loadModelsRegistry,
  findModelSpec,
  computeFileSha256,
  validateDownloadedFile,
  validateExtractedModelDir,
} = require('../lib/modelValidator.cjs');
const { extractTarGz } = require('../lib/tarExtractor.cjs');

let app = null;
try {
  ({ app } = require('electron'));
} catch {}

let log = console;
try {
  log = require('electron-log');
} catch {}

const MANIFEST_TTL_MS = 5 * 60 * 1000;
const NETWORK_BACKOFF_MS = 2 * 60 * 1000;

class ModelMirrorService {
  constructor() {
    this._manifestCache = null;
    this._manifestFetchedAt = 0;
    this._mirrorUnreachableUntil = 0;
  }

  resetCache() {
    this._manifestCache = null;
    this._manifestFetchedAt = 0;
    this._mirrorUnreachableUntil = 0;
  }

  getDefaultModelsRoot() {
    if (process.env.ADM_DATA_DIR) {
      return path.join(process.env.ADM_DATA_DIR, 'models');
    }
    if (app && typeof app.getPath === 'function') {
      try {
        return path.join(app.getPath('userData'), 'models');
      } catch {}
    }
    return path.join(process.cwd(), 'models');
  }

  getAiModelsEnv(extra = {}) {
    const persistentModelsBase =
      process.env.ADM_DATA_DIR ||
      (app && typeof app.getPath === 'function' ? app.getPath('userData') : process.cwd());
    return {
      TORCH_HOME: process.env.TORCH_HOME || path.join(persistentModelsBase, 'models', 'torch'),
      HF_HOME: process.env.HF_HOME || path.join(persistentModelsBase, 'models', 'huggingface'),
      DEEPFILTERNET_CACHE:
        process.env.DEEPFILTERNET_CACHE || path.join(persistentModelsBase, 'models', 'deepfilternet'),
      ADM_AI_MODELS_MANIFEST_URL: process.env.ADM_AI_MODELS_MANIFEST_URL || getMirrorManifestUrl(),
      ADM_AI_MODELS_ASSET_BASE_URL: process.env.ADM_AI_MODELS_ASSET_BASE_URL || getMirrorAssetBaseUrl(),
      ADM_AI_MODELS_REGISTRY_PATH: process.env.ADM_AI_MODELS_REGISTRY_PATH || resolveRegistryPath(),
      ...extra,
    };
  }

  _getManifestDiskCachePath(cacheDir = null) {
    const root = cacheDir || this.getDefaultModelsRoot();
    return path.join(root, 'ai_models_manifest.cache.json');
  }

  _httpGetJson(url, timeoutMs = 8000, redirectCount = 0) {
    return new Promise((resolve, reject) => {
      if (redirectCount > 8) {
        return reject(new Error(`Too many redirects fetching ${url}`));
      }
      const client = url.startsWith('https:') ? https : http;
      const req = client.get(
        url,
        {
          headers: {
            'User-Agent': 'AnimeDubManager-ModelMirror/1.0',
            Accept: 'application/json',
          },
        },
        (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
            res.resume();
            const nextUrl = new URL(res.headers.location, url).toString();
            this._httpGetJson(nextUrl, timeoutMs, redirectCount + 1).then(resolve, reject);
            return;
          }
          if (res.statusCode !== 200) {
            res.resume();
            return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
          }
          let body = '';
          res.on('data', (c) => {
            body += c.toString('utf8');
          });
          res.on('end', () => {
            try {
              resolve(JSON.parse(body));
            } catch (err) {
              reject(new Error(`Invalid manifest JSON from ${url}: ${err.message}`));
            }
          });
        }
      );
      req.on('error', reject);
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Timeout (${timeoutMs}ms) fetching ${url}`));
      });
    });
  }

  async fetchManifest(force = false, cacheDir = null) {
    if (process.env.ADM_AI_MODELS_DISABLE_MIRROR === '1') {
      return null;
    }

    const now = Date.now();
    if (!force && this._manifestCache && now - this._manifestFetchedAt < MANIFEST_TTL_MS) {
      return this._manifestCache;
    }
    if (!force && now < this._mirrorUnreachableUntil) {
      return this._manifestCache;
    }

    const url = getMirrorManifestUrl();
    const timeoutMs = Number(process.env.ADM_MIRROR_TIMEOUT_MS) || 8000;

    try {
      const parsed = await this._httpGetJson(url, timeoutMs);
      if (parsed && typeof parsed === 'object' && parsed.models && typeof parsed.models === 'object') {
        this._manifestCache = parsed;
        this._manifestFetchedAt = now;
        this._mirrorUnreachableUntil = 0;

        try {
          const diskPath = this._getManifestDiskCachePath(cacheDir);
          await fsp.mkdir(path.dirname(diskPath), { recursive: true });
          await fsp.writeFile(diskPath, JSON.stringify(parsed, null, 2), 'utf8');
        } catch {}

        return parsed;
      }
    } catch (err) {
      log?.warn?.(`[ModelMirrorService] Mirror manifest fetch failed (${url}): ${err.message}`);
      this._mirrorUnreachableUntil = now + NETWORK_BACKOFF_MS;
    }

    // Try persisted disk cache if online fetch failed
    try {
      const diskPath = this._getManifestDiskCachePath(cacheDir);
      if (fs.existsSync(diskPath)) {
        const cached = JSON.parse(fs.readFileSync(diskPath, 'utf8'));
        if (cached && cached.models) {
          this._manifestCache = cached;
          return cached;
        }
      }
    } catch {}

    return this._manifestCache;
  }

  _streamDownloadToFile(url, destPath, { expectedBytes = 0, onProgress = null, timeoutMs = 45000, redirectCount = 0 } = {}) {
    return new Promise((resolve, reject) => {
      if (redirectCount > 8) {
        return reject(new Error(`Too many redirects while downloading ${url}`));
      }

      const client = url.startsWith('https:') ? https : http;
      const headers = {
        'User-Agent': 'Mozilla/5.0 (compatible; AnimeDubManager/1.2)',
        Accept: '*/*',
      };
      if (process.env.HF_TOKEN && url.includes('huggingface.co')) {
        headers.Authorization = `Bearer ${process.env.HF_TOKEN}`;
      }

      const req = client.get(url, { headers }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          this._streamDownloadToFile(nextUrl, destPath, {
            expectedBytes,
            onProgress,
            timeoutMs,
            redirectCount: redirectCount + 1,
          }).then(resolve, reject);
          return;
        }

        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP статус ${res.statusCode} (${url})`));
        }

        const headerLen = parseInt(res.headers['content-length'] || '0', 10) || 0;
        const totalBytes = headerLen || Number(expectedBytes) || 0;
        let downloadedBytes = 0;

        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        const writer = fs.createWriteStream(destPath);
        let settled = false;

        const fail = (err) => {
          if (settled) return;
          settled = true;
          try { writer.destroy(); } catch {}
          try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch {}
          reject(err);
        };

        res.on('data', (chunk) => {
          downloadedBytes += chunk.length;
          if (onProgress && totalBytes > 0) {
            const percent = Math.min(99, Math.round((downloadedBytes / totalBytes) * 100));
            onProgress({ percent, downloadedBytes, totalBytes });
          } else if (onProgress) {
            onProgress({ percent: 0, downloadedBytes, totalBytes: 0 });
          }
        });

        res.on('error', fail);
        writer.on('error', fail);
        writer.on('finish', () => {
          if (settled) return;
          settled = true;
          resolve({ downloadedBytes, totalBytes: headerLen || downloadedBytes });
        });

        res.pipe(writer);
      });

      req.on('error', reject);
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Таймаут скачивания (${timeoutMs}мс): ${url}`));
      });
    });
  }

  async _moveFileAtomic(srcPath, destPath) {
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    if (fs.existsSync(destPath)) {
      await fsp.rm(destPath, { force: true }).catch(() => {});
    }
    try {
      await fsp.rename(srcPath, destPath);
    } catch (err) {
      if (err && (err.code === 'EXDEV' || err.code === 'EPERM' || err.code === 'EACCES')) {
        await fsp.copyFile(srcPath, destPath);
        await fsp.rm(srcPath, { force: true }).catch(() => {});
      } else {
        throw err;
      }
    }
  }

  async _moveDirAtomic(srcDir, destDir) {
    await fsp.mkdir(path.dirname(destDir), { recursive: true });
    if (fs.existsSync(destDir)) {
      await fsp.rm(destDir, { recursive: true, force: true });
    }
    try {
      await fsp.rename(srcDir, destDir);
    } catch (err) {
      if (err && (err.code === 'EXDEV' || err.code === 'EPERM' || err.code === 'EACCES')) {
        await fsp.cp(srcDir, destDir, { recursive: true });
        await fsp.rm(srcDir, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
  }

  async _concatFiles(partPaths, destFile) {
    const out = fs.createWriteStream(destFile);
    try {
      for (const pPath of partPaths) {
        await new Promise((resolve, reject) => {
          const inp = fs.createReadStream(pPath);
          inp.on('error', reject);
          inp.on('end', resolve);
          inp.pipe(out, { end: false });
        });
      }
      await new Promise((resolve, reject) => {
        out.end((err) => (err ? reject(err) : resolve()));
      });
    } catch (err) {
      out.destroy();
      try { if (fs.existsSync(destFile)) fs.unlinkSync(destFile); } catch {}
      throw err;
    }
  }

  async _downloadFromMirrorEntry({ spec, manifestEntry, tempDest, onProgress, onLog }) {
    const timeoutMs = Number(process.env.ADM_MIRROR_DOWNLOAD_TIMEOUT_MS) || 60000;

    if (manifestEntry?.multipart && Array.isArray(manifestEntry.parts) && manifestEntry.parts.length > 0) {
      const totalExpected =
        Number(manifestEntry.size) ||
        manifestEntry.parts.reduce((s, p) => s + (Number(p.size) || 0), 0);
      const partFiles = [];
      let completedOffset = 0;

      try {
        for (let i = 0; i < manifestEntry.parts.length; i++) {
          const part = manifestEntry.parts[i];
          const partPath = `${tempDest}.part${i + 1}`;
          if (onLog) {
            onLog(`[GitHub Mirror] Скачивание части ${i + 1}/${manifestEntry.parts.length}: ${part.name}`);
          }
          const dlRes = await this._streamDownloadToFile(part.url, partPath, {
            expectedBytes: Number(part.size) || 0,
            timeoutMs,
            onProgress: (p) => {
              if (onProgress && totalExpected > 0) {
                const combined = completedOffset + (p.downloadedBytes || 0);
                onProgress({
                  percent: Math.min(99, Math.round((combined / totalExpected) * 100)),
                  downloadedBytes: combined,
                  totalBytes: totalExpected,
                });
              }
            },
          });
          if (part.sha256) {
            const pCheck = validateDownloadedFile(partPath, {
              format: 'binary',
              minBytes: 1,
              expectedSha256: part.sha256,
              expectedSize: part.size || null,
            });
            if (!pCheck.valid) {
              throw new Error(`Проверка части ${part.name} не пройдена: ${pCheck.reason}`);
            }
          }
          partFiles.push(partPath);
          completedOffset += dlRes.downloadedBytes || Number(part.size) || 0;
        }
        await this._concatFiles(partFiles, tempDest);
      } finally {
        for (const pf of partFiles) {
          await fsp.rm(pf, { force: true }).catch(() => {});
        }
      }
      return {
        url: manifestEntry.parts[0]?.url || `${getMirrorAssetBaseUrl()}/${spec?.assetName || path.basename(tempDest)}`,
        expectedSha256: manifestEntry.sha256 || null,
      };
    }

    const assetName = manifestEntry?.assetName || spec?.assetName || path.basename(tempDest);
    const candidateUrls = [];
    if (manifestEntry?.url) candidateUrls.push(manifestEntry.url);
    const directUrl = `${getMirrorAssetBaseUrl()}/${assetName}`;
    if (!candidateUrls.includes(directUrl)) candidateUrls.push(directUrl);

    let lastErr = null;
    for (const url of candidateUrls) {
      try {
        if (onLog) onLog(`[GitHub Mirror] Подключение к зеркалу: ${url}`);
        await this._streamDownloadToFile(url, tempDest, {
          expectedBytes: Number(manifestEntry?.size) || Math.round((spec?.sizeMb || 0) * 1024 * 1024),
          onProgress,
          timeoutMs,
        });
        return {
          url,
          expectedSha256: manifestEntry?.sha256 || null,
        };
      } catch (err) {
        lastErr = err;
        await fsp.rm(tempDest, { force: true }).catch(() => {});
      }
    }
    throw lastErr || new Error(`GitHub Mirror asset unavailable for ${assetName}`);
  }

  _buildFallbackUrlList(explicitUrls = [], spec = null) {
    const base = [
      ...(Array.isArray(explicitUrls) ? explicitUrls : []),
      ...(Array.isArray(spec?.upstream?.urls) ? spec.upstream.urls : []),
    ].filter(Boolean);

    const out = [];
    const pushUnique = (u) => {
      if (u && !out.includes(u)) out.push(u);
    };
    for (const u of base) pushUnique(u);
    for (const u of base) {
      if (u.startsWith('https://huggingface.co/')) {
        pushUnique(u.replace('https://huggingface.co/', 'https://hf-mirror.com/'));
      }
    }
    return out;
  }

  /**
   * Downloads and validates a single model file with:
   *   1. Existing local file integrity check (rejects HTML/LFS/corrupt cache)
   *   2. Primary: GitHub `ai-models-mirror` Release (manifest + direct asset URL) + SHA-256 + magic check
   *   3. Fallback: Original upstream URL(s) + hf-mirror.com with strict binary/magic validation
   */
  async downloadSingleFileModel({
    modelId = null,
    query = null,
    destPath,
    fallbackUrls = [],
    format = null,
    minBytes = null,
    expectedSha256 = null,
    onProgress = null,
    onLog = null,
    cacheDir = null,
  }) {
    if (!destPath) {
      throw new Error('destPath is required for downloadSingleFileModel');
    }

    let registry = null;
    try {
      registry = loadModelsRegistry();
    } catch {}

    const spec =
      findModelSpec(modelId, registry) ||
      findModelSpec(query, registry) ||
      findModelSpec(path.basename(destPath), registry);

    const effectiveFormat = format || spec?.validation?.format || 'binary';
    const effectiveMinBytes = minBytes !== null && minBytes !== undefined
      ? Number(minBytes)
      : Number(spec?.validation?.minBytes || 1024);

    if (fs.existsSync(destPath)) {
      const existingCheck = validateDownloadedFile(destPath, {
        format: effectiveFormat,
        minBytes: effectiveMinBytes,
        expectedSha256: expectedSha256 || null,
      });
      if (existingCheck.valid) {
        return {
          success: true,
          source: 'cache',
          localPath: destPath,
          size: existingCheck.size,
          modelId: spec?.id || modelId || null,
        };
      }
      if (onLog) {
        onLog(`Обнаружен повреждённый локальный файл (${existingCheck.reason}). Удаление и перескачивание...`, 'warn');
      }
      await fsp.rm(destPath, { force: true }).catch(() => {});
    }

    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    const tempDl = `${destPath}.download_${Date.now()}`;
    const errors = [];

    // 1. Primary: GitHub Mirror Release
    if (process.env.ADM_AI_MODELS_DISABLE_MIRROR !== '1') {
      try {
        const manifest = await this.fetchManifest(false, cacheDir || path.dirname(destPath));
        const manifestEntry =
          (spec?.id && manifest?.models?.[spec.id]) ||
          Object.values(manifest?.models || {}).find(
            (m) => m?.assetName === (spec?.assetName || path.basename(destPath))
          ) ||
          null;

        if (manifestEntry || spec) {
          const mirrorRes = await this._downloadFromMirrorEntry({
            spec,
            manifestEntry,
            tempDest: tempDl,
            onProgress,
            onLog,
          });

          const shaToVerify = expectedSha256 || mirrorRes.expectedSha256 || null;
          const check = validateDownloadedFile(tempDl, {
            format: effectiveFormat,
            minBytes: effectiveMinBytes,
            expectedSha256: shaToVerify,
          });
          if (!check.valid) {
            throw new Error(`Валидация файла с GitHub Mirror не пройдена: ${check.reason}`);
          }

          await this._moveFileAtomic(tempDl, destPath);
          const actualSha = shaToVerify || computeFileSha256(destPath);
          if (onProgress) onProgress({ percent: 100, downloadedBytes: check.size, totalBytes: check.size });
          if (onLog) onLog(`✓ Модель ${path.basename(destPath)} скачана с GitHub Mirror и проверена.`);
          return {
            success: true,
            source: 'github-mirror',
            url: mirrorRes.url,
            localPath: destPath,
            sha256: actualSha,
            size: check.size,
            modelId: spec?.id || modelId || null,
          };
        }
      } catch (mirrorErr) {
        errors.push(`GitHub Mirror: ${mirrorErr.message}`);
        if (onLog) {
          onLog(`GitHub Mirror недоступен (${mirrorErr.message}). Переход на резервный оригинальный источник...`, 'warn');
        }
        await fsp.rm(tempDl, { force: true }).catch(() => {});
      }
    }

    // 2. Fallback: Original Upstream URLs (+ hf-mirror) with strict validation
    const upstreamUrls = this._buildFallbackUrlList(fallbackUrls, spec);
    const timeoutMs = Number(process.env.ADM_UPSTREAM_DOWNLOAD_TIMEOUT_MS) || 60000;

    for (const url of upstreamUrls) {
      try {
        if (onLog) onLog(`[Fallback Upstream] Подключение к источнику: ${url}...`);
        await this._streamDownloadToFile(url, tempDl, {
          expectedBytes: Math.round((spec?.sizeMb || 0) * 1024 * 1024),
          onProgress,
          timeoutMs,
        });

        const check = validateDownloadedFile(tempDl, {
          format: effectiveFormat,
          minBytes: effectiveMinBytes,
          expectedSha256: expectedSha256 || null,
        });
        if (!check.valid) {
          throw new Error(`Валидация резервного файла не пройдена (${url}): ${check.reason}`);
        }

        await this._moveFileAtomic(tempDl, destPath);
        const actualSha = computeFileSha256(destPath);
        if (onProgress) onProgress({ percent: 100, downloadedBytes: check.size, totalBytes: check.size });
        if (onLog) onLog(`✓ Модель ${path.basename(destPath)} скачана из резервного источника и прошла проверку целостности.`);
        return {
          success: true,
          source: 'upstream-fallback',
          url,
          localPath: destPath,
          sha256: actualSha,
          size: check.size,
          modelId: spec?.id || modelId || null,
        };
      } catch (upErr) {
        errors.push(`${url}: ${upErr.message}`);
        if (onLog) onLog(`Предупреждение при резервной загрузке (${url}): ${upErr.message}`, 'warn');
        await fsp.rm(tempDl, { force: true }).catch(() => {});
      }
    }

    throw new Error(
      `Не удалось скачать и верифицировать модель ${path.basename(destPath)}: ${errors.join(' | ')}`
    );
  }

  /**
   * Ensures a multi-file repo model (Transformers.js ONNX / Pyannote / Whisper / Translation)
   * is downloaded into `targetDir/<org>/<repo>`, using GitHub Mirror tar.gz first + strict validation.
   */
  async ensureRepoModel({
    repoId,
    modelId = null,
    targetDir,
    validationSpec = null,
    onProgress = null,
    onLog = null,
    cacheDir = null,
  }) {
    if (!repoId || !targetDir) {
      throw new Error('repoId and targetDir are required for ensureRepoModel');
    }

    let registry = null;
    try {
      registry = loadModelsRegistry();
    } catch {}

    const spec = findModelSpec(modelId || repoId, registry) || findModelSpec(repoId, registry);
    const valSpec = validationSpec || spec?.validation || { requiredFiles: ['config.json'] };
    const repoSubDir = path.join(targetDir, ...String(repoId).split('/'));

    // 1. Check existing valid installation on disk
    if (fs.existsSync(repoSubDir)) {
      const existingCheck = validateExtractedModelDir(repoSubDir, valSpec);
      if (existingCheck.valid) {
        return {
          success: true,
          source: 'cache',
          modelDir: repoSubDir,
          modelId: spec?.id || modelId || null,
        };
      }
      if (onLog) {
        onLog(`Локальный кэш ${repoId} повреждён (${existingCheck.reason}), выполняется переустановка...`, 'warn');
      }
    }

    if (process.env.ADM_AI_MODELS_DISABLE_MIRROR === '1' || !spec) {
      return {
        success: false,
        source: 'mirror-skipped',
        modelDir: repoSubDir,
        reason: spec ? 'Mirror disabled by env' : `Model ${repoId} not in registry`,
      };
    }

    const tempArchive = path.join(os.tmpdir(), `adm_mirror_${spec.id}_${Date.now()}.tar.gz`);
    const stagingDir = path.join(targetDir, `.staging_${spec.id}_${Date.now()}`);

    try {
      const manifest = await this.fetchManifest(false, cacheDir || targetDir);
      const manifestEntry =
        manifest?.models?.[spec.id] ||
        Object.values(manifest?.models || {}).find((m) => m?.target?.repo === repoId) ||
        null;

      if (onLog) {
        onLog(`[GitHub Mirror] Загрузка архива модели ${repoId}...`);
      }

      const mirrorRes = await this._downloadFromMirrorEntry({
        spec,
        manifestEntry,
        tempDest: tempArchive,
        onProgress,
        onLog,
      });

      const arcCheck = validateDownloadedFile(tempArchive, {
        format: 'tar_gz',
        minBytes: Number(valSpec.minBytes || spec.validation?.minBytes || 10000),
        expectedSha256: mirrorRes.expectedSha256 || null,
      });
      if (!arcCheck.valid) {
        throw new Error(`Повреждённый архив модели ${repoId}: ${arcCheck.reason}`);
      }

      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      await extractTarGz(tempArchive, stagingDir);

      const dirCheck = validateExtractedModelDir(stagingDir, valSpec);
      if (!dirCheck.valid) {
        throw new Error(`Содержимое распакованной модели ${repoId} не прошло валидацию: ${dirCheck.reason}`);
      }

      await this._moveDirAtomic(stagingDir, repoSubDir);
      if (onProgress) onProgress({ percent: 100, downloadedBytes: arcCheck.size, totalBytes: arcCheck.size });
      if (onLog) onLog(`✓ Модель ${repoId} развёрнута из GitHub Mirror и проверена.`);

      return {
        success: true,
        source: 'github-mirror',
        url: mirrorRes.url,
        modelDir: repoSubDir,
        sha256: mirrorRes.expectedSha256 || computeFileSha256(tempArchive),
        modelId: spec.id,
      };
    } catch (err) {
      log?.warn?.(`[ModelMirrorService] Mirror repo download failed for ${repoId}: ${err.message}`);
      return {
        success: false,
        source: 'mirror-failed',
        modelDir: repoSubDir,
        error: err.message,
      };
    } finally {
      await fsp.rm(tempArchive, { force: true }).catch(() => {});
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Ensures a HuggingFace hub snapshot is unpacked into $HF_HOME/hub/models--<org>--<repo>/snapshots/main
   * with refs/main containing "main", matching the HuggingFace Hub directory cache layout.
   */
  async ensureHfHubSnapshotModel({
    repoId,
    modelId = null,
    hfHome = null,
    validationSpec = null,
    onProgress = null,
    onLog = null,
  }) {
    if (!repoId) throw new Error('repoId is required for ensureHfHubSnapshotModel');
    const hubDir = hfHome
      ? path.join(hfHome, 'hub')
      : (process.env.HF_HOME ? path.join(process.env.HF_HOME, 'hub') : path.join(this.getDefaultModelsRoot(), 'huggingface', 'hub'));

    const slug = 'models--' + String(repoId).replace(/\//g, '--');
    const repoDir = path.join(hubDir, slug);
    const snapshotDir = path.join(repoDir, 'snapshots', 'main');
    const refFile = path.join(repoDir, 'refs', 'main');

    let registry = null;
    try {
      registry = loadModelsRegistry();
    } catch {}

    const spec = findModelSpec(modelId || repoId, registry) || findModelSpec(repoId, registry);
    const valSpec = validationSpec || spec?.validation || { requiredFiles: ['config.json'] };

    // 1. Check existing snapshot
    if (fs.existsSync(snapshotDir)) {
      const check = validateExtractedModelDir(snapshotDir, valSpec);
      if (check.valid) {
        return { success: true, source: 'cache', snapshotDir, modelId: spec?.id || modelId || null };
      }
      if (onLog) onLog(`Локальный snapshot ${repoId} повреждён (${check.reason}), переустановка...`, 'warn');
    }

    if (process.env.ADM_AI_MODELS_DISABLE_MIRROR === '1' || !spec) {
      return { success: false, source: 'mirror-skipped', snapshotDir, reason: spec ? 'Mirror disabled' : 'Not registered' };
    }

    const tempArchive = path.join(os.tmpdir(), `adm_hf_mirror_${spec.id}_${Date.now()}.tar.gz`);
    const stagingDir = path.join(repoDir, `.staging_${spec.id}_${Date.now()}`);

    try {
      const manifest = await this.fetchManifest(false, hubDir);
      const manifestEntry =
        manifest?.models?.[spec.id] ||
        Object.values(manifest?.models || {}).find((m) => m?.target?.repo === repoId) ||
        null;

      if (onLog) onLog(`[GitHub Mirror] Скачивание snapshot архива для ${repoId}...`);
      const mirrorRes = await this._downloadFromMirrorEntry({
        spec,
        manifestEntry,
        tempDest: tempArchive,
        onProgress,
        onLog,
      });

      const arcCheck = validateDownloadedFile(tempArchive, {
        format: 'tar_gz',
        minBytes: Number(valSpec.minBytes || spec.validation?.minBytes || 10000),
        expectedSha256: mirrorRes.expectedSha256 || null,
      });
      if (!arcCheck.valid) {
        throw new Error(`Повреждённый архив модели ${repoId}: ${arcCheck.reason}`);
      }

      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      await extractTarGz(tempArchive, stagingDir);

      const dirCheck = validateExtractedModelDir(stagingDir, valSpec);
      if (!dirCheck.valid) {
        throw new Error(`Snapshot ${repoId} распакован с ошибкой: ${dirCheck.reason}`);
      }

      await this._moveDirAtomic(stagingDir, snapshotDir);
      await fsp.mkdir(path.dirname(refFile), { recursive: true });
      await fsp.writeFile(refFile, 'main', 'utf8');

      if (onProgress) onProgress({ percent: 100, downloadedBytes: arcCheck.size, totalBytes: arcCheck.size });
      if (onLog) onLog(`✓ HF snapshot ${repoId} успешно развернут в ${snapshotDir}`);
      return {
        success: true,
        source: 'github-mirror',
        snapshotDir,
        sha256: mirrorRes.expectedSha256 || computeFileSha256(tempArchive),
        modelId: spec.id,
      };
    } catch (err) {
      log?.warn?.(`[ModelMirrorService] ensureHfHubSnapshotModel failed for ${repoId}: ${err.message}`);
      return { success: false, source: 'mirror-failed', snapshotDir, error: err.message };
    } finally {
      await fsp.rm(tempArchive, { force: true }).catch(() => {});
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Ensures a PyTorch torch.hub checkpoint file is present and validated under <torchHome>/hub/checkpoints/
   */
  async ensureTorchCheckpointFile({
    modelId,
    filename,
    torchHome = null,
    fallbackUrls = [],
    format = 'torch_zip_or_pickle',
    minBytes = 50000000,
    onLog = null,
  }) {
    const baseDir = torchHome || (process.env.TORCH_HOME ? process.env.TORCH_HOME : path.join(this.getDefaultModelsRoot(), 'torch'));
    const destPath = path.join(baseDir, 'hub', 'checkpoints', filename);
    return this.downloadSingleFileModel({
      modelId,
      query: filename,
      destPath,
      fallbackUrls,
      format,
      minBytes,
      onLog,
    });
  }
}

const instance = new ModelMirrorService();
instance.ModelMirrorService = ModelMirrorService;
module.exports = instance;
