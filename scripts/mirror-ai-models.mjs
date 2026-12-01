#!/usr/bin/env node
/**
 * Incremental & Resilient GitHub AI Models Mirror Builder (CI).
 *
 * - Compares each model's canonical specHash in electron/config/models-registry.json
 *   against ai_models_manifest.json + live assets on GitHub Release `ai-models-mirror`.
 * - Skips unchanged models completely.
 * - Downloads, validates (SHA-256 + binary/magic/structure + Python check), packages,
 *   splits >1.90GB files if needed, and uploads ONLY added/changed models.
 * - If an upstream model (HuggingFace / GitHub) is broken/404/corrupted during update,
 *   preserves the last-known-good asset & manifest entry so the app never breaks.
 * - Removes assets belonging solely to models deleted from the registry.
 */

import fs from 'fs';
import path from 'path';
import https from 'https';
import http from 'http';
import { createRequire } from 'module';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const {
  MIRROR_REPOSITORY,
  MIRROR_RELEASE_TAG,
  loadModelsRegistry,
  computeModelSpecHash,
  computeFileSha256,
  validateDownloadedFile,
  validateExtractedModelDir,
} = require(path.join(ROOT_DIR, 'electron', 'lib', 'modelValidator.cjs'));

const PART_THRESHOLD_BYTES = 1_900_000_000; // < 2 GiB GitHub release asset limit

export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    dryRun: false,
    forceRebuildAll: false,
    deleteRemoved: true,
    allowPartial: false,
    onlyModelIds: new Set(),
    registryPath: null,
    outDir: path.join(ROOT_DIR, 'out', 'models-mirror'),
    repo: process.env.GITHUB_REPOSITORY || MIRROR_REPOSITORY,
    tag: MIRROR_RELEASE_TAG,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force-rebuild-all') opts.forceRebuildAll = true;
    else if (a === '--no-delete-removed') opts.deleteRemoved = false;
    else if (a === '--allow-partial') opts.allowPartial = true;
    else if (a === '--model-ids' && argv[i + 1]) {
      const ids = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const id of ids) opts.onlyModelIds.add(id);
    } else if (a.startsWith('--model-ids=')) {
      const ids = a
        .slice('--model-ids='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const id of ids) opts.onlyModelIds.add(id);
    } else if (a === '--registry' && argv[i + 1]) {
      opts.registryPath = path.resolve(argv[++i]);
    } else if (a === '--out-dir' && argv[i + 1]) {
      opts.outDir = path.resolve(argv[++i]);
    }
  }
  return opts;
}

export function getExpectedAssetNamesForEntry(entry) {
  if (!entry) return [];
  if (entry.multipart && Array.isArray(entry.parts) && entry.parts.length > 0) {
    return entry.parts.map((p) => p.name).filter(Boolean);
  }
  return entry.assetName ? [entry.assetName] : [];
}

/**
 * Computes deterministic incremental plan comparing local registry models
 * against the currently deployed manifest + release assets.
 */
export function planMirrorUpdates({
  registryModels,
  existingManifest = null,
  releaseAssets = [],
  forceRebuildAll = false,
  onlyModelIds = new Set(),
}) {
  const existingModels = existingManifest?.models && typeof existingManifest.models === 'object'
    ? existingManifest.models
    : {};
  const assetByName = new Map(releaseAssets.map((a) => [a.name, a]));

  const unchanged = [];
  const toBuild = [];
  const localIdSet = new Set();

  for (const model of registryModels) {
    localIdSet.add(model.id);
    const specHash = computeModelSpecHash(model);
    const prev = existingModels[model.id] || null;
    const prevAssetNames = getExpectedAssetNamesForEntry(prev);
    const hasAllPrevAssets =
      prevAssetNames.length > 0 &&
      prevAssetNames.every((name) => {
        const asset = assetByName.get(name);
        return asset && Number(asset.size || 0) > 0;
      });

    const isTargeted = onlyModelIds && onlyModelIds.size > 0;
    const specificallyRequested = isTargeted && onlyModelIds.has(model.id);

    if (isTargeted && !specificallyRequested) {
      if (prev && hasAllPrevAssets) {
        unchanged.push({ model, specHash, prevEntry: prev, reason: 'not_in_target_filter' });
        continue;
      }
      // If missing remotely and not targeted, do not synthesize false entry; skip or keep absent
      continue;
    }

    if (!forceRebuildAll && !specificallyRequested && prev && prev.specHash === specHash && hasAllPrevAssets) {
      unchanged.push({ model, specHash, prevEntry: prev, reason: 'spec_hash_and_assets_match' });
    } else {
      toBuild.push({
        model,
        specHash,
        prevEntry: prev,
        hasPrevAssets: hasAllPrevAssets,
        reason: !prev
          ? 'new_model'
          : !hasAllPrevAssets
            ? 'missing_release_asset'
            : specificallyRequested
              ? 'targeted_rebuild'
              : forceRebuildAll
                ? 'force_rebuild'
                : 'spec_changed',
      });
    }
  }

  const remainingAssetNames = new Set(registryModels.map((m) => m.assetName));
  const removed = [];
  const assetsToDelete = new Set();

  for (const [prevId, prevEntry] of Object.entries(existingModels)) {
    if (!localIdSet.has(prevId)) {
      removed.push({ id: prevId, prevEntry });
      for (const aName of getExpectedAssetNamesForEntry(prevEntry)) {
        if (!remainingAssetNames.has(aName)) {
          assetsToDelete.add(aName);
          assetsToDelete.add(`${aName}.sha256`);
        }
      }
    }
  }

  return {
    unchanged,
    toBuild,
    removed,
    assetsToDelete: Array.from(assetsToDelete),
  };
}

function httpGetText(url, token = null, allow404 = false) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent': 'ADM-Models-Mirror-CI',
          Accept: 'application/vnd.github+json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          httpGetText(nextUrl, token, allow404).then(resolve, reject);
          return;
        }
        let body = '';
        res.on('data', (chunk) => {
          body += chunk.toString('utf8');
        });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(body);
          } else if (allow404 && res.statusCode === 404) {
            resolve(null);
          } else {
            reject(new Error(`HTTP ${res.statusCode} for ${url}: ${body.slice(0, 200)}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(30000, () => {
      req.destroy(new Error(`Request timeout for ${url}`));
    });
  });
}

function downloadStreamToFile(url, destFile, token = null, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 8) {
      return reject(new Error(`Too many redirects while downloading ${url}`));
    }
    const client = url.startsWith('https') ? https : http;
    const req = client.get(
      url,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; ADM-Models-Mirror-CI/1.0)',
          Accept: '*/*',
          ...(token && url.includes('huggingface.co') ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          downloadStreamToFile(nextUrl, destFile, token, redirectCount + 1).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} from ${url}`));
        }
        fs.mkdirSync(path.dirname(destFile), { recursive: true });
        const out = fs.createWriteStream(destFile);
        res.pipe(out);
        out.on('finish', () => {
          out.close(() => resolve());
        });
        out.on('error', (err) => {
          try {
            fs.unlinkSync(destFile);
          } catch {}
          reject(err);
        });
        res.on('error', (err) => {
          try {
            fs.unlinkSync(destFile);
          } catch {}
          reject(err);
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(120000, () => {
      req.destroy(new Error(`Download socket timeout for ${url}`));
    });
  });
}

function runPythonValidator(args) {
  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  execFileSync(pyBin, [path.join(ROOT_DIR, 'scripts', 'validate_model.py'), ...args], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    env: process.env,
  });
}

export function splitLargeFileForGithub(filePath, thresholdBytes = PART_THRESHOLD_BYTES) {
  const size = fs.statSync(filePath).size;
  if (size <= thresholdBytes) {
    return {
      multipart: false,
      uploadFiles: [filePath],
      parts: [],
      totalSize: size,
    };
  }

  const parts = [];
  const uploadFiles = [];
  const bufSize = 8 * 1024 * 1024;
  const buf = Buffer.allocUnsafe(bufSize);
  const fd = fs.openSync(filePath, 'r');
  let offset = 0;
  let partNum = 1;

  try {
    while (offset < size) {
      const partPath = `${filePath}.part${partNum}`;
      const outFd = fs.openSync(partPath, 'w');
      let writtenInPart = 0;
      try {
        while (offset < size && writtenInPart < thresholdBytes) {
          const toRead = Math.min(bufSize, thresholdBytes - writtenInPart, size - offset);
          const n = fs.readSync(fd, buf, 0, toRead, offset);
          if (n <= 0) break;
          fs.writeSync(outFd, buf, 0, n);
          offset += n;
          writtenInPart += n;
        }
      } finally {
        fs.closeSync(outFd);
      }
      const partSha = computeFileSha256(partPath);
      parts.push({
        name: path.basename(partPath),
        size: writtenInPart,
        sha256: partSha,
      });
      uploadFiles.push(partPath);
      partNum++;
    }
  } finally {
    fs.closeSync(fd);
  }

  return {
    multipart: true,
    uploadFiles,
    parts,
    totalSize: size,
  };
}

function createDeterministicTarGz(srcDir, destArchive) {
  fs.mkdirSync(path.dirname(destArchive), { recursive: true });
  execFileSync(
    'tar',
    [
      '--sort=name',
      '--mtime=@0',
      '--owner=0',
      '--group=0',
      '--numeric-owner',
      '-czf',
      destArchive,
      '-C',
      srcDir,
      '.',
    ],
    { stdio: 'inherit' }
  );
}

async function fetchAndValidateModelArtifact(model, stageDir) {
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  const hfToken = process.env.HF_TOKEN || null;

  const finalArtifact = path.join(stageDir, model.assetName);
  let usedOrigin = null;

  if (model.upstream?.type === 'direct_urls') {
    const urls = Array.isArray(model.upstream.urls) ? model.upstream.urls : [];
    const errors = [];
    for (const url of urls) {
      const tempDl = path.join(stageDir, `${model.assetName}.download`);
      try {
        console.log(`  [${model.id}] Downloading from upstream: ${url}`);
        await downloadStreamToFile(url, tempDl, hfToken);
        const nodeCheck = validateDownloadedFile(tempDl, {
          format: model.validation?.format || 'binary',
          minBytes: model.validation?.minBytes || 1024,
        });
        if (!nodeCheck.valid) {
          throw new Error(`Node validation failed: ${nodeCheck.reason}`);
        }
        runPythonValidator([
          '--validate-file',
          tempDl,
          '--format',
          model.validation?.format || 'binary',
          '--min-bytes',
          String(model.validation?.minBytes || 1024),
        ]);
        fs.renameSync(tempDl, finalArtifact);
        usedOrigin = url;
        break;
      } catch (err) {
        errors.push(`${url} -> ${err.message}`);
        try {
          if (fs.existsSync(tempDl)) fs.unlinkSync(tempDl);
        } catch {}
      }
    }
    if (!usedOrigin) {
      throw new Error(`All upstream URLs failed for ${model.id}: ${errors.join(' | ')}`);
    }
  } else if (model.upstream?.type === 'hf_repo') {
    const snapDir = path.join(stageDir, 'snapshot');
    const repoId = model.upstream.repo;
    console.log(`  [${model.id}] Fetching HF repo snapshot: ${repoId}`);
    runPythonValidator([
      '--fetch-hf',
      repoId,
      '--dest-dir',
      snapDir,
      '--allow-patterns-json',
      JSON.stringify(model.upstream.allowPatterns || []),
      '--ignore-patterns-json',
      JSON.stringify(model.upstream.ignorePatterns || []),
      '--validate-dir',
      snapDir,
      '--required-files-json',
      JSON.stringify(model.validation?.requiredFiles || []),
      '--weight-exts-json',
      JSON.stringify(model.validation?.requiredWeightExts || []),
    ]);

    const dirCheck = validateExtractedModelDir(snapDir, model.validation);
    if (!dirCheck.valid) {
      throw new Error(`Snapshot validation failed for ${repoId}: ${dirCheck.reason}`);
    }

    console.log(`  [${model.id}] Packaging deterministic archive ${model.assetName}...`);
    createDeterministicTarGz(snapDir, finalArtifact);
    const arcCheck = validateDownloadedFile(finalArtifact, {
      format: 'tar_gz',
      minBytes: model.validation?.minBytes || 10000,
    });
    if (!arcCheck.valid) {
      throw new Error(`Archive validation failed: ${arcCheck.reason}`);
    }
    runPythonValidator([
      '--validate-file',
      finalArtifact,
      '--format',
      'tar_gz',
      '--min-bytes',
      String(model.validation?.minBytes || 10000),
    ]);
    fs.rmSync(snapDir, { recursive: true, force: true });
    usedOrigin = `https://huggingface.co/${repoId}`;
  } else {
    throw new Error(`Unsupported upstream.type for ${model.id}: ${model.upstream?.type}`);
  }

  const sha256 = computeFileSha256(finalArtifact);
  const splitInfo = splitLargeFileForGithub(finalArtifact);

  const shaSidecarPath = `${finalArtifact}.sha256`;
  fs.writeFileSync(shaSidecarPath, `${sha256}  ${model.assetName}\n`, 'utf8');
  splitInfo.uploadFiles.push(shaSidecarPath);

  return {
    finalArtifact,
    sha256,
    totalSize: splitInfo.totalSize,
    multipart: splitInfo.multipart,
    parts: splitInfo.parts,
    uploadFiles: splitInfo.uploadFiles,
    usedOrigin,
  };
}

function ghEnsureReleaseExists(repo, tag) {
  try {
    execFileSync('gh', ['release', 'view', tag, '--repo', repo], { stdio: 'ignore' });
  } catch {
    console.log(`[Mirror CI] Creating evergreen release '${tag}' in ${repo}...`);
    execFileSync(
      'gh',
      [
        'release',
        'create',
        tag,
        '--repo',
        repo,
        '--title',
        'AI Models Mirror (Validated Cache)',
        '--notes',
        'Автоматически поддерживаемое и валидируемое зеркало всех AI-моделей приложения Anime Dub Manager. Пересобирается инкрементально при изменении реестра моделей; при сбое HuggingFace сохраняет последнюю рабочую версию.',
      ],
      { stdio: 'inherit' }
    );
  }
}

function ghUploadAssets(repo, tag, files) {
  execFileSync('gh', ['release', 'upload', tag, ...files, '--repo', repo, '--clobber'], {
    stdio: 'inherit',
  });
}

function ghDeleteAssetSafe(repo, tag, assetName) {
  try {
    execFileSync('gh', ['release', 'delete-asset', tag, assetName, '--repo', repo, '-y'], {
      stdio: 'ignore',
    });
  } catch {}
}

function writeStepSummary(markdown) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) {
    fs.appendFileSync(summaryFile, markdown + '\n', 'utf8');
  }
}

async function main() {
  const opts = parseCliArgs();
  const registry = loadModelsRegistry(opts.registryPath);
  const token = process.env.GITHUB_TOKEN || null;

  console.log(`[Mirror CI] Loaded ${registry.models.length} models from registry.`);
  console.log(`[Mirror CI] Target repository: ${opts.repo}, release tag: ${opts.tag}`);

  const releaseRaw = await httpGetText(
    `https://api.github.com/repos/${opts.repo}/releases/tags/${opts.tag}`,
    token,
    true
  );
  const releaseJson = releaseRaw ? JSON.parse(releaseRaw) : null;
  const releaseAssets = Array.isArray(releaseJson?.assets) ? releaseJson.assets : [];

  let existingManifest = null;
  const manifestAsset = releaseAssets.find((a) => a.name === 'ai_models_manifest.json');
  if (manifestAsset?.browser_download_url) {
    try {
      const mRaw = await httpGetText(manifestAsset.browser_download_url, token, true);
      if (mRaw) existingManifest = JSON.parse(mRaw);
    } catch (err) {
      console.warn(`[Mirror CI] Warning reading existing manifest: ${err.message}`);
    }
  }

  const plan = planMirrorUpdates({
    registryModels: registry.models,
    existingManifest,
    releaseAssets,
    forceRebuildAll: opts.forceRebuildAll,
    onlyModelIds: opts.onlyModelIds,
  });

  console.log(
    `[Mirror CI] Plan: unchanged=${plan.unchanged.length}, toBuild=${plan.toBuild.length}, removed=${plan.removed.length}`
  );
  for (const item of plan.toBuild) {
    console.log(`  -> BUILD [${item.model.id}] (${item.reason})`);
  }
  for (const item of plan.removed) {
    console.log(`  -> REMOVE [${item.id}]`);
  }

  if (opts.dryRun) {
    console.log('[Mirror CI] Dry run finished.');
    return;
  }

  if (plan.toBuild.length === 0 && plan.removed.length === 0 && existingManifest) {
    console.log('[Mirror CI] All models up to date and validated. Skipping rebuild completely.');
    writeStepSummary(
      `### AI Models Mirror\n- Все модели (${plan.unchanged.length}) актуальны, пересборка не требуется.`
    );
    return;
  }

  ghEnsureReleaseExists(opts.repo, opts.tag);
  fs.mkdirSync(opts.outDir, { recursive: true });

  const baseDownloadUrl = `https://github.com/${opts.repo}/releases/download/${opts.tag}`;
  const nextModels = {};

  for (const item of plan.unchanged) {
    nextModels[item.model.id] = item.prevEntry;
  }

  const builtOk = [];
  const preservedLkg = [];
  const failedNew = [];
  const nowIso = new Date().toISOString();

  for (const item of plan.toBuild) {
    const { model, specHash, prevEntry, hasPrevAssets } = item;
    const stageDir = path.join(opts.outDir, 'stage', model.id);
    console.log(`\n[Mirror CI] Processing ${model.id} (${item.reason})...`);

    try {
      const built = await fetchAndValidateModelArtifact(model, stageDir);
      ghUploadAssets(opts.repo, opts.tag, built.uploadFiles);

      // Clean up stale assets if switching between single-file and multipart
      const newAssetSet = new Set(built.uploadFiles.map((f) => path.basename(f)));
      for (const oldAsset of getExpectedAssetNamesForEntry(prevEntry)) {
        if (!newAssetSet.has(oldAsset)) {
          ghDeleteAssetSafe(opts.repo, opts.tag, oldAsset);
        }
      }

      const partsWithUrls = built.parts.map((p) => ({
        name: p.name,
        size: p.size,
        sha256: p.sha256,
        url: `${baseDownloadUrl}/${p.name}`,
      }));

      nextModels[model.id] = {
        id: model.id,
        category: model.category,
        assetName: model.assetName,
        packaging: model.packaging || 'file',
        target: model.target || {},
        specHash,
        size: built.totalSize,
        sha256: built.sha256,
        url: built.multipart ? partsWithUrls[0].url : `${baseDownloadUrl}/${model.assetName}`,
        sha256Url: `${baseDownloadUrl}/${model.assetName}.sha256`,
        multipart: built.multipart,
        parts: partsWithUrls,
        upstreamOrigin: built.usedOrigin,
        validation: model.validation || {},
        updatedAt: nowIso,
        lastKnownGood: false,
        status: 'ok',
      };
      builtOk.push(model.id);
      console.log(`  ✓ [${model.id}] Uploaded & verified (sha256=${built.sha256.slice(0, 12)}...).`);
    } catch (err) {
      console.error(`  ❌ [${model.id}] Failed: ${err.message}`);
      if (prevEntry && hasPrevAssets) {
        console.warn(`  🛡️ [${model.id}] Preserving LAST-KNOWN-GOOD release asset & manifest entry!`);
        nextModels[model.id] = {
          ...prevEntry,
          lastKnownGood: true,
          lastCheckStatus: 'upstream_failed_preserved',
          lastCheckError: String(err.message || err).slice(0, 500),
          lastCheckAt: nowIso,
        };
        preservedLkg.push({ id: model.id, error: err.message });
      } else if (model.allowSkipIfUpstreamGated) {
        console.warn(`  🛡️ [${model.id}] Upstream gated model skipped (no prior release asset, and CI lacks required HuggingFace access token).`);
      } else {
        failedNew.push({ id: model.id, error: err.message });
      }
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  }

  if (opts.deleteRemoved && plan.assetsToDelete.length > 0) {
    for (const obsoleteAsset of plan.assetsToDelete) {
      console.log(`[Mirror CI] Removing obsolete asset from release: ${obsoleteAsset}`);
      ghDeleteAssetSafe(opts.repo, opts.tag, obsoleteAsset);
    }
  }

  const nextManifest = {
    schemaVersion: 1,
    releaseTag: opts.tag,
    repository: opts.repo,
    generatedAt: new Date().toISOString(),
    models: nextModels,
  };

  const manifestOutPath = path.join(opts.outDir, 'ai_models_manifest.json');
  fs.writeFileSync(manifestOutPath, JSON.stringify(nextManifest, null, 2) + '\n', 'utf8');
  ghUploadAssets(opts.repo, opts.tag, [manifestOutPath]);
  console.log(`[Mirror CI] Published updated ai_models_manifest.json (${Object.keys(nextModels).length} models).`);

  const summaryLines = [
    `### AI Models Mirror Summary (${opts.tag})`,
    `- **Unchanged (skipped)**: ${plan.unchanged.length}`,
    `- **Built & Validated**: ${builtOk.length}${builtOk.length ? ` (${builtOk.join(', ')})` : ''}`,
    `- **Preserved Last-Known-Good (upstream failed)**: ${preservedLkg.length}${preservedLkg.length ? ` (${preservedLkg.map((x) => x.id).join(', ')})` : ''}`,
    `- **Removed**: ${plan.removed.length}${plan.removed.length ? ` (${plan.removed.map((x) => x.id).join(', ')})` : ''}`,
    `- **Failed New (no prior asset)**: ${failedNew.length}${failedNew.length ? ` (${failedNew.map((x) => `${x.id}: ${x.error}`).join('; ')})` : ''}`,
  ];
  writeStepSummary(summaryLines.join('\n'));

  if (failedNew.length > 0 && !opts.allowPartial) {
    throw new Error(
      `New model mirror build failed for: ${failedNew.map((f) => `${f.id} (${f.error})`).join(', ')}`
    );
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main().catch((err) => {
    console.error('[Mirror CI] Fatal error:', err);
    process.exit(1);
  });
}
