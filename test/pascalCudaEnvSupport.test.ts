import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import Module, { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function loadEnvManager() {
  const origLoad = (Module as any)._load;
  const fakeApp = {
    getPath: (name: string) => path.join(os.tmpdir(), `adm-pascal-test-${name}`),
    getAppPath: () => process.cwd(),
    getVersion: () => '1.2.12',
    isPackaged: true,
  };
  const fakeLog = {
    info: () => {},
    warn: () => {},
    error: () => {},
  };

  (Module as any)._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'electron') return { app: fakeApp };
    if (request === 'electron-log') return fakeLog;
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = path.resolve(process.cwd(), 'electron/services/EnvironmentManager.cjs');
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    (Module as any)._load = origLoad;
  }
}

describe('Pascal (P104-100 / sm_61) CUDA 11.8 AI_env Support', () => {
  it('classifies NVIDIA P104-100 and other Pascal GPUs as requiring cu118 Pascal variant', () => {
    const EnvironmentManager = loadEnvManager();

    const p104 = EnvironmentManager._classifyGpu({
      name: 'NVIDIA P104-100',
      index: '0',
      memoryMb: 8192,
      computeCapability: null,
      driverVersion: '535.183.01',
    });
    expect(p104.architecture).toBe('pascal');
    expect(p104.computeCapability).toBe('6.1');
    expect(p104.isPascalGpu).toBe(true);
    expect(p104.requiresLegacyCuda).toBe(true);
    expect(p104.recommendedCudaVariant).toBe('pascal');

    const gtx1080 = EnvironmentManager._classifyGpu({
      name: 'NVIDIA GeForce GTX 1080 Ti',
      index: '0',
      memoryMb: 11264,
      computeCapability: '6.1',
      driverVersion: '550.54.14',
    });
    expect(gtx1080.isPascalGpu).toBe(true);
    expect(gtx1080.recommendedCudaVariant).toBe('pascal');

    const rtx4090 = EnvironmentManager._classifyGpu({
      name: 'NVIDIA GeForce RTX 4090',
      index: '0',
      memoryMb: 24576,
      computeCapability: '8.9',
      driverVersion: '550.54.14',
    });
    expect(rtx4090.architecture).toBe('ada');
    expect(rtx4090.isPascalGpu).toBe(false);
    expect(rtx4090.requiresLegacyCuda).toBe(false);
    expect(rtx4090.recommendedCudaVariant).toBe('default');

    // Mixed rig with P104-100 + RTX 3060 must select compatible Pascal cu118 runtime
    const mixed = EnvironmentManager._buildGpuSummary([
      { name: 'NVIDIA GeForce RTX 3060', index: '0', memoryMb: 12288, computeCapability: '8.6', driverVersion: '535.183.01' },
      { name: 'NVIDIA P104-100', index: '1', memoryMb: 8192, computeCapability: '6.1', driverVersion: '535.183.01' },
    ]);
    expect(mixed.hasNvidia).toBe(true);
    expect(mixed.isPascalGpu).toBe(true);
    expect(mixed.recommendedCudaVariant).toBe('pascal');
  });

  it('selects cudaPascalAssets (cu118) for Pascal GPUs and cudaAssets (cu121) for modern GPUs', () => {
    const EnvironmentManager = loadEnvManager();
    const manifest = {
      cudaAssets: {
        linux_x64: {
          url: 'https://example.com/ai_env_cuda_linux_x64.zip',
          size: 1500000000,
          sha256: 'aaa',
          cudaVersion: '12.1',
          wheelTag: 'cu121',
        },
      },
      cudaPascalAssets: {
        linux_x64: {
          url: 'https://example.com/ai_env_cuda_pascal_linux_x64.zip.part1',
          size: 2100000000,
          sha256: 'bbb',
          multipart: true,
          cudaVersion: '11.8',
          wheelTag: 'cu118',
          parts: [
            { name: 'ai_env_cuda_pascal_linux_x64.zip.part1', url: 'https://example.com/part1', size: 1900000000 },
            { name: 'ai_env_cuda_pascal_linux_x64.zip.part2', url: 'https://example.com/part2', size: 200000000 },
          ],
        },
      },
    };

    const pascalChoice = EnvironmentManager._resolveCudaAddonAsset(manifest, 'linux_x64', 'pascal');
    expect(pascalChoice.variant).toBe('pascal');
    expect(pascalChoice.wheelTag).toBe('cu118');
    expect(pascalChoice.cudaVersion).toBe('11.8');
    expect(pascalChoice.multipart).toBe(true);
    expect(pascalChoice.parts).toHaveLength(2);
    expect(pascalChoice.assetUrl).toBe('https://example.com/ai_env_cuda_pascal_linux_x64.zip.part1');

    const defaultChoice = EnvironmentManager._resolveCudaAddonAsset(manifest, 'linux_x64', 'default');
    expect(defaultChoice.variant).toBe('default');
    expect(defaultChoice.wheelTag).toBe('cu121');
    expect(defaultChoice.cudaVersion).toBe('12.1');
    expect(defaultChoice.assetUrl).toBe('https://example.com/ai_env_cuda_linux_x64.zip');
  });

  it('configures scripts/build-ai-env.py and release.yml for Pascal CUDA 11.8 addon builds', () => {
    const buildPy = fs.readFileSync(path.join(process.cwd(), 'scripts', 'build-ai-env.py'), 'utf8');
    expect(buildPy).toContain('torch==2.2.2+cu118');
    expect(buildPy).toContain('torchaudio==2.2.2+cu118');
    expect(buildPy).toContain('"asset_infix": "cuda_pascal"');
    expect(buildPy).toContain('--cuda-variant');

    const workflow = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', 'release.yml'), 'utf8');
    expect(workflow).toContain('--cuda-addon --cuda-variant pascal');
    expect(workflow).toContain('out/ai_env_cuda_pascal_linux_x64.zip*');
    expect(workflow).toContain('out/ai_env_cuda_pascal_windows_x64.zip*');
    expect(workflow).toContain('cudaPascalAssets');
  });

  it('keeps qa_acting_analyzer.py identical and uses float32 on Pascal (major < 7)', () => {
    const sidecarPath = path.join(process.cwd(), 'electron', 'sidecars', 'qa_acting_analyzer.py');
    const servicePath = path.join(process.cwd(), 'electron', 'services', 'qa_acting_analyzer.py');
    const sidecar = fs.readFileSync(sidecarPath, 'utf8');
    const service = fs.readFileSync(servicePath, 'utf8');
    expect(sidecar).toBe(service);
    expect(sidecar).toContain('torch.cuda.get_device_capability(0)');
    expect(sidecar).toContain('if major < 7:');
  });
});
