'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const AVX2_AND_HIGHER_NPY_FEATURES =
  'AVX2,FMA3,FMA4,AVX512F,AVX512CD,AVX512_SKX,AVX512_CLX,AVX512_CNL,AVX512_ICL,AVX512_SPR';
const AVX_AND_HIGHER_NPY_FEATURES = `AVX,${AVX2_AND_HIGHER_NPY_FEATURES}`;
const SSE4_AND_HIGHER_NPY_FEATURES = `SSE41,SSE42,POPCNT,${AVX_AND_HIGHER_NPY_FEATURES}`;

const LEGACY_CPU_GUARD_MARKER = '# ADM_LEGACY_CPU_GUARD_V1';

const LEGACY_CPU_SITECUSTOMIZE_CODE = `${LEGACY_CPU_GUARD_MARKER}
import os
import platform

def _adm_configure_legacy_cpu_env():
    if os.environ.get("ADM_DISABLE_LEGACY_CPU_GUARD") == "1":
        return
    machine = (platform.machine() or "").lower()
    if machine not in ("x86_64", "amd64", "x64"):
        return
    if platform.system().lower() != "linux":
        return
    flags = set()
    try:
        with open("/proc/cpuinfo", "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                if line.lower().startswith("flags") and ":" in line:
                    flags.update(line.split(":", 1)[1].strip().lower().split())
                    if flags:
                        break
    except Exception:
        return
    if not flags:
        return
    has_avx2 = "avx2" in flags
    has_fma = "fma" in flags
    if has_avx2 and has_fma:
        return
    has_avx = "avx" in flags
    has_sse42 = "sse4_2" in flags
    if has_avx:
        overrides = {
            "OPENBLAS_CORETYPE": "Sandybridge",
            "ONEDNN_MAX_CPU_ISA": "AVX",
            "DNNL_MAX_CPU_ISA": "AVX",
            "MKL_ENABLE_INSTRUCTIONS": "AVX",
            "NPY_DISABLE_CPU_FEATURES": "${AVX2_AND_HIGHER_NPY_FEATURES}",
            "USE_FBGEMM": "0",
            "DNNL_VERBOSE": "0",
            "ONEDNN_VERBOSE": "0",
            "ADM_LEGACY_CPU_MODE": "avx",
        }
    elif has_sse42:
        overrides = {
            "OPENBLAS_CORETYPE": "Nehalem",
            "ONEDNN_MAX_CPU_ISA": "SSE41",
            "DNNL_MAX_CPU_ISA": "SSE41",
            "MKL_ENABLE_INSTRUCTIONS": "SSE4_2",
            "NPY_DISABLE_CPU_FEATURES": "${AVX_AND_HIGHER_NPY_FEATURES}",
            "USE_FBGEMM": "0",
            "DNNL_VERBOSE": "0",
            "ONEDNN_VERBOSE": "0",
            "ADM_LEGACY_CPU_MODE": "sse42",
        }
    else:
        overrides = {
            "OPENBLAS_CORETYPE": "Generic",
            "ONEDNN_MAX_CPU_ISA": "SSE41",
            "DNNL_MAX_CPU_ISA": "SSE41",
            "MKL_ENABLE_INSTRUCTIONS": "SSE4_2",
            "NPY_DISABLE_CPU_FEATURES": "${SSE4_AND_HIGHER_NPY_FEATURES}",
            "USE_FBGEMM": "0",
            "DNNL_VERBOSE": "0",
            "ONEDNN_VERBOSE": "0",
            "ADM_LEGACY_CPU_MODE": "generic",
        }
    for k, v in overrides.items():
        os.environ.setdefault(k, v)

_adm_configure_legacy_cpu_env()
`;

let _cachedCpuInfo = null;

function isLegacyCpuModelName(modelName) {
  const m = String(modelName || '').toLowerCase();
  if (!m) return false;
  return (
    /\bi[357]-2\d{3}[a-z]*\b/.test(m) || // Sandy Bridge
    /\bi[357]-3\d{3}[a-z]*\b/.test(m) || // Ivy Bridge (e.g. i5-3550 / i5-3570)
    /\bxeon.*e[35]-\d{4}(?:\s*v2)?\b/.test(m) ||
    /\bcore\(tm\)2\b/.test(m) ||
    /\bcore 2\b/.test(m) ||
    /\bpentium\b/.test(m) && /\b(g[12]\d{3}|e[256]\d{3})\b/.test(m) ||
    /\bceleron\b/.test(m) && /\b(g[45]\d{2}|g1\d{3})\b/.test(m)
  );
}

function detectCpuFeatures(options = null) {
  const useCache = !options;
  if (useCache && _cachedCpuInfo) {
    return _cachedCpuInfo;
  }

  const platform = options?.platform || process.platform;
  const arch = String(options?.arch || process.arch || '').toLowerCase();
  const isX64 = arch === 'x64' || arch === 'x86_64' || arch === 'amd64';

  const cpus = options?.cpus ?? (() => {
    try {
      return os.cpus() || [];
    } catch {
      return [];
    }
  })();

  let modelName = cpus[0]?.model ? String(cpus[0].model).trim() : '';
  const flags = new Set();

  if (isX64 && (platform === 'linux' || typeof options?.cpuinfoText === 'string')) {
    let cpuinfoText = typeof options?.cpuinfoText === 'string' ? options.cpuinfoText : '';
    if (!cpuinfoText && platform === 'linux') {
      try {
        cpuinfoText = fs.readFileSync('/proc/cpuinfo', 'utf8');
      } catch {
        cpuinfoText = '';
      }
    }
    if (cpuinfoText) {
      for (const rawLine of cpuinfoText.split(/\r?\n/)) {
        const sepIdx = rawLine.indexOf(':');
        if (sepIdx === -1) continue;
        const key = rawLine.slice(0, sepIdx).trim().toLowerCase();
        const val = rawLine.slice(sepIdx + 1).trim();
        if (key === 'model name' && !modelName && val) {
          modelName = val;
        } else if (key === 'flags' && flags.size === 0 && val) {
          for (const fl of val.toLowerCase().split(/\s+/)) {
            if (fl) flags.add(fl);
          }
        }
        if (modelName && flags.size > 0) break;
      }
    }
  }

  let result;
  if (!isX64) {
    result = {
      arch,
      modelName,
      isX64: false,
      flagsDetected: false,
      hasSse41: false,
      hasSse42: false,
      hasPopcnt: false,
      hasAvx: false,
      hasAvx2: false,
      hasFma: false,
      hasF16c: false,
      hasBmi2: false,
      isLegacyCpu: false,
      missingFeatures: [],
      recommendedIsa: 'native',
    };
  } else if (flags.size > 0) {
    const hasSse41 = flags.has('sse4_1');
    const hasSse42 = flags.has('sse4_2');
    const hasPopcnt = flags.has('popcnt');
    const hasAvx = flags.has('avx');
    const hasAvx2 = flags.has('avx2');
    const hasFma = flags.has('fma');
    const hasF16c = flags.has('f16c');
    const hasBmi2 = flags.has('bmi2');

    const missingFeatures = [];
    if (!hasSse42) missingFeatures.push('sse4_2');
    if (!hasPopcnt) missingFeatures.push('popcnt');
    if (!hasAvx) missingFeatures.push('avx');
    if (!hasAvx2) missingFeatures.push('avx2');
    if (!hasFma) missingFeatures.push('fma');

    const isLegacyCpu = !hasAvx2 || !hasFma;
    const recommendedIsa = !isLegacyCpu
      ? 'avx2'
      : hasAvx
        ? 'avx'
        : hasSse42
          ? 'sse42'
          : 'generic';

    result = {
      arch,
      modelName,
      isX64: true,
      flagsDetected: true,
      hasSse41,
      hasSse42,
      hasPopcnt,
      hasAvx,
      hasAvx2,
      hasFma,
      hasF16c,
      hasBmi2,
      isLegacyCpu,
      missingFeatures,
      recommendedIsa,
    };
  } else {
    // Non-Linux fallback when /proc/cpuinfo flags are unavailable
    const legacyModel = isLegacyCpuModelName(modelName);
    result = {
      arch,
      modelName,
      isX64: true,
      flagsDetected: false,
      hasSse41: true,
      hasSse42: true,
      hasPopcnt: true,
      hasAvx: true,
      hasAvx2: !legacyModel,
      hasFma: !legacyModel,
      hasF16c: false,
      hasBmi2: !legacyModel,
      isLegacyCpu: legacyModel,
      missingFeatures: legacyModel ? ['avx2', 'fma'] : [],
      recommendedIsa: legacyModel ? 'avx' : 'avx2',
    };
  }

  if (useCache) {
    _cachedCpuInfo = result;
  }
  return result;
}

function getLegacyCpuEnvOverrides(cpuInfo = detectCpuFeatures()) {
  if (!cpuInfo || !cpuInfo.isX64 || !cpuInfo.isLegacyCpu) {
    return {};
  }
  if (cpuInfo.recommendedIsa === 'avx') {
    return {
      OPENBLAS_CORETYPE: 'Sandybridge',
      ONEDNN_MAX_CPU_ISA: 'AVX',
      DNNL_MAX_CPU_ISA: 'AVX',
      MKL_ENABLE_INSTRUCTIONS: 'AVX',
      NPY_DISABLE_CPU_FEATURES: AVX2_AND_HIGHER_NPY_FEATURES,
      USE_FBGEMM: '0',
      DNNL_VERBOSE: '0',
      ONEDNN_VERBOSE: '0',
      ADM_LEGACY_CPU_MODE: 'avx',
    };
  }
  if (cpuInfo.recommendedIsa === 'sse42') {
    return {
      OPENBLAS_CORETYPE: 'Nehalem',
      ONEDNN_MAX_CPU_ISA: 'SSE41',
      DNNL_MAX_CPU_ISA: 'SSE41',
      MKL_ENABLE_INSTRUCTIONS: 'SSE4_2',
      NPY_DISABLE_CPU_FEATURES: AVX_AND_HIGHER_NPY_FEATURES,
      USE_FBGEMM: '0',
      DNNL_VERBOSE: '0',
      ONEDNN_VERBOSE: '0',
      ADM_LEGACY_CPU_MODE: 'sse42',
    };
  }
  return {
    OPENBLAS_CORETYPE: 'Generic',
    ONEDNN_MAX_CPU_ISA: 'SSE41',
    DNNL_MAX_CPU_ISA: 'SSE41',
    MKL_ENABLE_INSTRUCTIONS: 'SSE4_2',
    NPY_DISABLE_CPU_FEATURES: SSE4_AND_HIGHER_NPY_FEATURES,
    USE_FBGEMM: '0',
    DNNL_VERBOSE: '0',
    ONEDNN_VERBOSE: '0',
    ADM_LEGACY_CPU_MODE: 'generic',
  };
}

function applyLegacyCpuEnv(baseEnv = process.env, cpuInfo = null) {
  const env = { ...baseEnv };
  if (env.ADM_DISABLE_LEGACY_CPU_GUARD === '1') {
    return env;
  }
  const overrides = getLegacyCpuEnvOverrides(cpuInfo || detectCpuFeatures());
  for (const [key, val] of Object.entries(overrides)) {
    if (env[key] === undefined || env[key] === '') {
      env[key] = val;
    }
  }
  return env;
}

function isCpuInstructionFailure(rawError, signal = null, exitCode = null) {
  const text = String(rawError || '');
  return (
    signal === 'SIGILL' ||
    exitCode === 132 ||
    exitCode === -1073741795 ||
    exitCode === 3221225501 ||
    /illegal instruction|sigill|0xc000001d|baseline optimizations|doesn't support.*(?:avx|fma|sse4|popcnt|x86_v)|missing cpu features/i.test(text)
  );
}

function formatCpuCompatibilityError(rawError, signal = null, exitCode = null, cpuInfo = detectCpuFeatures()) {
  if (!isCpuInstructionFailure(rawError, signal, exitCode)) {
    return null;
  }
  const cpuLabel = cpuInfo?.modelName ? `«${cpuInfo.modelName}»` : `архитектура ${cpuInfo?.arch || 'x64'}`;
  const missingList =
    Array.isArray(cpuInfo?.missingFeatures) && cpuInfo.missingFeatures.length > 0
      ? cpuInfo.missingFeatures.map((f) => f.toUpperCase()).join(', ')
      : 'AVX2 / FMA';
  const detail = String(rawError || '').trim();
  const baseMsg =
    `Процессор ${cpuLabel} не поддерживает часть инструкций (${missingList}), ` +
    `которые требует скомпилированный бинарный пакет AI-окружения.`;
  const hint =
    cpuInfo?.recommendedIsa === 'generic'
      ? ' Если сервер работает в виртуальной машине (Proxmox/KVM), включите проброс host CPU; для старых CPU без SSE4.2/POPCNT требуется пересборка AI_env с флагом --legacy-cpu.'
      : ' Обновите AI-окружение (исправлена совместимость pedalboard и добавлен режим совместимости AVX/SSE4.2). Если ошибка повторяется внутри готовых колёс PyTorch/ONNXRuntime на CPU без AVX2, требуется сборка этих пакетов под целевой CPU без AVX2.';
  return detail ? `${baseMsg}${hint} [${detail.slice(0, 240)}]` : `${baseMsg}${hint}`;
}

function ensureLegacyCpuSiteCustomize(sitePackagesDirs = []) {
  const updated = [];
  for (const dir of sitePackagesDirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    const scPath = path.join(dir, 'sitecustomize.py');
    try {
      if (fs.existsSync(scPath)) {
        const existing = fs.readFileSync(scPath, 'utf8');
        if (existing.includes(LEGACY_CPU_GUARD_MARKER)) {
          continue;
        }
        // Append non-destructively to preserve any existing sitecustomize.py logic
        fs.writeFileSync(scPath, `${existing.trimEnd()}\n\n${LEGACY_CPU_SITECUSTOMIZE_CODE}`, 'utf8');
      } else {
        fs.writeFileSync(scPath, LEGACY_CPU_SITECUSTOMIZE_CODE, 'utf8');
      }
      updated.push(scPath);
    } catch {
      // Non-fatal on read-only paths
    }
  }
  return updated;
}

module.exports = {
  LEGACY_CPU_GUARD_MARKER,
  LEGACY_CPU_SITECUSTOMIZE_CODE,
  detectCpuFeatures,
  getLegacyCpuEnvOverrides,
  applyLegacyCpuEnv,
  isCpuInstructionFailure,
  formatCpuCompatibilityError,
  ensureLegacyCpuSiteCustomize,
};
