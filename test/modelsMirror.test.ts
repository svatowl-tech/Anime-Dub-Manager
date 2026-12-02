import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import Module, { createRequire } from 'node:module';

function runPythonAsync(code: string, env: Record<string, string | undefined>): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('python3', ['-c', code], { env: env as NodeJS.ProcessEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('close', (codeNum) => {
      resolve({ status: codeNum ?? -1, stdout, stderr });
    });
  });
}

const require = createRequire(import.meta.url);
const validator = require('../electron/lib/modelValidator.cjs');
const { extractTarGz } = require('../electron/lib/tarExtractor.cjs');
const ModelMirrorService = require('../electron/services/ModelMirrorService.cjs');
import { planMirrorUpdates } from '../scripts/mirror-ai-models.mjs';

function makeValidSafetensorsBuffer(payloadBytes = 64): Buffer {
  const headerObj = {
    'weight.0': {
      dtype: 'F32',
      shape: [Math.floor(payloadBytes / 4)],
      data_offsets: [0, payloadBytes],
    },
  };
  const headerBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length), 0);
  const bodyBuf = Buffer.alloc(payloadBytes, 0x11);
  return Buffer.concat([lenBuf, headerBuf, bodyBuf]);
}

function makeValidGgmlBuffer(totalBytes = 2048): Buffer {
  const buf = Buffer.alloc(totalBytes, 0x22);
  buf.write('ggml', 0, 'ascii');
  return buf;
}

function makeValidOnnxBuffer(totalBytes = 16384): Buffer {
  const buf = Buffer.alloc(totalBytes, 0x33);
  buf[0] = 0x08; // field 1, varint
  buf[1] = 0x07;
  return buf;
}

function makeUstarTarGz(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const hdr = Buffer.alloc(512, 0);
    const nameBytes = Buffer.from(entry.name, 'utf8');
    nameBytes.copy(hdr, 0, 0, Math.min(100, nameBytes.length));
    Buffer.from('0000644\0', 'ascii').copy(hdr, 100);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 108);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 116);
    const sizeOctal = entry.content.length.toString(8).padStart(11, '0') + '\0';
    Buffer.from(sizeOctal, 'ascii').copy(hdr, 124);
    Buffer.from('00000000000\0', 'ascii').copy(hdr, 136);
    Buffer.from('        ', 'ascii').copy(hdr, 148);
    hdr[156] = '0'.charCodeAt(0);
    Buffer.from('ustar\0', 'ascii').copy(hdr, 257);
    Buffer.from('00', 'ascii').copy(hdr, 263);

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    const chk = sum.toString(8).padStart(6, '0') + '\0 ';
    Buffer.from(chk, 'ascii').copy(hdr, 148);

    blocks.push(hdr);
    if (entry.content.length > 0) {
      blocks.push(entry.content);
      const rem = entry.content.length % 512;
      if (rem !== 0) {
        blocks.push(Buffer.alloc(512 - rem, 0));
      }
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('GitHub AI Models Mirror & Validation System', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix = 'adm-mirror-test-') {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    delete process.env.ADM_AI_MODELS_MANIFEST_URL;
    delete process.env.ADM_AI_MODELS_ASSET_BASE_URL;
    delete process.env.ADM_AI_MODELS_DISABLE_MIRROR;
    delete process.env.ADM_AI_MODELS_REGISTRY_PATH;
    delete process.env.ADM_DATA_DIR;
    ModelMirrorService.resetCache();
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
    }
  });

  describe('Registry Completeness & Uniqueness', () => {
    it('contains unique IDs/assetNames and covers all UVR, Whisper, VAD, Diarization, Translation, and QA models', () => {
      const reg = validator.loadModelsRegistry();
      expect(reg.schemaVersion).toBe(1);
      expect(reg.releaseTag).toBe('ai-models-mirror');
      expect(Array.isArray(reg.models)).toBe(true);
      expect(reg.models.length).toBeGreaterThanOrEqual(40);

      const ids = new Set<string>();
      const assets = new Set<string>();
      for (const m of reg.models) {
        expect(ids.has(m.id)).toBe(false);
        ids.add(m.id);
        expect(assets.has(m.assetName)).toBe(false);
        assets.add(m.assetName);
      }

      // Check all MixingPipelineService downloadable UVR models dynamically
      const origLoad = (Module as any)._load;
      (Module as any)._load = function (request: string, parent: any, isMain: boolean) {
        if (request === 'electron') {
          return { app: { getPath: () => os.tmpdir(), getAppPath: () => process.cwd() } };
        }
        if (request === 'electron-log') {
          return { info: () => {}, warn: () => {}, error: () => {} };
        }
        return origLoad.call(this, request, parent, isMain);
      };
      let mixingSvc: any;
      try {
        mixingSvc = require('../electron/services/MixingPipelineService.cjs');
      } finally {
        (Module as any)._load = origLoad;
      }
      const downloadableModules = (mixingSvc.moduleDatabase || []).filter(
        (m: any) => Array.isArray(m.urls) && m.urls.length > 0
      );
      expect(downloadableModules.length).toBeGreaterThanOrEqual(21);
      for (const mod of downloadableModules) {
        expect(validator.findModelSpec(mod.id, reg)?.id).toBeTruthy();
      }

      // Check QA Acting models
      const qaCode = fs.readFileSync(path.resolve('electron/sidecars/qa_acting_analyzer.py'), 'utf8');
      const qaRepos = [...qaCode.matchAll(/"repo":\s*"([^"]+)"/g)].map((m) => m[1]);
      expect(qaRepos.length).toBeGreaterThanOrEqual(8);
      for (const repo of qaRepos) {
        expect(validator.findModelSpec(repo, reg)?.id).toBeTruthy();
      }

      // Check Whisper GGML models, Silero VAD, Diarization, Translation, Transformers Whisper ONNX
      for (const expectedId of [
        'silero_vad',
        'whisper_ggml_tiny',
        'whisper_ggml_base',
        'whisper_ggml_small',
        'whisper_ggml_medium',
        'whisper_ggml_large_v3_turbo',
        'pyannote_segmentation_3_0',
        'm2m100_418M',
        'nllb_200_distilled_600M',
        'm2m100_1_2b',
        'whisper_onnx_tiny',
        'whisper_onnx_base',
        'whisper_onnx_small',
        'whisper_onnx_medium',
        'qa_whisper_tiny',
        'qa_whisper_base',
      ]) {
        expect(validator.findModelSpec(expectedId, reg)?.id).toBe(expectedId);
      }
    });

    it('keeps duplicate Python sidecar copies byte-identical', () => {
      const qaA = fs.readFileSync(path.resolve('electron/sidecars/qa_acting_analyzer.py'));
      const qaB = fs.readFileSync(path.resolve('electron/services/qa_acting_analyzer.py'));
      expect(qaA.equals(qaB)).toBe(true);

      const auA = fs.readFileSync(path.resolve('electron/sidecars/audio_ai_processor.py'));
      const auB = fs.readFileSync(path.resolve('electron/services/audio_ai_processor.py'));
      expect(auA.equals(auB)).toBe(true);
    });
  });

  describe('Incremental Mirror Planner (CI Diff Engine)', () => {
    it('skips unchanged models, rebuilds only added/changed models, and schedules deleted assets for cleanup', () => {
      const m1 = {
        id: 'model_a',
        category: 'uvr',
        assetName: 'a.onnx',
        packaging: 'file',
        target: { filename: 'a.onnx' },
        upstream: { type: 'direct_urls', urls: ['https://example.com/a.onnx'] },
        validation: { format: 'onnx', minBytes: 100 },
      };
      const m2 = {
        id: 'model_b',
        category: 'uvr',
        assetName: 'b.pth',
        packaging: 'file',
        target: { filename: 'b.pth' },
        upstream: { type: 'direct_urls', urls: ['https://example.com/b.pth'] },
        validation: { format: 'pth', minBytes: 100 },
      };

      const existingManifest = {
        models: {
          model_a: {
            id: 'model_a',
            assetName: 'a.onnx',
            specHash: validator.computeModelSpecHash(m1),
          },
          model_b: {
            id: 'model_b',
            assetName: 'b.pth',
            specHash: validator.computeModelSpecHash(m2),
          },
          deleted_model: {
            id: 'deleted_model',
            assetName: 'obsolete.bin',
            specHash: 'deadbeef',
          },
        },
      };
      const releaseAssets = [
        { name: 'a.onnx', size: 50000 },
        { name: 'b.pth', size: 50000 },
        { name: 'obsolete.bin', size: 50000 },
      ];

      // Case 1: Nothing changed except deleted_model was removed from registry
      const plan1 = planMirrorUpdates({
        registryModels: [m1, m2],
        existingManifest,
        releaseAssets,
      });
      expect(plan1.unchanged.map((u) => u.model.id)).toEqual(['model_a', 'model_b']);
      expect(plan1.toBuild).toHaveLength(0);
      expect(plan1.removed.map((r) => r.id)).toEqual(['deleted_model']);
      expect(plan1.assetsToDelete).toContain('obsolete.bin');

      // Case 2: Only model_b URL modified + model_c added
      const m2Modified = {
        ...m2,
        upstream: { type: 'direct_urls', urls: ['https://example.com/b_v2.pth'] },
      };
      const m3 = {
        id: 'model_c',
        category: 'vad',
        assetName: 'c.onnx',
        packaging: 'file',
        target: { filename: 'c.onnx' },
        upstream: { type: 'direct_urls', urls: ['https://example.com/c.onnx'] },
        validation: { format: 'onnx', minBytes: 100 },
      };
      const plan2 = planMirrorUpdates({
        registryModels: [m1, m2Modified, m3],
        existingManifest,
        releaseAssets,
      });
      expect(plan2.unchanged.map((u) => u.model.id)).toEqual(['model_a']);
      expect(plan2.toBuild.map((b) => ({ id: b.model.id, reason: b.reason }))).toEqual([
        { id: 'model_b', reason: 'spec_changed' },
        { id: 'model_c', reason: 'new_model' },
      ]);

      // Case 3: Missing asset in release triggers rebuild even when specHash matches
      const plan3 = planMirrorUpdates({
        registryModels: [m1],
        existingManifest,
        releaseAssets: [], // missing on release
      });
      expect(plan3.toBuild.map((b) => ({ id: b.model.id, reason: b.reason }))).toEqual([
        { id: 'model_a', reason: 'missing_release_asset' },
      ]);
    });
  });

  describe('Binary & Structural Validator + Safe Tar Extractor', () => {
    it('rejects HTML error pages, Git-LFS pointers, truncated safetensors, wrong magics, and SHA-256 mismatches', async () => {
      const dir = await makeTempDir();

      const htmlPath = path.join(dir, 'bad.onnx');
      fs.writeFileSync(htmlPath, '<!DOCTYPE html><html><body>502 Bad Gateway</body></html>'.repeat(50));
      expect(validator.validateDownloadedFile(htmlPath, { format: 'onnx', minBytes: 100 }).valid).toBe(false);

      const lfsPath = path.join(dir, 'lfs.safetensors');
      fs.writeFileSync(
        lfsPath,
        'version https://git-lfs.github.com/spec/v1\noid sha256:abcdef\nsize 123456\n'.padEnd(2048, ' ')
      );
      expect(validator.validateDownloadedFile(lfsPath, { format: 'safetensors', minBytes: 100 }).valid).toBe(false);

      const goodSf = makeValidSafetensorsBuffer(256);
      const truncSfPath = path.join(dir, 'trunc.safetensors');
      fs.writeFileSync(truncSfPath, goodSf.subarray(0, goodSf.length - 32));
      expect(validator.validateDownloadedFile(truncSfPath, { format: 'safetensors', minBytes: 16 }).valid).toBe(false);

      const okSfPath = path.join(dir, 'good.safetensors');
      fs.writeFileSync(okSfPath, goodSf);
      expect(validator.validateDownloadedFile(okSfPath, { format: 'safetensors', minBytes: 16, expectedSha256: sha256Hex(goodSf) }).valid).toBe(true);
      expect(validator.validateDownloadedFile(okSfPath, { format: 'safetensors', minBytes: 16, expectedSha256: '0'.repeat(64) }).valid).toBe(false);

      const badGgmlPath = path.join(dir, 'bad.bin');
      fs.writeFileSync(badGgmlPath, Buffer.alloc(4096, 0xff));
      expect(validator.validateDownloadedFile(badGgmlPath, { format: 'ggml', minBytes: 1024 }).valid).toBe(false);

      const goodGgmlPath = path.join(dir, 'good.bin');
      fs.writeFileSync(goodGgmlPath, makeValidGgmlBuffer(4096));
      expect(validator.validateDownloadedFile(goodGgmlPath, { format: 'ggml', minBytes: 1024 }).valid).toBe(true);
    });

    it('extracts .tar.gz archives cleanly and rejects path traversal attempts', async () => {
      const dir = await makeTempDir();
      const tgzBuf = makeUstarTarGz([
        { name: 'config.json', content: Buffer.from('{"model_type":"wav2vec2"}', 'utf8') },
        { name: 'onnx/model.onnx', content: makeValidOnnxBuffer(16384) },
      ]);
      const tgzPath = path.join(dir, 'ok.tar.gz');
      fs.writeFileSync(tgzPath, tgzBuf);

      const outDir = path.join(dir, 'out');
      await extractTarGz(tgzPath, outDir);
      const check = validator.validateExtractedModelDir(outDir, {
        requiredFiles: ['config.json'],
        requiredWeightExts: ['.onnx'],
      });
      expect(check.valid).toBe(true);

      const badTgzPath = path.join(dir, 'evil.tar.gz');
      fs.writeFileSync(
        badTgzPath,
        makeUstarTarGz([{ name: '../escape.txt', content: Buffer.from('nope') }])
      );
      await expect(extractTarGz(badTgzPath, path.join(dir, 'out2'))).rejects.toThrow(/Unsafe tar entry/i);
    });
  });

  describe('ModelMirrorService End-to-End (Mock GitHub Mirror + Fallback HTTP Server)', () => {
    it('downloads from GitHub Mirror first, verifies SHA-256, and never contacts upstream when Mirror succeeds', async () => {
      const dir = await makeTempDir();
      const ggmlBuf = makeValidGgmlBuffer(32768);
      const ggmlSha = sha256Hex(ggmlBuf);
      let mirrorHits = 0;
      let upstreamHits = 0;

      const mirrorServer = http.createServer((req, res) => {
        if (req.url === '/ai_models_manifest.json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              schemaVersion: 1,
              models: {
                test_ggml: {
                  id: 'test_ggml',
                  assetName: 'ggml-tiny.bin',
                  sha256: ggmlSha,
                  size: ggmlBuf.length,
                  url: `http://127.0.0.1:${(mirrorServer.address() as any).port}/ggml-tiny.bin`,
                },
              },
            })
          );
          return;
        }
        if (req.url === '/ggml-tiny.bin') {
          mirrorHits++;
          res.writeHead(200, { 'Content-Length': ggmlBuf.length });
          res.end(ggmlBuf);
          return;
        }
        res.writeHead(404).end();
      });

      const upstreamServer = http.createServer((_req, res) => {
        upstreamHits++;
        res.writeHead(200, { 'Content-Length': ggmlBuf.length });
        res.end(ggmlBuf);
      });

      await new Promise<void>((r) => mirrorServer.listen(0, '127.0.0.1', r));
      await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));

      try {
        const mPort = (mirrorServer.address() as any).port;
        const uPort = (upstreamServer.address() as any).port;
        process.env.ADM_AI_MODELS_MANIFEST_URL = `http://127.0.0.1:${mPort}/ai_models_manifest.json`;
        process.env.ADM_AI_MODELS_ASSET_BASE_URL = `http://127.0.0.1:${mPort}`;
        process.env.ADM_DATA_DIR = dir;

        const destPath = path.join(dir, 'whisper', 'ggml-tiny.bin');
        const result = await ModelMirrorService.downloadSingleFileModel({
          modelId: 'test_ggml',
          destPath,
          fallbackUrls: [`http://127.0.0.1:${uPort}/ggml-tiny.bin`],
          format: 'ggml',
          minBytes: 1024,
        });

        expect(result.success).toBe(true);
        expect(result.source).toBe('github-mirror');
        expect(mirrorHits).toBe(1);
        expect(upstreamHits).toBe(0);
        expect(validator.computeFileSha256(destPath)).toBe(ggmlSha);
      } finally {
        mirrorServer.close();
        upstreamServer.close();
      }
    });

    it('falls back to upstream with strict validation when GitHub Mirror returns 500 or HTML', async () => {
      const dir = await makeTempDir();
      const ggmlBuf = makeValidGgmlBuffer(24576);
      let upstreamHits = 0;

      const mirrorServer = http.createServer((_req, res) => {
        res.writeHead(500, { 'Content-Type': 'text/html' });
        res.end('<html>Mirror outage</html>');
      });

      const upstreamServer = http.createServer((req, res) => {
        upstreamHits++;
        if (req.url === '/bad') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<!DOCTYPE html><html>error</html>'.repeat(100));
          return;
        }
        res.writeHead(200, { 'Content-Length': ggmlBuf.length });
        res.end(ggmlBuf);
      });

      await new Promise<void>((r) => mirrorServer.listen(0, '127.0.0.1', r));
      await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));

      try {
        const mPort = (mirrorServer.address() as any).port;
        const uPort = (upstreamServer.address() as any).port;
        process.env.ADM_AI_MODELS_MANIFEST_URL = `http://127.0.0.1:${mPort}/ai_models_manifest.json`;
        process.env.ADM_AI_MODELS_ASSET_BASE_URL = `http://127.0.0.1:${mPort}`;
        process.env.ADM_DATA_DIR = dir;

        // First: fallback to valid upstream after bad upstream URL
        const destPath = path.join(dir, 'whisper', 'ggml-fallback.bin');
        const res = await ModelMirrorService.downloadSingleFileModel({
          modelId: 'test_fallback',
          destPath,
          fallbackUrls: [
            `http://127.0.0.1:${uPort}/bad`,
            `http://127.0.0.1:${uPort}/good`,
          ],
          format: 'ggml',
          minBytes: 1024,
        });
        expect(res.success).toBe(true);
        expect(res.source).toBe('upstream-fallback');
        expect(upstreamHits).toBe(2);

        // Second: if BOTH mirror & upstream only return HTML, must reject and leave NO corrupt file on disk
        const badDest = path.join(dir, 'whisper', 'should-not-exist.bin');
        await expect(
          ModelMirrorService.downloadSingleFileModel({
            modelId: 'test_corrupt',
            destPath: badDest,
            fallbackUrls: [`http://127.0.0.1:${uPort}/bad`],
            format: 'ggml',
            minBytes: 100,
          })
        ).rejects.toThrow();
        expect(fs.existsSync(badDest)).toBe(false);
      } finally {
        mirrorServer.close();
        upstreamServer.close();
      }
    });

    it('reassembles multipart .tar.gz repo archives from GitHub Mirror and verifies part + archive hashes', async () => {
      const dir = await makeTempDir();
      const repoTgz = makeUstarTarGz([
        { name: 'config.json', content: Buffer.from('{"model_type":"pyannote"}', 'utf8') },
        { name: 'preprocessor_config.json', content: Buffer.from('{"feature_size":1}', 'utf8') },
        { name: 'onnx/model_quantized.onnx', content: makeValidOnnxBuffer(32768) },
      ]);
      const mid = Math.floor(repoTgz.length / 2);
      const part1 = repoTgz.subarray(0, mid);
      const part2 = repoTgz.subarray(mid);

      const mirrorServer = http.createServer((req, res) => {
        const port = (mirrorServer.address() as any).port;
        if (req.url === '/ai_models_manifest.json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              schemaVersion: 1,
              models: {
                pyannote_segmentation_3_0: {
                  id: 'pyannote_segmentation_3_0',
                  assetName: 'transformers--onnx-community--pyannote-segmentation-3.0.tar.gz',
                  sha256: sha256Hex(repoTgz),
                  size: repoTgz.length,
                  multipart: true,
                  parts: [
                    {
                      name: 'transformers--onnx-community--pyannote-segmentation-3.0.tar.gz.part1',
                      sha256: sha256Hex(part1),
                      size: part1.length,
                      url: `http://127.0.0.1:${port}/part1`,
                    },
                    {
                      name: 'transformers--onnx-community--pyannote-segmentation-3.0.tar.gz.part2',
                      sha256: sha256Hex(part2),
                      size: part2.length,
                      url: `http://127.0.0.1:${port}/part2`,
                    },
                  ],
                },
              },
            })
          );
          return;
        }
        if (req.url === '/part1') {
          res.writeHead(200, { 'Content-Length': part1.length }).end(part1);
          return;
        }
        if (req.url === '/part2') {
          res.writeHead(200, { 'Content-Length': part2.length }).end(part2);
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((r) => mirrorServer.listen(0, '127.0.0.1', r));
      try {
        const mPort = (mirrorServer.address() as any).port;
        process.env.ADM_AI_MODELS_MANIFEST_URL = `http://127.0.0.1:${mPort}/ai_models_manifest.json`;
        process.env.ADM_AI_MODELS_ASSET_BASE_URL = `http://127.0.0.1:${mPort}`;
        process.env.ADM_DATA_DIR = dir;

        const targetModelsDir = path.join(dir, 'onnx_models');
        const ensureRes = await ModelMirrorService.ensureRepoModel({
          repoId: 'onnx-community/pyannote-segmentation-3.0',
          targetDir: targetModelsDir,
          validationSpec: {
            requiredFiles: ['config.json', 'preprocessor_config.json'],
            requiredWeightExts: ['.onnx'],
            minBytes: 100,
          },
        });

        expect(ensureRes.success).toBe(true);
        expect(ensureRes.source).toBe('github-mirror');
        expect(fs.existsSync(path.join(targetModelsDir, 'onnx-community', 'pyannote-segmentation-3.0', 'onnx', 'model_quantized.onnx'))).toBe(true);
      } finally {
        mirrorServer.close();
      }
    });
  });

  describe('Python Sidecars GitHub Mirror + Validation Integration', () => {
    it('qa_acting_analyzer.py downloads QA snapshot tar.gz from GitHub Mirror, extracts into HF cache, and rejects poisoned HTML weights', async () => {
      const dir = await makeTempDir('adm-py-qa-');
      const whisperTgz = makeUstarTarGz([
        { name: 'config.json', content: Buffer.from('{"model_type":"whisper"}', 'utf8') },
        { name: 'model.safetensors', content: makeValidSafetensorsBuffer(16384) },
      ]);
      const customRegistry = {
        schemaVersion: 1,
        models: [
          {
            id: 'whisper_small',
            category: 'qa_acting',
            target: { repo: 'openai/whisper-small', kind: 'hf_snapshot' },
            assetName: 'qa--openai--whisper-small.tar.gz',
            validation: {
              format: 'tar_gz',
              minBytes: 100,
              requiredFiles: ['config.json'],
              requiredWeightExts: ['.safetensors'],
            },
          },
        ],
      };
      const regPath = path.join(dir, 'models-registry.json');
      fs.writeFileSync(regPath, JSON.stringify(customRegistry));

      const mirrorServer = http.createServer((req, res) => {
        const port = (mirrorServer.address() as any).port;
        if (req.url === '/ai_models_manifest.json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              models: {
                whisper_small: {
                  id: 'whisper_small',
                  assetName: 'qa--openai--whisper-small.tar.gz',
                  sha256: sha256Hex(whisperTgz),
                  size: whisperTgz.length,
                  url: `http://127.0.0.1:${port}/qa--openai--whisper-small.tar.gz`,
                },
              },
            })
          );
          return;
        }
        if (req.url === '/qa--openai--whisper-small.tar.gz') {
          res.writeHead(200, { 'Content-Length': whisperTgz.length }).end(whisperTgz);
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((r) => mirrorServer.listen(0, '127.0.0.1', r));
      try {
        const port = (mirrorServer.address() as any).port;
        const pyCode = `
import os, sys
from pathlib import Path
sys.path.insert(0, 'electron/sidecars')
import qa_acting_analyzer

spec = next(s for s in qa_acting_analyzer.MODEL_SPECS if s['id'] == 'whisper_small')
ok = qa_acting_analyzer._download_from_github_mirror_qa(spec, 0, 1, 1.0, 97.0)
assert ok is True, 'Mirror download should succeed'
assert qa_acting_analyzer._hf_repo_cached('openai/whisper-small') is True
snap_dir = qa_acting_analyzer._resolve_local_snapshot_dir('openai/whisper-small')
assert snap_dir and (Path(snap_dir) / 'model.safetensors').is_file()

# Verify corrupted HTML file in HF cache is rejected
(Path(snap_dir) / 'model.safetensors').write_text('<!DOCTYPE html><html>error</html>')
assert qa_acting_analyzer._hf_repo_cached('openai/whisper-small') is False
print('QA_MIRROR_OK')
`;
        const res = await runPythonAsync(pyCode, {
          ...process.env,
          HF_HOME: path.join(dir, 'hf'),
          ADM_AI_MODELS_MANIFEST_URL: `http://127.0.0.1:${port}/ai_models_manifest.json`,
          ADM_AI_MODELS_ASSET_BASE_URL: `http://127.0.0.1:${port}`,
          ADM_AI_MODELS_REGISTRY_PATH: regPath,
        });
        if (res.status !== 0) {
          throw new Error(`Python exited ${res.status}: ${res.stderr}\n${res.stdout}`);
        }
        expect(res.stdout).toContain('QA_MIRROR_OK');
      } finally {
        mirrorServer.close();
      }
    });

    it('audio_ai_processor.py downloads UVR model from GitHub Mirror with SHA-256 verification and rejects corrupt upstream payloads', async () => {
      const dir = await makeTempDir('adm-py-audio-');
      const sfBuf = makeValidSafetensorsBuffer(16384);
      const customRegistry = {
        schemaVersion: 1,
        models: [
          {
            id: 'inworld_voice_isolator',
            category: 'uvr',
            target: { uvrModelId: 'inworld_voice_isolator', filename: 'denoiser.safetensors' },
            assetName: 'denoiser.safetensors',
            validation: { format: 'safetensors', minBytes: 128 },
          },
        ],
      };
      const regPath = path.join(dir, 'models-registry.json');
      fs.writeFileSync(regPath, JSON.stringify(customRegistry));

      const mirrorServer = http.createServer((req, res) => {
        const port = (mirrorServer.address() as any).port;
        if (req.url === '/ai_models_manifest.json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              models: {
                inworld_voice_isolator: {
                  id: 'inworld_voice_isolator',
                  assetName: 'denoiser.safetensors',
                  sha256: sha256Hex(sfBuf),
                  size: sfBuf.length,
                  url: `http://127.0.0.1:${port}/denoiser.safetensors`,
                },
              },
            })
          );
          return;
        }
        if (req.url === '/denoiser.safetensors') {
          res.writeHead(200, { 'Content-Length': sfBuf.length }).end(sfBuf);
          return;
        }
        if (req.url === '/corrupt.safetensors') {
          res.writeHead(200).end('<!DOCTYPE html><html>not found</html>'.repeat(20));
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((r) => mirrorServer.listen(0, '127.0.0.1', r));
      try {
        const port = (mirrorServer.address() as any).port;
        const targetPath = path.join(dir, 'uvr', 'denoiser.safetensors');
        const pyCode = `
import types, sys
sys.path.insert(0, 'electron/sidecars')
import audio_ai_processor

args = types.SimpleNamespace(model_id='inworld_voice_isolator', model_path=${JSON.stringify(targetPath)})
audio_ai_processor.download_model_cli(args)

# Also verify _validate_binary_model_file rejects truncated / HTML files
bad_html = ${JSON.stringify(path.join(dir, 'uvr', 'bad.safetensors'))}
open(bad_html, 'wb').write(b'<html>oops</html>' * 20)
ok, _ = audio_ai_processor._validate_binary_model_file(bad_html, fmt='safetensors', min_bytes=64)
assert ok is False
print('AUDIO_MIRROR_OK')
`;
        const res = await runPythonAsync(pyCode, {
          ...process.env,
          ADM_AI_MODELS_MANIFEST_URL: `http://127.0.0.1:${port}/ai_models_manifest.json`,
          ADM_AI_MODELS_ASSET_BASE_URL: `http://127.0.0.1:${port}`,
          ADM_AI_MODELS_REGISTRY_PATH: regPath,
        });
        if (res.status !== 0) {
          throw new Error(`Python exited ${res.status}: ${res.stderr}\n${res.stdout}`);
        }
        expect(res.stdout).toContain('AUDIO_MIRROR_OK');
        expect(fs.existsSync(targetPath)).toBe(true);
        expect(validator.computeFileSha256(targetPath)).toBe(sha256Hex(sfBuf));
      } finally {
        mirrorServer.close();
      }
    });
  });

  describe('Subtitle & Review Models (OCR, Faster-Whisper, Alignment, Diarization, Demucs)', () => {
    it('validates gzip OCR files and rejects invalid/HTML archives', async () => {
      const dir = await makeTempDir();
      const validGzPayload = zlib.gzipSync(Buffer.from('Tesseract trained data sample'));
      const goodPath = path.join(dir, 'rus.traineddata.gz');
      fs.writeFileSync(goodPath, validGzPayload);

      expect(validator.validateDownloadedFile(goodPath, { format: 'gzip', minBytes: 10 }).valid).toBe(true);

      const badPath = path.join(dir, 'bad.traineddata.gz');
      fs.writeFileSync(badPath, '<!DOCTYPE html><html>404 Not Found</html>');
      expect(validator.validateDownloadedFile(badPath, { format: 'gzip', minBytes: 10 }).valid).toBe(false);

      const corruptPath = path.join(dir, 'corrupt.traineddata.gz');
      fs.writeFileSync(corruptPath, Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08]), Buffer.alloc(100, 0xff)]));
      expect(validator.validateDownloadedFile(corruptPath, { format: 'gzip', minBytes: 10 }).valid).toBe(false);
    });

    it('validates CTranslate2 binary weights and NeMo directories', async () => {
      const dir = await makeTempDir();
      const ctranslateDir = path.join(dir, 'ctranslate_model');
      fs.mkdirSync(ctranslateDir, { recursive: true });
      fs.writeFileSync(path.join(ctranslateDir, 'config.json'), '{"vocab_size": 50000}');
      fs.writeFileSync(path.join(ctranslateDir, 'model.bin'), Buffer.alloc(2048, 0x05));

      const ctCheck = validator.validateExtractedModelDir(ctranslateDir, {
        requiredFiles: ['config.json'],
        requiredWeightExts: ['.bin'],
      });
      expect(ctCheck.valid).toBe(true);

      const nemoDir = path.join(dir, 'nemo_model');
      fs.mkdirSync(nemoDir, { recursive: true });
      fs.writeFileSync(path.join(nemoDir, 'model_config.yaml'), 'sample_rate: 16000');
      const ckptBuf = Buffer.alloc(2048, 0);
      ckptBuf[0] = 0x50; // P
      ckptBuf[1] = 0x4b; // K
      ckptBuf[2] = 0x03;
      ckptBuf[3] = 0x04;
      fs.writeFileSync(path.join(nemoDir, 'model_weights.ckpt'), ckptBuf);

      const nemoCheck = validator.validateExtractedModelDir(nemoDir, {
        requiredFiles: ['model_config.yaml'],
        requiredWeightExts: ['.ckpt', '.nemo'],
      });
      expect(nemoCheck.valid).toBe(true);

      // Verify uncompressed POSIX ustar .nemo archive (like nvidia/diar_streaming_sortformer_4spk-v2.nemo)
      const ustarNemoDir = path.join(dir, 'nemo_ustar');
      fs.mkdirSync(ustarNemoDir, { recursive: true });
      const ustarTarGz = makeUstarTarGz([
        { name: 'model_config.yaml', content: Buffer.from('sample_rate: 16000\n') },
        { name: 'model_weights.ckpt', content: ckptBuf },
      ]);
      const ustarTar = zlib.gunzipSync(ustarTarGz);
      fs.writeFileSync(path.join(ustarNemoDir, 'diar_streaming_sortformer_4spk-v2.nemo'), ustarTar);
      const ustarCheck = validator.validateExtractedModelDir(ustarNemoDir, {
        requiredFiles: [],
        requiredWeightExts: ['.nemo'],
      });
      expect(ustarCheck.valid).toBe(true);
    });

    it('ensures all subtitle, OCR, alignment, diarization and review models exist in models-registry.json without skips', () => {
      const reg = validator.loadModelsRegistry();
      const ids = reg.models.map((m: any) => m.id);

      // No model should bypass mirroring with allowSkipIfUpstreamGated
      for (const m of reg.models) {
        expect(m.allowSkipIfUpstreamGated).toBeFalsy();
      }

      // OCR
      expect(ids).toContain('tessdata_rus');
      expect(ids).toContain('tessdata_eng');
      expect(ids).toContain('tessdata_jpn');
      expect(ids).toContain('tessdata_osd');

      // Faster-Whisper
      expect(ids).toContain('faster_whisper_tiny');
      expect(ids).toContain('faster_whisper_base');
      expect(ids).toContain('faster_whisper_small');
      expect(ids).toContain('faster_whisper_medium');
      expect(ids).toContain('faster_whisper_large_v3');
      expect(ids).toContain('faster_whisper_large_v3_turbo');

      // Subtitle ONNX
      expect(ids).toContain('whisper_onnx_large_v3_turbo');

      // Alignment
      expect(ids).toContain('wav2vec2_ja_align');
      expect(ids).toContain('wav2vec2_en_align');
      expect(ids).toContain('wav2vec2_ru_gop');

      // Diarization & VAD
      expect(ids).toContain('sortformer_4spk_v2');
      expect(ids).toContain('whisperx_vad_segmentation');
      expect(ids).toContain('pyannote_speaker_diarization_3_1');
      expect(ids).toContain('pyannote_segmentation_3_0_pt');
      expect(ids).toContain('pyannote_wespeaker_resnet34');

      // Demucs stem checkpoints
      expect(ids).toContain('demucs_htdemucs_weights');
      expect(ids).toContain('demucs_htdemucs_ft_vocals');
    });

    it('ensureHfHubSnapshotModel unpacks snapshot and writes refs/main matching HF Hub layout', async () => {
      const dir = await makeTempDir();
      const hfHome = path.join(dir, 'hf_cache');
      const snapTgz = makeUstarTarGz([
        { name: 'config.json', content: Buffer.from('{"model_type":"faster_whisper"}', 'utf8') },
        { name: 'model.bin', content: Buffer.alloc(2048, 0x07) },
      ]);
      const snapSha = sha256Hex(snapTgz);

      const mirrorServer = http.createServer((req, res) => {
        const port = (mirrorServer.address() as any).port;
        if (req.url === '/ai_models_manifest.json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              schemaVersion: 1,
              models: {
                faster_whisper_base: {
                  id: 'faster_whisper_base',
                  assetName: 'faster-whisper--Systran--faster-whisper-base.tar.gz',
                  sha256: snapSha,
                  size: snapTgz.length,
                  url: `http://127.0.0.1:${port}/faster-whisper-base.tar.gz`,
                },
              },
            })
          );
          return;
        }
        if (req.url === '/faster-whisper-base.tar.gz') {
          res.writeHead(200, { 'Content-Length': snapTgz.length }).end(snapTgz);
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((r) => mirrorServer.listen(0, '127.0.0.1', r));
      try {
        const port = (mirrorServer.address() as any).port;
        process.env.ADM_AI_MODELS_MANIFEST_URL = `http://127.0.0.1:${port}/ai_models_manifest.json`;
        process.env.ADM_AI_MODELS_ASSET_BASE_URL = `http://127.0.0.1:${port}`;

        const res = await ModelMirrorService.ensureHfHubSnapshotModel({
          repoId: 'Systran/faster-whisper-base',
          modelId: 'faster_whisper_base',
          hfHome,
          validationSpec: {
            requiredFiles: ['config.json'],
            requiredWeightExts: ['.bin'],
            minBytes: 100,
          },
        });

        expect(res.success).toBe(true);
        expect(res.source).toBe('github-mirror');
        const expectedSnapshot = path.join(
          hfHome,
          'hub',
          'models--Systran--faster-whisper-base',
          'snapshots',
          'main'
        );
        expect(fs.existsSync(path.join(expectedSnapshot, 'config.json'))).toBe(true);
        expect(fs.existsSync(path.join(expectedSnapshot, 'model.bin'))).toBe(true);
        const refContent = fs.readFileSync(
          path.join(hfHome, 'hub', 'models--Systran--faster-whisper-base', 'refs', 'main'),
          'utf8'
        );
        expect(refContent.trim()).toBe('main');
      } finally {
        mirrorServer.close();
      }
    });

    it('ocrService pre-stages tessdata models from mirror or fallback', async () => {
      const dir = await makeTempDir();
      const rusTessGz = zlib.gzipSync(Buffer.from('Tesseract Russian Model Data'));
      const rusSha = sha256Hex(rusTessGz);

      const mirrorServer = http.createServer((req, res) => {
        const port = (mirrorServer.address() as any).port;
        if (req.url === '/ai_models_manifest.json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              schemaVersion: 1,
              models: {
                tessdata_rus: {
                  id: 'tessdata_rus',
                  assetName: 'rus.traineddata.gz',
                  sha256: rusSha,
                  size: rusTessGz.length,
                  url: `http://127.0.0.1:${port}/rus.traineddata.gz`,
                },
              },
            })
          );
          return;
        }
        if (req.url === '/rus.traineddata.gz') {
          res.writeHead(200, { 'Content-Length': rusTessGz.length }).end(rusTessGz);
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((r) => mirrorServer.listen(0, '127.0.0.1', r));
      try {
        const port = (mirrorServer.address() as any).port;
        process.env.ADM_AI_MODELS_MANIFEST_URL = `http://127.0.0.1:${port}/ai_models_manifest.json`;
        process.env.ADM_AI_MODELS_ASSET_BASE_URL = `http://127.0.0.1:${port}`;
        process.env.ADM_DATA_DIR = dir;

        const origLoad = (Module as any)._load;
        (Module as any)._load = function (request: string, parent: any, isMain: boolean) {
          if (request === 'electron') {
            return { app: { getPath: () => dir, getAppPath: () => process.cwd() } };
          }
          if (request === 'electron-log') {
            return { info: () => {}, warn: () => {}, error: () => {} };
          }
          return origLoad.call(this, request, parent, isMain);
        };

        let ocrService: any;
        try {
          ocrService = require('../electron/services/ocrService.cjs');
          const tessdataDir = await ocrService.ensureTessdataModels('rus');
          expect(fs.existsSync(path.join(tessdataDir, 'rus.traineddata.gz'))).toBe(true);
        } finally {
          (Module as any)._load = origLoad;
        }
      } finally {
        mirrorServer.close();
      }
    });
  });
});
