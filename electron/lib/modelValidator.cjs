const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MIRROR_REPOSITORY = 'svatowl-tech/Anime-Dub-Manager';
const MIRROR_RELEASE_TAG = 'ai-models-mirror';
const DEFAULT_MIRROR_MANIFEST_URL = `https://github.com/${MIRROR_REPOSITORY}/releases/download/${MIRROR_RELEASE_TAG}/ai_models_manifest.json`;
const DEFAULT_MIRROR_ASSET_BASE = `https://github.com/${MIRROR_REPOSITORY}/releases/download/${MIRROR_RELEASE_TAG}`;
const SPEC_HASH_FORMAT_VERSION = 1;

function getMirrorManifestUrl() {
  return process.env.ADM_AI_MODELS_MANIFEST_URL || DEFAULT_MIRROR_MANIFEST_URL;
}

function getMirrorAssetBaseUrl() {
  return process.env.ADM_AI_MODELS_ASSET_BASE_URL || DEFAULT_MIRROR_ASSET_BASE;
}

function resolveRegistryPath() {
  const candidates = [];
  if (process.env.ADM_AI_MODELS_REGISTRY_PATH) {
    candidates.push(process.env.ADM_AI_MODELS_REGISTRY_PATH);
  }
  candidates.push(
    path.join(__dirname, '..', 'config', 'models-registry.json'),
    path.join(process.cwd(), 'electron', 'config', 'models-registry.json')
  );
  if (process.resourcesPath) {
    candidates.unshift(
      path.join(process.resourcesPath, 'app.asar.unpacked', 'electron', 'config', 'models-registry.json'),
      path.join(process.resourcesPath, 'electron', 'config', 'models-registry.json')
    );
  }
  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) {
      return cand;
    }
  }
  return candidates[0];
}

function loadModelsRegistry(registryPath = null) {
  const target = registryPath || resolveRegistryPath();
  const raw = fs.readFileSync(target, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || !Array.isArray(parsed.models)) {
    throw new Error(`Invalid models registry format at ${target}`);
  }
  return parsed;
}

function computeModelSpecHash(spec) {
  const canonical = {
    v: SPEC_HASH_FORMAT_VERSION,
    id: spec.id,
    category: spec.category,
    assetName: spec.assetName,
    packaging: spec.packaging || 'file',
    target: spec.target || {},
    upstream: spec.upstream || {},
    validation: spec.validation || {},
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function findModelSpec(query, registry = null) {
  if (!query) return null;
  const reg = registry || loadModelsRegistry();
  const q = String(query).trim();
  const qLower = q.toLowerCase();

  return (
    reg.models.find((m) => m.id === q) ||
    reg.models.find((m) => m.target?.uvrModelId === q) ||
    reg.models.find((m) => m.target?.repo === q) ||
    reg.models.find((m) => Array.isArray(m.target?.legacyRepos) && m.target.legacyRepos.includes(q)) ||
    reg.models.find((m) => m.target?.fastWhisperModel === q) ||
    reg.models.find((m) => m.target?.tessLang === q) ||
    reg.models.find((m) => m.target?.langCode === q) ||
    reg.models.find((m) => m.target?.qaModelId === q) ||
    reg.models.find((m) => m.target?.filename && m.target.filename.toLowerCase() === qLower) ||
    reg.models.find((m) => m.assetName && m.assetName.toLowerCase() === qLower) ||
    reg.models.find((m) => m.target?.modelName && m.target.modelName === q) ||
    null
  );
}

function isErrorTextPayload(headerBuf, allowTextFormats = false) {
  const snippet = headerBuf.subarray(0, Math.min(512, headerBuf.length)).toString('utf8');
  const trimmed = snippet.trimStart().toLowerCase();

  if (
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('<head') ||
    trimmed.startsWith('<body') ||
    trimmed.startsWith('<?xml')
  ) {
    return 'HTML/XML error page received instead of model file';
  }
  if (trimmed.startsWith('version https://git-lfs.github.com/spec/v1')) {
    return 'Unresolved Git LFS pointer received instead of binary weights';
  }
  if (
    trimmed.startsWith('entry not found') ||
    trimmed.startsWith('404: not found') ||
    trimmed.startsWith('repository not found') ||
    trimmed.startsWith('invalid username or password')
  ) {
    return `Text error payload received: ${trimmed.slice(0, 60)}`;
  }
  if (!allowTextFormats && trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(snippet);
      if (obj && (obj.error || obj.message)) {
        return `JSON error payload received: ${obj.error || obj.message}`;
      }
    } catch {
      if (trimmed.includes('"error"') || trimmed.includes('"message"')) {
        return 'JSON error response received instead of binary weights';
      }
    }
  }
  return null;
}

function validateSafetensorsHeader(fd, fileSize) {
  if (fileSize < 16) {
    return { valid: false, reason: `Safetensors file too small (${fileSize} bytes)` };
  }
  const lenBuf = Buffer.allocUnsafe(8);
  fs.readSync(fd, lenBuf, 0, 8, 0);
  const headerLenBig = lenBuf.readBigUInt64LE(0);
  if (headerLenBig < 2n || headerLenBig > 100000000n) {
    return { valid: false, reason: `Invalid safetensors header length: ${headerLenBig.toString()}` };
  }
  const headerLen = Number(headerLenBig);
  if (8 + headerLen > fileSize) {
    return {
      valid: false,
      reason: `Truncated safetensors file: header ends at ${8 + headerLen}, fileSize=${fileSize}`,
    };
  }
  const headerBuf = Buffer.allocUnsafe(headerLen);
  fs.readSync(fd, headerBuf, 0, headerLen, 8);
  let headerObj;
  try {
    headerObj = JSON.parse(headerBuf.toString('utf8'));
  } catch (err) {
    return { valid: false, reason: `Invalid safetensors JSON header: ${err.message}` };
  }
  if (!headerObj || typeof headerObj !== 'object' || Array.isArray(headerObj)) {
    return { valid: false, reason: 'Safetensors header is not a JSON object' };
  }

  let tensorCount = 0;
  let maxDataEnd = 0;
  const payloadSize = fileSize - 8 - headerLen;
  for (const [key, meta] of Object.entries(headerObj)) {
    if (key === '__metadata__') continue;
    if (meta && typeof meta === 'object' && Array.isArray(meta.data_offsets) && meta.data_offsets.length === 2) {
      tensorCount++;
      const endOffset = Number(meta.data_offsets[1]);
      if (!Number.isFinite(endOffset) || endOffset < 0) {
        return { valid: false, reason: `Invalid tensor offset for "${key}"` };
      }
      if (endOffset > maxDataEnd) {
        maxDataEnd = endOffset;
      }
    }
  }
  if (tensorCount === 0) {
    return { valid: false, reason: 'Safetensors header contains 0 tensors' };
  }
  if (maxDataEnd > payloadSize) {
    return {
      valid: false,
      reason: `Truncated safetensors weights: expected payload >= ${maxDataEnd} bytes, got ${payloadSize} bytes`,
    };
  }
  return { valid: true };
}

function validateTorchZipOrPickle(headerBuf) {
  if (headerBuf.length < 4) {
    return { valid: false, reason: 'PyTorch checkpoint too small' };
  }
  // Modern PyTorch zip archive (PK\x03\x04 or PK\x05\x06)
  if (headerBuf[0] === 0x50 && headerBuf[1] === 0x4b && (headerBuf[2] === 0x03 || headerBuf[2] === 0x05)) {
    return { valid: true };
  }
  // Python pickle protocol 2..5 (\x80\x02 .. \x80\x05) or legacy ASCII pickle
  if (headerBuf[0] === 0x80 && headerBuf[1] >= 0x02 && headerBuf[1] <= 0x06) {
    return { valid: true };
  }
  return {
    valid: false,
    reason: `Invalid PyTorch checkpoint magic bytes: ${headerBuf.subarray(0, 4).toString('hex')}`,
  };
}

function validateGgmlHeader(headerBuf) {
  if (headerBuf.length < 4) {
    return { valid: false, reason: 'GGML file too small' };
  }
  const magic = headerBuf.subarray(0, 4).toString('ascii');
  const validMagics = new Set(['lmgg', 'fmgg', 'tjgg', 'algg', 'ggml', 'ggmf', 'ggjt', 'ggla', 'GGUF', 'FUGG']);
  if (!validMagics.has(magic)) {
    return {
      valid: false,
      reason: `Invalid GGML magic header "${magic}" (${headerBuf.subarray(0, 4).toString('hex')})`,
    };
  }
  return { valid: true };
}

function validateOnnxHeader(headerBuf) {
  if (headerBuf.length < 8) {
    return { valid: false, reason: 'ONNX file too small' };
  }
  // ONNX is protobuf ModelProto: first field tag byte must have valid wire type (0..5) and field number >= 1
  const tag = headerBuf[0];
  const wireType = tag & 0x07;
  const fieldNum = tag >> 3;
  if (wireType > 5 || fieldNum === 0) {
    return {
      valid: false,
      reason: `Invalid ONNX protobuf header byte: 0x${tag.toString(16)}`,
    };
  }
  return { valid: true };
}

/**
 * Validates a downloaded single file or archive for size, integrity, SHA-256, and binary magic/structure.
 */
function validateDownloadedFile(filePath, opts = {}) {
  const {
    format = 'binary',
    minBytes = 1024,
    expectedSha256 = null,
    expectedSize = null,
  } = opts;

  if (!filePath || !fs.existsSync(filePath)) {
    return { valid: false, reason: `File does not exist: ${filePath}` };
  }

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    return { valid: false, reason: `Cannot stat file: ${err.message}` };
  }
  if (!stat.isFile()) {
    return { valid: false, reason: `Target is not a regular file: ${filePath}` };
  }

  const effectiveMin = Number.isFinite(Number(minBytes)) ? Number(minBytes) : 1024;
  if (stat.size < effectiveMin) {
    return {
      valid: false,
      reason: `File size ${stat.size} bytes is below minimum threshold ${effectiveMin} bytes`,
    };
  }
  if (expectedSize && Number(expectedSize) > 0 && stat.size !== Number(expectedSize)) {
    return {
      valid: false,
      reason: `File size mismatch: expected ${expectedSize} bytes, got ${stat.size} bytes`,
    };
  }

  const allowText = format === 'yaml' || format === 'yml' || format === 'json';
  const fd = fs.openSync(filePath, 'r');
  try {
    const headerBuf = Buffer.allocUnsafe(Math.min(512, stat.size));
    fs.readSync(fd, headerBuf, 0, headerBuf.length, 0);

    const textErr = isErrorTextPayload(headerBuf, allowText);
    if (textErr) {
      return { valid: false, reason: textErr };
    }

    if (format === 'safetensors') {
      const stCheck = validateSafetensorsHeader(fd, stat.size);
      if (!stCheck.valid) return stCheck;
    } else if (format === 'pth' || format === 'pt' || format === 'ckpt' || format === 'torch_zip_or_pickle') {
      const torchCheck = validateTorchZipOrPickle(headerBuf);
      if (!torchCheck.valid) return torchCheck;
    } else if (format === 'onnx') {
      const onnxCheck = validateOnnxHeader(headerBuf);
      if (!onnxCheck.valid) return onnxCheck;
    } else if (format === 'onnx_or_torch') {
      const onnxOk = validateOnnxHeader(headerBuf).valid;
      const torchOk = validateTorchZipOrPickle(headerBuf).valid;
      if (!onnxOk && !torchOk) {
        return { valid: false, reason: 'File is neither a valid ONNX protobuf nor a valid PyTorch checkpoint' };
      }
    } else if (format === 'ggml') {
      const ggmlCheck = validateGgmlHeader(headerBuf);
      if (!ggmlCheck.valid) return ggmlCheck;
    } else if (format === 'tar_gz') {
      if (headerBuf.length < 2 || headerBuf[0] !== 0x1f || headerBuf[1] !== 0x8b) {
        return { valid: false, reason: 'Archive does not start with gzip magic bytes (1f 8b)' };
      }
    } else if (format === 'nemo') {
      const isUstarTar =
        headerBuf.length >= 262 && headerBuf.subarray(257, 262).toString('ascii') === 'ustar';
      const isGzip = headerBuf.length >= 2 && headerBuf[0] === 0x1f && headerBuf[1] === 0x8b;
      const isZip =
        headerBuf.length >= 4 &&
        headerBuf[0] === 0x50 &&
        headerBuf[1] === 0x4b &&
        (headerBuf[2] === 0x03 || headerBuf[2] === 0x05);
      if (!isUstarTar && !isGzip && !isZip) {
        return {
          valid: false,
          reason: `Unrecognized .nemo archive header (${headerBuf.subarray(0, 8).toString('hex')})`,
        };
      }
    } else if (format === 'gzip') {
      if (headerBuf.length < 2 || headerBuf[0] !== 0x1f || headerBuf[1] !== 0x8b) {
        return { valid: false, reason: 'File does not start with gzip magic bytes (1f 8b)' };
      }
      try {
        const zlib = require('zlib');
        if (stat.size <= 60 * 1024 * 1024) {
          zlib.gunzipSync(fs.readFileSync(filePath));
        } else {
          const testChunk = Buffer.allocUnsafe(Math.min(65536, stat.size));
          const fdRead = fs.openSync(filePath, 'r');
          try {
            fs.readSync(fdRead, testChunk, 0, testChunk.length, 0);
          } finally {
            fs.closeSync(fdRead);
          }
          zlib.inflateRawSync(testChunk.subarray(10));
        }
      } catch (gzErr) {
        return { valid: false, reason: `Corrupted gzip payload: ${gzErr.message}` };
      }
    } else if (format === 'yaml' || format === 'yml') {
      const text = fs.readFileSync(filePath, 'utf8');
      if (!text.includes(':')) {
        return { valid: false, reason: 'Invalid YAML file content' };
      }
    } else if (format === 'json') {
      try {
        JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch (err) {
        return { valid: false, reason: `Invalid JSON file: ${err.message}` };
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  if (expectedSha256) {
    const actualSha = computeFileSha256(filePath);
    if (actualSha.toLowerCase() !== String(expectedSha256).trim().toLowerCase()) {
      return {
        valid: false,
        reason: `SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha}`,
      };
    }
  }

  return { valid: true, size: stat.size };
}

function collectFilesRecursive(dirPath, relBase = '') {
  const results = [];
  if (!fs.existsSync(dirPath)) return results;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const abs = path.join(dirPath, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(abs, rel));
    } else if (entry.isFile()) {
      results.push({ abs, rel, size: fs.statSync(abs).size });
    }
  }
  return results;
}

/**
 * Validates an extracted multi-file model directory (HF snapshot, Transformers.js ONNX repo, SpeechBrain).
 */
function validateExtractedModelDir(dirPath, validationSpec = {}) {
  if (!dirPath || !fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
    return { valid: false, reason: `Extracted model directory missing: ${dirPath}` };
  }

  const allFiles = collectFilesRecursive(dirPath);
  if (allFiles.length === 0) {
    return { valid: false, reason: `Extracted model directory is empty: ${dirPath}` };
  }

  const requiredFiles = Array.isArray(validationSpec.requiredFiles) ? validationSpec.requiredFiles : [];
  for (const reqRel of requiredFiles) {
    const match = allFiles.find((f) => f.rel === reqRel || f.rel.endsWith(`/${reqRel}`));
    if (!match || match.size < 2) {
      return { valid: false, reason: `Missing required model file: ${reqRel}` };
    }
    if (reqRel.endsWith('.json')) {
      const check = validateDownloadedFile(match.abs, { format: 'json', minBytes: 2 });
      if (!check.valid) return check;
    }
  }

  const requiredWeightExts = Array.isArray(validationSpec.requiredWeightExts) ? validationSpec.requiredWeightExts : [];
  if (requiredWeightExts.length > 0) {
    const minWeightBytes =
      typeof validationSpec.minWeightBytes === 'number'
        ? validationSpec.minWeightBytes
        : (typeof validationSpec.minBytes === 'number' ? Math.min(1000, validationSpec.minBytes) : 1000);

    const weightFiles = allFiles.filter(
      (f) => requiredWeightExts.some((ext) => f.rel.toLowerCase().endsWith(ext.toLowerCase())) && f.size >= minWeightBytes
    );
    if (weightFiles.length === 0) {
      return {
        valid: false,
        reason: `No valid weight files found matching extensions: ${requiredWeightExts.join(', ')}`,
      };
    }

    for (const wf of weightFiles) {
      const lower = wf.rel.toLowerCase();
      let fmt = 'binary';
      if (lower.endsWith('.onnx')) fmt = 'onnx';
      else if (lower.endsWith('.safetensors')) fmt = 'safetensors';
      else if (lower.endsWith('.ckpt') || lower.endsWith('.pt') || lower.endsWith('.pth')) fmt = 'torch_zip_or_pickle';
      else if (lower.endsWith('.nemo')) fmt = 'nemo';
      else if (lower.endsWith('.bin')) fmt = 'binary';

      const wCheck = validateDownloadedFile(wf.abs, { format: fmt, minBytes: minWeightBytes });
      if (!wCheck.valid) {
        return { valid: false, reason: `Corrupted weight file ${wf.rel}: ${wCheck.reason}` };
      }
    }
  }

  return { valid: true, fileCount: allFiles.length };
}

module.exports = {
  MIRROR_REPOSITORY,
  MIRROR_RELEASE_TAG,
  DEFAULT_MIRROR_MANIFEST_URL,
  DEFAULT_MIRROR_ASSET_BASE,
  getMirrorManifestUrl,
  getMirrorAssetBaseUrl,
  resolveRegistryPath,
  loadModelsRegistry,
  computeModelSpecHash,
  computeFileSha256,
  findModelSpec,
  validateDownloadedFile,
  validateExtractedModelDir,
};
