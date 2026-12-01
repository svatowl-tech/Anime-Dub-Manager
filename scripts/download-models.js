import path from 'path';
import fs from 'fs';
import { createRequire } from 'module';
import axios from 'axios';

const require = createRequire(import.meta.url);
const ModelMirrorService = require('../electron/services/ModelMirrorService.cjs');
const { validateDownloadedFile, validateExtractedModelDir, loadModelsRegistry } = require('../electron/lib/modelValidator.cjs');

const MODELS_DIR = path.resolve('assets/models');

async function downloadFileValidated(url, destPath, validationOpts = {}) {
  const dirName = path.dirname(destPath);
  if (!fs.existsSync(dirName)) {
    fs.mkdirSync(dirName, { recursive: true });
  }

  if (fs.existsSync(destPath)) {
    const check = validateDownloadedFile(destPath, validationOpts);
    if (check.valid) {
      console.log(`  [Already Exists] ${path.relative(MODELS_DIR, destPath)}`);
      return;
    }
    fs.unlinkSync(destPath);
  }

  const tempPath = `${destPath}.download`;
  console.log(`  [Fallback] Downloading ${url} -> ${path.relative(MODELS_DIR, destPath)}`);

  try {
    const response = await axios({
      method: 'GET',
      url,
      responseType: 'stream',
      timeout: 60000,
    });

    const totalLength = response.headers['content-length'];
    let downloadedBytes = 0;

    const writer = fs.createWriteStream(tempPath);
    response.data.pipe(writer);

    await new Promise((resolve, reject) => {
      response.data.on('data', (chunk) => {
        downloadedBytes += chunk.length;
        if (totalLength) {
          const percent = ((downloadedBytes / totalLength) * 100).toFixed(1);
          const MB = (downloadedBytes / (1024 * 1024)).toFixed(1);
          const totalMB = (totalLength / (1024 * 1024)).toFixed(1);
          process.stdout.write(`\r    Progress: ${percent}% (${MB} / ${totalMB} MB)`);
        } else {
          const KB = (downloadedBytes / 1024).toFixed(1);
          process.stdout.write(`\r    Downloaded: ${KB} KB`);
        }
      });

      writer.on('finish', () => {
        process.stdout.write('\n');
        resolve();
      });

      writer.on('error', (err) => {
        process.stdout.write('\n    Write Error!\n');
        reject(err);
      });
    });

    const postCheck = validateDownloadedFile(tempPath, validationOpts);
    if (!postCheck.valid) {
      throw new Error(`Validation failed for ${url}: ${postCheck.reason}`);
    }

    fs.renameSync(tempPath, destPath);
    console.log(`    Completed and verified (${postCheck.size} bytes).`);
  } catch (error) {
    if (fs.existsSync(tempPath)) {
      try { fs.unlinkSync(tempPath); } catch {}
    }
    console.error(`\n  Failed to download ${url}: ${error.message}`);
    throw error;
  }
}

async function ensureRepoWithFallback(modelName, files) {
  console.log(`\n----------------------------------------\nModel: ${modelName}`);
  const mirrorRes = await ModelMirrorService.ensureRepoModel({
    repoId: modelName,
    targetDir: MODELS_DIR,
    onLog: (msg) => console.log(`  ${msg}`),
  });

  if (mirrorRes && mirrorRes.success) {
    return;
  }

  console.warn(`  [Mirror Fallback] Falling back to upstream HuggingFace for ${modelName}: ${mirrorRes?.error || mirrorRes?.reason || 'unavailable'}`);
  for (const file of files) {
    const url = `https://huggingface.co/${modelName}/resolve/main/${file}`;
    const destPath = path.join(MODELS_DIR, modelName, file);
    const ext = path.extname(file).toLowerCase();
    const fmt = ext === '.json' ? 'json' : ext === '.onnx' ? 'onnx' : 'binary';
    const minBytes = ext === '.json' ? 2 : ext === '.onnx' ? 10000 : 1024;
    try {
      await downloadFileValidated(url, destPath, { format: fmt, minBytes });
    } catch (e) {
      console.warn(`  Warning: Skipped optional/failed file ${file}: ${e.message}`);
    }
  }

  const reg = loadModelsRegistry();
  const spec = reg.models.find((m) => m.target?.repo === modelName);
  if (spec) {
    const dirCheck = validateExtractedModelDir(path.join(MODELS_DIR, modelName), spec.validation || {});
    if (!dirCheck.valid) {
      throw new Error(`Model ${modelName} incomplete after fallback: ${dirCheck.reason}`);
    }
  }
}

async function downloadModels() {
  console.log(`Initializing automated download (GitHub Mirror primary + upstream fallback) to ${MODELS_DIR}...`);
  fs.mkdirSync(MODELS_DIR, { recursive: true });

  const repoModels = [
    {
      name: 'onnx-community/pyannote-segmentation-3.0',
      files: [
        'config.json',
        'preprocessor_config.json',
        'onnx/model_quantized.onnx',
        'onnx/model.onnx',
      ],
    },
    {
      name: 'Xenova/m2m100_418M',
      files: [
        'config.json',
        'generation_config.json',
        'tokenizer_config.json',
        'sentencepiece.bpe.model',
        'tokenizer.json',
        'onnx/encoder_model_quantized.onnx',
        'onnx/decoder_model_merged_quantized.onnx',
      ],
    },
  ];

  try {
    for (const model of repoModels) {
      await ensureRepoWithFallback(model.name, model.files);
    }

    console.log('\n----------------------------------------\nModel: Silero VAD v5 ONNX');
    const sileroDest = path.join(MODELS_DIR, 'silero_vad.onnx');
    await ModelMirrorService.downloadSingleFileModel({
      modelId: 'silero_vad',
      destPath: sileroDest,
      onLog: (msg) => console.log(`  ${msg}`),
    });

    console.log('\n----------------------------------------\nModel: Whisper (Native GGML)');
    const whisperModelsDir = path.join(MODELS_DIR, 'whisper');
    fs.mkdirSync(whisperModelsDir, { recursive: true });
    const whisperDest = path.join(whisperModelsDir, 'ggml-tiny.bin');
    await ModelMirrorService.downloadSingleFileModel({
      modelId: 'whisper_ggml_tiny',
      destPath: whisperDest,
      onLog: (msg) => console.log(`  ${msg}`),
    });

    console.log('\nAll core AI models downloaded successfully and verified for offline use.');
    process.exit(0);
  } catch (err) {
    console.error('\nBuild compilation failed on model pre-loading steps:', err);
    process.exit(1);
  }
}

downloadModels();
