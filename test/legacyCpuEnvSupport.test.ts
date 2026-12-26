import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  LEGACY_CPU_GUARD_MARKER,
  detectCpuFeatures,
  getLegacyCpuEnvOverrides,
  applyLegacyCpuEnv,
  isCpuInstructionFailure,
  formatCpuCompatibilityError,
  ensureLegacyCpuSiteCustomize,
} = require('../electron/lib/cpuCompat.cjs');

describe('Legacy CPU (Intel Core i5 3rd gen / Ivy Bridge / LGA 1155) AI_env support', () => {
  it('detects Intel Core i5-3570 (Ivy Bridge: AVX1, no AVX2/FMA) as legacy AVX CPU', () => {
    const cpuinfoText = [
      'processor\t: 0',
      'model name\t: Intel(R) Core(TM) i5-3570 CPU @ 3.40GHz',
      'flags\t\t: fpu vme de pse tsc msr pae mce cx8 apic sep mtrr pge mca cmov pat pse36 clflush dts acpi mmx fxsr sse sse2 ss ht tm pbe syscall nx rdtscp lm constant_tsc arch_perfmon pebs bts rep_good nopl xtopology nonstop_tsc cpuid pni pclmulqdq dtes64 monitor ds_cpl vmx smx est tm2 ssse3 cx16 xtpr pdcm pcid sse4_1 sse4_2 x2apic popcnt tsc_deadline_timer aes xsave avx f16c rdrand',
    ].join('\n');

    const info = detectCpuFeatures({ platform: 'linux', arch: 'x64', cpuinfoText, cpus: [] });
    expect(info.isX64).toBe(true);
    expect(info.hasSse42).toBe(true);
    expect(info.hasAvx).toBe(true);
    expect(info.hasAvx2).toBe(false);
    expect(info.hasFma).toBe(false);
    expect(info.isLegacyCpu).toBe(true);
    expect(info.recommendedIsa).toBe('avx');
    expect(info.missingFeatures).toEqual(['avx2', 'fma']);

    const overrides = getLegacyCpuEnvOverrides(info);
    expect(overrides.OPENBLAS_CORETYPE).toBe('Sandybridge');
    expect(overrides.ONEDNN_MAX_CPU_ISA).toBe('AVX');
    expect(overrides.DNNL_MAX_CPU_ISA).toBe('AVX');
    expect(overrides.MKL_ENABLE_INSTRUCTIONS).toBe('AVX');
    expect(overrides.NPY_DISABLE_CPU_FEATURES).toContain('AVX2');
    expect(overrides.NPY_DISABLE_CPU_FEATURES).toContain('FMA3');
    expect(overrides.USE_FBGEMM).toBe('0');
  });

  it('leaves modern AVX2+FMA CPUs untouched for full performance', () => {
    const cpuinfoText = [
      'processor\t: 0',
      'model name\t: AMD Ryzen 7 5800X',
      'flags\t\t: sse4_1 sse4_2 popcnt avx avx2 fma f16c bmi2',
    ].join('\n');

    const info = detectCpuFeatures({ platform: 'linux', arch: 'x64', cpuinfoText, cpus: [] });
    expect(info.isLegacyCpu).toBe(false);
    expect(info.recommendedIsa).toBe('avx2');
    expect(getLegacyCpuEnvOverrides(info)).toEqual({});
  });

  it('handles older SSE4.2-only (Nehalem) and generic masked VM CPUs safely', () => {
    const nehalem = detectCpuFeatures({
      platform: 'linux',
      arch: 'x64',
      cpuinfoText: 'model name\t: Intel Core i7-920\nflags\t\t: sse4_1 sse4_2 popcnt',
      cpus: [],
    });
    expect(nehalem.recommendedIsa).toBe('sse42');
    expect(getLegacyCpuEnvOverrides(nehalem).OPENBLAS_CORETYPE).toBe('Nehalem');
    expect(getLegacyCpuEnvOverrides(nehalem).NPY_DISABLE_CPU_FEATURES).toContain('AVX,AVX2');

    const genericVm = detectCpuFeatures({
      platform: 'linux',
      arch: 'x64',
      cpuinfoText: 'model name\t: QEMU Virtual CPU\nflags\t\t: sse sse2 sse3',
      cpus: [],
    });
    expect(genericVm.recommendedIsa).toBe('generic');
    expect(getLegacyCpuEnvOverrides(genericVm).OPENBLAS_CORETYPE).toBe('Generic');
    expect(getLegacyCpuEnvOverrides(genericVm).NPY_DISABLE_CPU_FEATURES).toContain('SSE42,POPCNT');
  });

  it('applyLegacyCpuEnv never clobbers explicit user overrides', () => {
    const legacyInfo = detectCpuFeatures({
      platform: 'linux',
      arch: 'x64',
      cpuinfoText: 'model name\t: Intel(R) Core(TM) i5-3550\nflags\t\t: sse4_1 sse4_2 popcnt avx',
      cpus: [],
    });
    const env = applyLegacyCpuEnv({ OPENBLAS_CORETYPE: 'Nehalem' }, legacyInfo);
    expect(env.OPENBLAS_CORETYPE).toBe('Nehalem');
    expect(env.ONEDNN_MAX_CPU_ISA).toBe('AVX');
  });

  it('formats SIGILL and NumPy X86_V2 baseline errors in clear Russian', () => {
    const ivy = detectCpuFeatures({
      platform: 'linux',
      arch: 'x64',
      cpuinfoText: 'model name\t: Intel(R) Core(TM) i5-3570 CPU\nflags\t\t: sse4_1 sse4_2 popcnt avx',
      cpus: [],
    });

    expect(isCpuInstructionFailure('', 'SIGILL', null)).toBe(true);
    expect(isCpuInstructionFailure('', null, 132)).toBe(true);
    expect(isCpuInstructionFailure('RuntimeError: NumPy was built with baseline optimizations: (X86_V2)', null, 1)).toBe(true);

    const msg = formatCpuCompatibilityError('Illegal instruction', 'SIGILL', 132, ivy);
    expect(msg).toContain('Intel(R) Core(TM) i5-3570 CPU');
    expect(msg).toContain('AVX2, FMA');
  });

  it('installs sitecustomize.py guard idempotently without losing existing content', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-cpu-guard-'));
    try {
      const scPath = path.join(tmpDir, 'sitecustomize.py');
      fs.writeFileSync(scPath, '# existing custom hook\nX = 1\n', 'utf8');

      const first = ensureLegacyCpuSiteCustomize([tmpDir]);
      expect(first).toEqual([scPath]);
      const content = fs.readFileSync(scPath, 'utf8');
      expect(content).toContain('# existing custom hook');
      expect(content).toContain(LEGACY_CPU_GUARD_MARKER);

      const second = ensureLegacyCpuSiteCustomize([tmpDir]);
      expect(second).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('pins pedalboard 0.9.26 and embeds legacy CPU guards in build-ai-env.py and requirements-ai.txt', () => {
    const buildPy = fs.readFileSync(path.join(process.cwd(), 'scripts', 'build-ai-env.py'), 'utf8');
    const reqs = fs.readFileSync(path.join(process.cwd(), 'requirements-ai.txt'), 'utf8');
    expect(buildPy).toContain('"pedalboard==0.9.26"');
    expect(buildPy).not.toContain('"pedalboard==0.9.25"');
    expect(reqs).toContain('pedalboard==0.9.26');
    expect(buildPy).toContain('ADM_LEGACY_CPU_GUARD_V1');
    expect(buildPy).toContain('install_legacy_cpu_sitecustomize');
    expect(buildPy).toContain('--legacy-cpu');
    expect(buildPy).toContain('RUSTFLAGS');
    expect(buildPy).toContain('"legacy_cpu_compatible": True');
  });

  it('keeps both copies of audio_ai_processor.py and qa_acting_analyzer.py identical with legacy CPU guard', () => {
    for (const fname of ['audio_ai_processor.py', 'qa_acting_analyzer.py']) {
      const sidecar = fs.readFileSync(path.join(process.cwd(), 'electron', 'sidecars', fname), 'utf8');
      const service = fs.readFileSync(path.join(process.cwd(), 'electron', 'services', fname), 'utf8');
      expect(sidecar).toBe(service);
      expect(sidecar).toContain('_adm_configure_legacy_cpu_env()');
    }
  });
});
