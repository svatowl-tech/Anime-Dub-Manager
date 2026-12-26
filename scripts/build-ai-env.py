#!/usr/bin/env python3
"""
AI Environment Builder for Anime Dub Manager (ADM)
Creates a portable, self-contained Python AI runtime (DeepFilterNet3, Demucs v4, Inworld Voice Isolator v1, PyTorch 2.2.2, NumPy 1.26.4)
and packages it into lightweight cross-platform zip archives for GitHub Releases CI/CD (<2GB limit).
"""

import os
import sys
import re
import json
import hashlib
import struct
import shutil
import zipfile
import platform
import subprocess
import argparse
from datetime import datetime, timezone
from pathlib import Path

# Ensure UTF-8 line-buffered stdout/stderr on CI and Windows runners
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, 'reconfigure'):
        try:
            _stream.reconfigure(encoding='utf-8', errors='replace', line_buffering=True)
        except Exception:
            pass


def clear_linux_elf_execstack(target_dir):
    """
    Scans ELF shared libraries (.so / .so.*) inside target_dir on Linux and clears the
    PF_X (0x1) executable stack bit from any PT_GNU_STACK (0x6474e551) program header.
    Fixes 'cannot enable executable stack as shared object requires: Invalid argument'
    on modern Linux kernels and glibc 2.41+ (e.g. onnxruntime_pybind11_state.so).
    """
    PT_GNU_STACK = 0x6474e551
    PF_X = 0x1
    patched_count = 0

    for root, _, files in os.walk(target_dir):
        for fname in files:
            if not (fname.endswith(".so") or ".so." in fname):
                continue
            fpath = os.path.join(root, fname)
            if os.path.islink(fpath):
                continue
            try:
                with open(fpath, "r+b") as f:
                    ident = f.read(64)
                    if len(ident) < 52 or ident[:4] != b"\x7fELF":
                        continue
                    ei_class = ident[4]  # 1 = 32-bit, 2 = 64-bit
                    ei_data = ident[5]   # 1 = little-endian, 2 = big-endian
                    endian = "<" if ei_data == 1 else (">" if ei_data == 2 else None)
                    if not endian:
                        continue

                    if ei_class == 2 and len(ident) >= 64:
                        e_phoff = struct.unpack_from(f"{endian}Q", ident, 32)[0]
                        e_phentsize = struct.unpack_from(f"{endian}H", ident, 54)[0]
                        e_phnum = struct.unpack_from(f"{endian}H", ident, 56)[0]
                        flags_rel_offset = 4
                    elif ei_class == 1:
                        e_phoff = struct.unpack_from(f"{endian}I", ident, 28)[0]
                        e_phentsize = struct.unpack_from(f"{endian}H", ident, 42)[0]
                        e_phnum = struct.unpack_from(f"{endian}H", ident, 44)[0]
                        flags_rel_offset = 24
                    else:
                        continue

                    if e_phoff == 0 or e_phnum == 0 or e_phentsize < 32:
                        continue

                    file_patched = False
                    for i in range(e_phnum):
                        ph_pos = e_phoff + i * e_phentsize
                        f.seek(ph_pos)
                        ph_type_bytes = f.read(4)
                        if len(ph_type_bytes) < 4:
                            break
                        p_type = struct.unpack(f"{endian}I", ph_type_bytes)[0]
                        if p_type == PT_GNU_STACK:
                            f.seek(ph_pos + flags_rel_offset)
                            flags_bytes = f.read(4)
                            if len(flags_bytes) == 4:
                                p_flags = struct.unpack(f"{endian}I", flags_bytes)[0]
                                if p_flags & PF_X:
                                    new_flags = p_flags & ~PF_X
                                    f.seek(ph_pos + flags_rel_offset)
                                    f.write(struct.pack(f"{endian}I", new_flags))
                                    file_patched = True
                    if file_patched:
                        patched_count += 1
                        print(f"  [ELF-PATCH] Cleared executable stack flag (PT_GNU_STACK) on: {fname}")
            except Exception as elf_err:
                print(f"  [WARN] Could not inspect/patch ELF header for {fname}: {elf_err}")

    print(f"  [ELF-PATCH] Scanned Linux shared objects ({patched_count} files patched for non-executable stack).")


LEGACY_CPU_GUARD_MARKER = "# ADM_LEGACY_CPU_GUARD_V1"
LEGACY_CPU_SITECUSTOMIZE_CODE = """# ADM_LEGACY_CPU_GUARD_V1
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
            "NPY_DISABLE_CPU_FEATURES": "AVX2,FMA3,FMA4,AVX512F,AVX512CD,AVX512_SKX,AVX512_CLX,AVX512_CNL,AVX512_ICL,AVX512_SPR",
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
            "NPY_DISABLE_CPU_FEATURES": "AVX,AVX2,FMA3,FMA4,AVX512F,AVX512CD,AVX512_SKX,AVX512_CLX,AVX512_CNL,AVX512_ICL,AVX512_SPR",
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
            "NPY_DISABLE_CPU_FEATURES": "SSE41,SSE42,POPCNT,AVX,AVX2,FMA3,FMA4,AVX512F,AVX512CD,AVX512_SKX,AVX512_CLX,AVX512_CNL,AVX512_ICL,AVX512_SPR",
            "USE_FBGEMM": "0",
            "DNNL_VERBOSE": "0",
            "ONEDNN_VERBOSE": "0",
            "ADM_LEGACY_CPU_MODE": "generic",
        }
    for k, v in overrides.items():
        os.environ.setdefault(k, v)

_adm_configure_legacy_cpu_env()
"""


def install_legacy_cpu_sitecustomize(env_dir):
    """
    Writes sitecustomize.py into site-packages inside env_dir so Python automatically
    caps OpenBLAS/oneDNN/MKL/NumPy ISA dispatch on pre-AVX2 CPUs (e.g. Ivy Bridge i5-3550/3570)
    without slowing down modern AVX2+ processors.
    """
    env_path = Path(env_dir)
    site_dirs = list(env_path.glob("Lib/site-packages")) + list(env_path.glob("lib/python*/site-packages"))
    written = 0
    for sp in site_dirs:
        if not sp.is_dir():
            continue
        sc_path = sp / "sitecustomize.py"
        try:
            if sc_path.exists():
                existing = sc_path.read_text(encoding="utf-8", errors="ignore")
                if LEGACY_CPU_GUARD_MARKER in existing:
                    continue
                sc_path.write_text(existing.rstrip() + "\n\n" + LEGACY_CPU_SITECUSTOMIZE_CODE, encoding="utf-8")
            else:
                sc_path.write_text(LEGACY_CPU_SITECUSTOMIZE_CODE, encoding="utf-8")
            written += 1
            print(f"  [CPU-COMPAT] Installed legacy CPU runtime guard: {sc_path}")
        except Exception as err:
            print(f"  [WARN] Could not write {sc_path}: {err}")
    return written


def get_platform_tag():
    system = platform.system().lower()
    machine = platform.machine().lower()
    
    if system == "windows":
        return "windows_x64"
    elif system == "darwin":
        if "arm" in machine or "aarch" in machine:
            return "macos_arm64"
        return "macos_x64"
    elif system == "linux":
        if "arm" in machine or "aarch" in machine:
            return "linux_arm64"
        return "linux_x64"
    return f"{system}_{machine}"


def run_cmd(cmd, cwd=None, env=None, check=True):
    cmd_str = ' '.join(cmd) if isinstance(cmd, list) else str(cmd)
    print(f"  [EXEC] {cmd_str}")
    sys.stdout.flush()
    
    merged_env = os.environ.copy()
    merged_env["PYTHONIOENCODING"] = "utf-8"
    merged_env["PYTHONUTF8"] = "1"
    if env:
        merged_env.update(env)
        
    res = subprocess.run(cmd, cwd=cwd, env=merged_env, shell=isinstance(cmd, str))
    if check and res.returncode != 0:
        sys.stderr.write(f"  [ERROR] Command failed with exit code {res.returncode}: {cmd_str}\n")
        sys.stderr.flush()
        raise RuntimeError(f"Command failed with exit code {res.returncode}: {cmd_str}")
    return res.returncode


def prune_unneeded_files(target_dir, strip_cuda=True):
    """
    Strips unnecessary heavy files (pycache, doc assets, CUDA/NVIDIA bloat, test suites)
    while preserving all required module directories (including torch/torchaudio/onnx core).
    """
    print("  [CLEANUP] Pruning unneeded files, static libraries, and caches...")
    unneeded_dir_names = {
        '__pycache__', '.pytest_cache', 'idle_test', 'unit_tests', 'examples', 'sample_data',
        '.git', '.github', '.vscode', '.mypy_cache', 'doc', 'docs'
    }
    unneeded_extensions = {'.pyc', '.pyo', '.a', '.pdb', '.lib', '.h', '.c', '.cpp', '.cu', '.ptx'}
    cuda_file_prefixes = ('libcublas', 'libcurand', 'libcusparse', 'libnvrtc', 'libcuda', 'cudnn')
    
    removed_count = 0
    for root, dirs, files in os.walk(target_dir, topdown=False):
        for name in files:
            ext = os.path.splitext(name)[1].lower()
            fname_lower = name.lower()
            is_cuda_lib = strip_cuda and (
                fname_lower.startswith(cuda_file_prefixes) or
                ('cuda' in fname_lower and (fname_lower.endswith('.so') or '.so.' in fname_lower))
            )
            if ext in unneeded_extensions or is_cuda_lib:
                try:
                    os.remove(os.path.join(root, name))
                    removed_count += 1
                except Exception:
                    pass

        for name in dirs:
            dir_lower = name.lower()
            norm_root = root.replace("\\", "/").lower()

            # Standalone heavy CUDA packages / libraries should be stripped when CPU wheels are targeted
            is_top_level_site_package = norm_root.endswith(('site-packages', 'dist-packages'))
            is_standalone_cuda = strip_cuda and (
                (is_top_level_site_package and dir_lower.startswith(('nvidia_', 'nvidia', 'triton', 'cuda_'))) or
                dir_lower in ('ctranslate2.libs', 'nvidia') or
                dir_lower.endswith(('_cuda.dist-info', '_nvrtc.dist-info', '_cublas.dist-info'))
            )

            # Prune test directories for non-torch packages to save 150MB+ archive space
            is_package_test_dir = dir_lower in ['tests', 'test', 'unit_tests'] and not any(
                p in norm_root for p in ['/torch', '\\torch', 'torch/', 'torchaudio', 'onnx']
            )

            # CRITICAL: NEVER prune ANY directory inside core AI runtime packages
            if not is_standalone_cuda and not is_package_test_dir and any(core_pkg in norm_root for core_pkg in [
                '/torch', '\\torch', 'torch/', 'torch\\', 'torchaudio', 'deepfilternet', 'demucs', 'df',
                'inworld', 'safetensors', 'soundfile', 'scipy', 'numpy', 'numba', 'llvmlite', 'librosa',
                'pedalboard', 'pyloudnorm', 'transformers', 'speechbrain',
                'ruaccent', 'tokenizers', 'huggingface_hub', 'sentencepiece'
            ]):
                continue

            if dir_lower in unneeded_dir_names or is_standalone_cuda or is_package_test_dir:
                try:
                    shutil.rmtree(os.path.join(root, name), ignore_errors=True)
                    removed_count += 1
                except Exception:
                    pass
    print(f"  [CLEANUP] Removed unneeded files and directories ({removed_count} items pruned).")


def compute_sha256_file(file_path):
    h = hashlib.sha256()
    with open(file_path, 'rb') as f:
        while True:
            chunk = f.read(4 * 1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def split_file_into_parts(file_path, max_part_bytes=1900 * 1024 * 1024):
    parts = []
    part_idx = 1
    chunk_size = 8 * 1024 * 1024
    with open(file_path, 'rb') as src:
        while True:
            written = 0
            part_path = f"{file_path}.part{part_idx}"
            with open(part_path, 'wb') as dst:
                while written < max_part_bytes:
                    to_read = min(chunk_size, max_part_bytes - written)
                    data = src.read(to_read)
                    if not data:
                        break
                    dst.write(data)
                    written += len(data)
            if written == 0:
                try:
                    os.remove(part_path)
                except OSError:
                    pass
                break
            part_mb = written / (1024 * 1024)
            print(f"  [SPLIT] Created part {part_idx}: {os.path.basename(part_path)} ({part_mb:.2f} MB)")
            parts.append(part_path)
            part_idx += 1
            if written < max_part_bytes:
                break
    return parts


def make_zip(
    source_dir,
    output_zip_path,
    root_folder_name="ai_env",
    compresslevel=9,
    allow_split=False,
    max_part_bytes=1900 * 1024 * 1024
):
    print(f"  [ZIP] Packaging '{source_dir}' -> '{output_zip_path}' (Root: '{root_folder_name}', level={compresslevel})...")
    abs_zip = os.path.abspath(output_zip_path)
    out_parent = os.path.dirname(abs_zip)
    os.makedirs(out_parent, exist_ok=True)

    # Remove stale parts if re-building locally
    base_name = os.path.basename(abs_zip)
    for existing in os.listdir(out_parent):
        if existing.startswith(base_name + ".part"):
            try:
                os.remove(os.path.join(out_parent, existing))
            except OSError:
                pass

    with zipfile.ZipFile(abs_zip, 'w', zipfile.ZIP_DEFLATED, compresslevel=compresslevel, allowZip64=True) as zip_file:
        for root, dirs, files in os.walk(source_dir):
            for file in files:
                file_path = os.path.join(root, file)
                rel_path = os.path.relpath(file_path, source_dir)
                archive_name = os.path.join(root_folder_name, rel_path).replace("\\", "/")
                zip_file.write(file_path, archive_name)

    size_bytes = os.path.getsize(abs_zip)
    size_mb = size_bytes / (1024 * 1024)
    print(f"  [ZIP OK] Archive created: {abs_zip} ({size_mb:.2f} MB / {size_bytes} bytes)")

    sha256_hex = compute_sha256_file(abs_zip)
    with open(abs_zip + ".sha256", "w", encoding="utf-8") as sf:
        sf.write(f"{sha256_hex}  {base_name}\n")
    print(f"  [SHA256] {sha256_hex}  {base_name}")

    max_github_limit = 2147483648
    if allow_split and size_bytes >= max_part_bytes:
        print(f"  [SPLIT] Archive {size_mb:.2f} MB exceeds single-part threshold ({max_part_bytes / (1024 * 1024):.0f} MB). Splitting for GitHub Releases...")
        parts = split_file_into_parts(abs_zip, max_part_bytes=max_part_bytes)
        os.remove(abs_zip)
        print(f"  [SPLIT OK] Removed unsplit archive; generated {len(parts)} part files under 2GB limit.")
    elif size_bytes >= max_github_limit:
        raise ValueError(f"CRITICAL: Archive size {size_mb:.2f} MB exceeds GitHub Release 2GB limit!")


CUDA_VARIANTS = {
    "default": {
        "variant": "default",
        "cuda_version": "12.1",
        "wheel_tag": "cu121",
        "index_url": "https://download.pytorch.org/whl/cu121",
        "torch_pkg": "torch==2.2.2+cu121",
        "torchaudio_pkg": "torchaudio==2.2.2+cu121",
        "min_compute_capability": "6.0",
        "supported_archs": ["sm_50", "sm_60", "sm_61", "sm_70", "sm_75", "sm_80", "sm_86", "sm_90"],
        "asset_infix": "cuda",
        "full_asset_infix": "cuda",
        "min_linux_driver": "530.30",
        "min_windows_driver": "527.41",
    },
    "pascal": {
        "variant": "pascal",
        "cuda_version": "11.8",
        "wheel_tag": "cu118",
        "index_url": "https://download.pytorch.org/whl/cu118",
        "torch_pkg": "torch==2.2.2+cu118",
        "torchaudio_pkg": "torchaudio==2.2.2+cu118",
        "min_compute_capability": "5.0",
        "supported_archs": ["sm_50", "sm_60", "sm_61", "sm_70", "sm_75", "sm_80", "sm_86", "sm_90"],
        "asset_infix": "cuda_pascal",
        "full_asset_infix": "pascal",
        "min_linux_driver": "450.80.02",
        "min_windows_driver": "452.39",
    },
}


def resolve_cuda_variant(variant_name="default"):
    normalized = str(variant_name or "default").strip().lower()
    if normalized in ("pascal", "cu118", "11.8", "legacy", "sm61", "sm_61", "p104", "p104-100"):
        return CUDA_VARIANTS["pascal"]
    return CUDA_VARIANTS["default"]


def build_ai_env(
    output_dir="out",
    custom_tag=None,
    use_cpu_wheels=True,
    install_dir=None,
    skip_zip=False,
    skip_system_deps=False,
    cuda_variant="default",
    legacy_cpu=False,
):
    root_dir = Path(__file__).resolve().parent.parent
    build_temp_dir = root_dir / "build_temp_ai_env"
    env_dir = build_temp_dir / "python_env"
    out_dir = root_dir / output_dir
    
    tag = custom_tag or get_platform_tag()
    is_win = "windows" in tag or platform.system().lower() == "windows"
    is_mac = "macos" in tag or platform.system().lower() == "darwin"
    is_linux = "linux" in tag or platform.system().lower() == "linux"
    is_arm64 = "arm64" in tag or "aarch64" in tag or platform.machine().lower() in ("arm64", "aarch64")

    # Set AENEAS_WITH_CEW=False globally to disable optional C-extension compilation during setup.py wheel builds
    # This prevents MSVC espeak.lib unresolved external symbol (LNK2001) errors on Windows while keeping full pure Python functionality
    os.environ["AENEAS_WITH_CEW"] = "False"
    # Prevent Rust/C extensions (e.g. DeepFilterNet/libdf) built on modern CI runners from assuming AVX2/FMA
    if not is_arm64 and (is_linux or is_win):
        os.environ.setdefault("RUSTFLAGS", "-C target-cpu=x86-64")
        os.environ.setdefault("ADM_LEGACY_CPU_COMPAT", "1")

    print("=" * 60)
    print(f"[BUILD] Building AI_env for platform tag: {tag} (arm64={is_arm64}, legacy_cpu={legacy_cpu})")
    print(f"[PATH] Project Root: {root_dir}")
    print(f"[PATH] Output Directory: {install_dir or out_dir}")
    print("=" * 60)

    # 1. Clean previous temp builds
    if build_temp_dir.exists():
        shutil.rmtree(build_temp_dir, ignore_errors=True)
    build_temp_dir.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)

    # 2. Create virtual environment
    print("\n[STEP 1] Creating isolated portable virtual environment...")
    try:
        run_cmd([sys.executable, "-m", "venv", "--copies", str(env_dir)])
    except Exception:
        print("  [WARN] Falling back to standard venv...")
        run_cmd([sys.executable, "-m", "venv", str(env_dir)])

    # Determine paths inside venv
    if is_win:
        venv_python = env_dir / "Scripts" / "python.exe"
    else:
        venv_python = env_dir / "bin" / "python"

    if not venv_python.exists():
        raise FileNotFoundError(f"Virtual environment python executable not found at: {venv_python}")

    # 3. Upgrade pip, wheel, setuptools
    # Note: DeepFilterNet 0.5.6 strictly requires `packaging>=23.0,<24.0`.
    print("\n[STEP 2] Upgrading pip, setuptools, wheel (DeepFilterNet compatible)...")
    run_cmd([
        str(venv_python), "-m", "pip", "install", "--upgrade",
        "pip<25.0",
        "setuptools<70.0.0",
        "wheel<0.45.0",
        "packaging>=23.0,<24.0",
        "--no-cache-dir"
    ])

    # Determine CPU vs CUDA wheel versioning
    is_cpu_build = use_cpu_wheels and (is_win or is_linux)
    is_cuda_build = (not use_cpu_wheels) and (is_win or is_linux) and (not is_arm64)
    cuda_spec = resolve_cuda_variant(cuda_variant) if is_cuda_build else None
    # PyTorch CPU index uses +cpu suffixes on Windows/Linux x86_64, whereas Linux aarch64 and macOS use standard version tags
    use_plus_cpu_tag = is_cpu_build and not is_arm64
    if is_cuda_build and cuda_spec:
        torch_pkg = cuda_spec["torch_pkg"]
        torchaudio_pkg = cuda_spec["torchaudio_pkg"]
        torch_index_url = cuda_spec["index_url"]
    else:
        torch_pkg = "torch==2.2.2+cpu" if use_plus_cpu_tag else "torch==2.2.2"
        torchaudio_pkg = "torchaudio==2.2.2+cpu" if use_plus_cpu_tag else "torchaudio==2.2.2"
        torch_index_url = "https://download.pytorch.org/whl/cpu" if is_cpu_build else None
    onnxruntime_pkg = "onnxruntime>=1.16.3,<1.19.0" if is_arm64 else "onnxruntime==1.16.3"

    # Create constraints file to prevent transitive upgrades of numpy, packaging, torch, and torchaudio
    constraints_file = build_temp_dir / "constraints.txt"
    constraints_file.write_text(
        "torch>=2.2.0,<2.3.0\n"
        "torchaudio>=2.2.0,<2.3.0\n"
        "numpy==1.26.4\n"
        "packaging>=23.0,<24.0\n"
        "setuptools<70.0.0\n"
        "wheel<0.45.0\n"
        "llvmlite==0.42.0\n"
        "numba==0.59.1\n"
        "librosa>=0.10.0,<0.11.0\n"
        f"{onnxruntime_pkg}\n"
        "rotary-embedding-torch>=0.5.0,<0.9.0\n"
        "safetensors==0.4.3\n",
        encoding="utf-8"
    )

    # 4. Install PyTorch & TorchAudio (Strictly version-matched 2.2.2)
    print("\n[STEP 3] Installing strictly matched PyTorch and TorchAudio (2.2.2)...")
    if is_cpu_build or (is_cuda_build and torch_index_url):
        label = (
            f"CUDA ({cuda_spec['variant']} / {cuda_spec['wheel_tag']})"
            if is_cuda_build and cuda_spec
            else "CPU"
        )
        print(f"  [OPT] Installing {label} PyTorch wheels directly from {torch_index_url}...")
        run_cmd([
            str(venv_python), "-m", "pip", "install", 
            "--no-cache-dir",
            "--index-url", torch_index_url,
            "--extra-index-url", "https://pypi.org/simple",
            "-c", str(constraints_file),
            torch_pkg, 
            torchaudio_pkg
        ])
    else:
        print("  [OPT] Installing PyTorch & TorchAudio from PyPI...")
        run_cmd([
            str(venv_python), "-m", "pip", "install", 
            "--no-cache-dir",
            "-c", str(constraints_file),
            torch_pkg, 
            torchaudio_pkg
        ])

    # 5. Install DeepFilterNet, Demucs, and audio processing stack with LOCKED NumPy 1.26.4 & Torch 2.2.2
    print("\n[STEP 4] Installing DeepFilterNet3, Demucs v4 & audio packages (Locking NumPy 1.26.4 and Torch 2.2.2)...")
    extra_index_args = (
        ["--index-url", torch_index_url, "--extra-index-url", "https://pypi.org/simple"]
        if torch_index_url
        else []
    )

    # Pre-install llvmlite and numba binary wheels to prevent compiling LLVM from source on macOS Intel (x86_64)
    print("  [PREFER-BINARY] Pre-installing binary wheels for llvmlite 0.42.0 and numba 0.59.1...")
    run_cmd([
        str(venv_python), "-m", "pip", "install",
        "--no-cache-dir",
        "--prefer-binary",
        "-c", str(constraints_file),
        "llvmlite==0.42.0",
        "numba==0.59.1"
    ])

    pinned_stack = [
        torch_pkg,
        torchaudio_pkg,
        "numpy==1.26.4",
        # pedalboard 0.9.26 fixes Linux x86_64 SIGILL crashes on Ivy Bridge / pre-AVX2 CPUs (PR #511)
        "pedalboard==0.9.26",
        "deepfilternet>=0.5.6,<0.6.0",
        "demucs>=4.0.0,<4.1.0",
        "soundfile>=0.12.1",
        "scipy>=1.10.0,<1.14.0",
        "librosa>=0.10.0,<0.11.0",
        onnxruntime_pkg,
        "huggingface-hub>=0.20.0",
        "safetensors==0.4.3",
        "tqdm>=4.65.0",
        "einops>=0.7.0",
        "rotary-embedding-torch>=0.5.0,<0.9.0",
        "requests>=2.31.0",
        "torchlibrosa>=0.1.0",
        "matplotlib>=3.7.0",
        "pyyaml>=6.0",
        "pyloudnorm>=0.1.0"
    ]
    run_cmd([str(venv_python), "-m", "pip", "install", "--no-cache-dir", "--prefer-binary", "-c", str(constraints_file)] + extra_index_args + pinned_stack)

    # Install VoiceFixer with --no-deps to prevent streamlit bloat
    print("  [VOICEFIXER] Installing VoiceFixer package (--no-deps)...")
    run_cmd([str(venv_python), "-m", "pip", "install", "--no-cache-dir", "--no-deps", "voicefixer>=0.1.3"])

    # Install Inworld Voice Isolator (https://github.com/inworld-ai/voice-isolator) with --no-deps
    # All runtime dependencies (torch==2.2.2, torchaudio==2.2.2, numpy==1.26.4, soundfile, safetensors==0.4.3, huggingface-hub)
    # are already pinned above, so --no-deps guarantees zero transitive upgrades or breakage of existing neural networks.
    # Note: optional CUDA-only [fast] extra (mamba-ssm / causal-conv1d) is intentionally omitted for portable cross-platform builds.
    print("  [INWORLD] Installing inworld-voice-isolation (--no-deps, pure PyTorch fallback)...")
    try:
        run_cmd([str(venv_python), "-m", "pip", "install", "--no-cache-dir", "--prefer-binary", "--no-deps", "inworld-voice-isolation"])
        print("  [INWORLD] inworld-voice-isolation installed successfully without modifying core pins.")
    except Exception as inworld_err:
        print(f"  [WARN] inworld-voice-isolation install warning: {inworld_err}. Runtime will attempt on-demand installation if needed.")

    # Install Aeneas Forced Alignment package in a dedicated isolated step
    # AENEAS_WITH_CEW=False disables compilation of optional cew C-extensions that fail on Windows MSVC without espeak.lib
    print("  [AENEAS] Installing Aeneas forced alignment package (AENEAS_WITH_CEW=False)...")
    aeneas_env = {"AENEAS_WITH_CEW": "False"}
    try:
        run_cmd([
            str(venv_python), "-m", "pip", "install",
            "--no-cache-dir",
            "--prefer-binary",
            "-c", str(constraints_file),
            "aeneas>=1.7.3"
        ], env=aeneas_env)
        print("  [AENEAS] Aeneas installed successfully.")
    except Exception as aeneas_err:
        print(f"  [WARN] Standard Aeneas installation failed: {aeneas_err}. Retrying with --no-deps...")
        try:
            run_cmd([
                str(venv_python), "-m", "pip", "install",
                "--no-cache-dir",
                "--prefer-binary",
                "--no-deps",
                "aeneas>=1.7.3"
            ], env=aeneas_env)
            print("  [AENEAS] Aeneas installed successfully with --no-deps.")
        except Exception as aeneas_err2:
            print(f"  [WARN] Aeneas could not be installed: {aeneas_err2}. AutoTimingService will fallback to Whisper auto-timing.")

    # Install local Acting, Diction, Stress & Persona QA dependencies locked to Torch 2.2.2 + NumPy 1.26.4
    print("  [QA-ACTING] Installing local QA Acting stack (transformers, ruaccent, speechbrain)...")
    qa_acting_stack = [
        "transformers==4.40.0",
        "ruaccent>=1.5.7,<1.7.0",
        "speechbrain==1.0.2",
        "sentencepiece>=0.1.99",
        "python-crfsuite>=0.9.9",
    ]
    try:
        run_cmd([
            str(venv_python), "-m", "pip", "install",
            "--no-cache-dir",
            "--prefer-binary",
            "-c", str(constraints_file)
        ] + extra_index_args + qa_acting_stack)
        print("  [QA-ACTING] Local QA Acting stack installed successfully.")
    except Exception as qa_err:
        print(f"  [WARN] QA Acting stack install warning: {qa_err}")

    # System Dependencies for Aeneas Forced Alignment (espeak / espeak-ng)
    print("\n[STEP 4.1] Checking system dependencies for Aeneas (espeak / espeak-ng / ffmpeg)...")
    try:
        is_ci_env = str(os.environ.get("CI", "")).lower() in ("1", "true", "yes") or str(os.environ.get("GITHUB_ACTIONS", "")).lower() in ("1", "true", "yes")
        has_espeak = bool(shutil.which("espeak-ng") or shutil.which("espeak"))
        has_ffmpeg = bool(shutil.which("ffmpeg"))
        if skip_system_deps or (is_ci_env and not install_dir) or (has_espeak and has_ffmpeg):
            print("  [INFO] System dependencies already available or skipped (portable CI build bundles FFmpeg separately).")
        elif is_linux:
            sudo_prefix = ["sudo", "-n"] if (hasattr(os, "geteuid") and os.geteuid() != 0 and shutil.which("sudo")) else []
            run_cmd(sudo_prefix + ["apt-get", "update"], check=False)
            missing_linux = []
            if not has_espeak:
                missing_linux.extend(["espeak", "espeak-ng"])
            if not has_ffmpeg:
                missing_linux.append("ffmpeg")
            if missing_linux:
                run_cmd(sudo_prefix + ["apt-get", "install", "-y", "--no-install-recommends"] + missing_linux, check=False)
        elif is_mac:
            missing_mac = []
            if not has_espeak:
                missing_mac.append("espeak")
            if not has_ffmpeg:
                missing_mac.append("ffmpeg")
            if missing_mac:
                brew_env = {
                    "HOMEBREW_NO_AUTO_UPDATE": "1",
                    "HOMEBREW_NO_INSTALL_UPGRADE": "1",
                    "HOMEBREW_NO_INSTALL_CLEANUP": "1",
                }
                run_cmd(["brew", "install"] + missing_mac, env=brew_env, check=False)
        elif is_win:
            print("  [INFO] Windows: Ensure eSpeak / eSpeak-NG binary is available in PATH or ai_env.")
    except Exception as espeak_err:
        print(f"  [WARN] System package check skipped: {espeak_err}")

    # Re-enforce numpy 1.26.4, torch 2.2.2 and torchaudio 2.2.2 strictly to prevent any transitive override
    if legacy_cpu and is_linux and not is_arm64:
        print("  [LEGACY-CPU] Building NumPy 1.26.4 from source with baseline x86-64 (SSE2) for older CPUs/VMs...")
        try:
            run_cmd([
                str(venv_python), "-m", "pip", "install",
                "--no-cache-dir", "--force-reinstall", "--no-deps",
                "--no-binary", "numpy",
                "--config-settings=setup-args=-Dcpu-baseline=min",
                "--config-settings=setup-args=-Dcpu-dispatch=max",
                "numpy==1.26.4"
            ])
        except Exception as np_err:
            print(f"  [WARN] Legacy-CPU source build for NumPy failed ({np_err}). Falling back to pinned binary wheel numpy==1.26.4.")
            run_cmd([str(venv_python), "-m", "pip", "install", "--no-cache-dir", "--force-reinstall", "--no-deps", "numpy==1.26.4"])
    else:
        print("  [STRICT] Re-enforcing NumPy 1.26.4 and TorchAudio 2.2.2 pinning...")
        run_cmd([str(venv_python), "-m", "pip", "install", "--no-cache-dir", "--force-reinstall", "--no-deps", "numpy==1.26.4"])
    if is_cpu_build or (is_cuda_build and torch_index_url):
        run_cmd([str(venv_python), "-m", "pip", "install", "--no-cache-dir", "--no-deps", "--index-url", torch_index_url, torch_pkg, torchaudio_pkg])
    else:
        run_cmd([str(venv_python), "-m", "pip", "install", "--no-cache-dir", "--no-deps", torch_pkg, torchaudio_pkg])

    # Install automatic legacy CPU ISA guard (sitecustomize.py) for pre-AVX2 CPUs (e.g. Ivy Bridge i5-3550/3570)
    install_legacy_cpu_sitecustomize(env_dir)

    # Robustly patch df/io.py and df/utils.py to prevent torchaudio deprecation and cache path issues
    for df_io_path in env_dir.rglob("io.py"):
        if df_io_path.parent.name == "df":
            try:
                code = df_io_path.read_text(encoding="utf-8")
                old_audio_meta = "from torchaudio.backend.common import AudioMetaData"
                new_audio_meta = (
                    "try:\n"
                    "    from torchaudio.backend.common import AudioMetaData\n"
                    "except (ImportError, AttributeError, ModuleNotFoundError):\n"
                    "    try:\n"
                    "        from torchaudio import AudioMetaData\n"
                    "    except (ImportError, AttributeError, ModuleNotFoundError):\n"
                    "        from typing import NamedTuple\n"
                    "        class AudioMetaData(NamedTuple):\n"
                    "            sample_rate: int = 48000\n"
                    "            num_frames: int = 0\n"
                    "            num_channels: int = 1\n"
                    "            bits_per_sample: int = 16\n"
                    "            encoding: str = 'PCM_S'\n"
                )
                if old_audio_meta in code:
                    code = code.replace(old_audio_meta, new_audio_meta)
                elif "AudioMetaData" in code and "NamedTuple" not in code:
                    code = new_audio_meta + "\n" + code

                # Replace the entire resample try-except block cleanly so indentation is 100% valid
                safe_resample_block = (
                    "try:\n"
                    "    from torchaudio.functional import resample as ta_resample\n"
                    "except Exception:\n"
                    "    try:\n"
                    "        from torchaudio.compliance.kaldi import resample_waveform as ta_resample\n"
                    "    except Exception:\n"
                    "        def ta_resample(waveform, orig_sr, new_sr, **kwargs):\n"
                    "            import torchaudio.functional as taf\n"
                    "            return taf.resample(waveform, orig_sr, new_sr)"
                )
                # First match standard or partially broken resample blocks
                resample_block_pattern = re.compile(
                    r"try:\s*\r?\n(?:[ \t]*from torchaudio\.functional import resample as ta_resample\s*\r?\n\s*except[^\r\n]*:\s*\r?\n)?[ \t]*from torchaudio\.compliance\.kaldi import resample_waveform as ta_resample[^\r\n]*",
                    re.MULTILINE
                )
                if resample_block_pattern.search(code):
                    code = resample_block_pattern.sub(safe_resample_block, code)
                elif "resample_waveform as ta_resample" in code:
                    code = re.sub(
                        r"(?:try:\s*\r?\n)?[ \t]*from torchaudio\.compliance\.kaldi import resample_waveform as ta_resample[^\r\n]*",
                        safe_resample_block,
                        code
                    )

                # Validate syntax with compile before writing to disk
                compile(code, str(df_io_path), "exec")
                df_io_path.write_text(code, encoding="utf-8")
                print(f"  [PATCH] {df_io_path} patched for torchaudio AudioMetaData compatibility.")
            except Exception as patch_e:
                print(f"  [WARN] Failed to patch {df_io_path}: {patch_e}")

    for df_utils_path in env_dir.rglob("utils.py"):
        if df_utils_path.parent.name == "df":
            try:
                code = df_utils_path.read_text(encoding="utf-8")
                if 'def get_cache_dir():' in code and 'DEEPFILTERNET_CACHE' not in code:
                    code = code.replace(
                        'def get_cache_dir():',
                        'def get_cache_dir():\n'
                        '    if os.environ.get("DEEPFILTERNET_CACHE"):\n'
                        '        return os.environ["DEEPFILTERNET_CACHE"]'
                    )
                    df_utils_path.write_text(code, encoding="utf-8")
                    print(f"  [PATCH] {df_utils_path} patched for DEEPFILTERNET_CACHE support.")
            except Exception as patch_e:
                print(f"  [WARN] Failed to patch {df_utils_path}: {patch_e}")

    # On Linux, strip executable stack flag (PT_GNU_STACK PF_X) from shared objects (e.g. onnxruntime)
    # so glibc 2.41+ / Linux 6.11+ does not reject dlopen with 'cannot enable executable stack'
    if is_linux:
        print("\n[STEP 4.2] Sanitizing ELF PT_GNU_STACK flags on Linux shared libraries...")
        clear_linux_elf_execstack(env_dir)

    # Verify PyTorch / TorchAudio / NumPy integrity inside venv
    print("\n[STEP 5] Verifying environment integrity and imports inside venv...")
    verify_script_path = build_temp_dir / "verify_env.py"
    verify_script_content = """import sys
import traceback
import warnings

# Ensure immediate line-buffered stdout/stderr output in CI
if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(line_buffering=True)
        sys.stderr.reconfigure(line_buffering=True)
    except Exception:
        pass

print(f"  [VERIFY] Python executable: {sys.executable}", flush=True)
print(f"  [VERIFY] Python version: {sys.version}", flush=True)

try:
    import numpy as np
    print(f"  [VERIFY OK] NumPy: {np.__version__}", flush=True)
    assert np.__version__.startswith("1.26"), f"CRITICAL: Expected NumPy 1.26.x, got {np.__version__}"
except Exception as e:
    print(f"  [VERIFY FAILED] NumPy: {e}", flush=True)
    traceback.print_exc()
    sys.exit(1)

try:
    import torch
    print(f"  [VERIFY OK] PyTorch: {torch.__version__}", flush=True)
    import torch.cuda
    _ = torch.cuda.is_available()
    print(f"  [VERIFY OK] torch.cuda is available check: {_}", flush=True)
except Exception as e:
    print(f"  [VERIFY FAILED] PyTorch: {e}", flush=True)
    traceback.print_exc()
    sys.exit(1)

try:
    import torchaudio
    print(f"  [VERIFY OK] TorchAudio: {torchaudio.__version__}", flush=True)
    import torchaudio.functional
    import torchaudio.compliance
    print("  [VERIFY OK] torchaudio.compliance & torchaudio.functional imports succeeded.", flush=True)
except Exception as e:
    print(f"  [VERIFY FAILED] TorchAudio: {e}", flush=True)
    traceback.print_exc()
    sys.exit(1)

try:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        import df
    print("  [VERIFY OK] DeepFilterNet (df) import succeeded.", flush=True)
except Exception as e:
    print(f"  [VERIFY FAILED] DeepFilterNet: {e}", flush=True)
    traceback.print_exc()
    sys.exit(1)

try:
    import demucs.pretrained
    print("  [VERIFY OK] Demucs import succeeded.", flush=True)
except Exception as e:
    print(f"  [VERIFY FAILED] Demucs: {e}", flush=True)
    traceback.print_exc()
    sys.exit(1)

try:
    import soundfile
    print(f"  [VERIFY OK] SoundFile: {soundfile.__version__}", flush=True)
except Exception as e:
    print(f"  [VERIFY FAILED] SoundFile: {e}", flush=True)
    traceback.print_exc()
    sys.exit(1)

import subprocess
try:
    pb_res = subprocess.run([sys.executable, "-c", "import pedalboard; print(pedalboard.__version__)"], capture_output=True, text=True, timeout=10)
    if pb_res.returncode == 0:
        print(f"  [VERIFY OK] Pedalboard: {pb_res.stdout.strip()}", flush=True)
    else:
        print(f"  [VERIFY WARN] Pedalboard CPU instruction check skipped or unsupported on host (exit code {pb_res.returncode})", flush=True)
except Exception as e:
    print(f"  [VERIFY WARN] Pedalboard check exception: {e}", flush=True)

try:
    print("Importing numba...", flush=True); import numba
    print("Importing librosa...", flush=True); import librosa
    print("Importing scipy...", flush=True); import scipy
    print("Importing onnxruntime...", flush=True); import onnxruntime
    print(f"  [VERIFY OK] Numba ({numba.__version__}), Librosa ({librosa.__version__}), SciPy ({scipy.__version__}), ONNXRuntime ({onnxruntime.__version__})", flush=True)
except Exception as e:
    print(f"  [VERIFY FAILED] DSP / Audio Stack: {e}", flush=True)
    traceback.print_exc()
    sys.exit(1)

try:
    import voicefixer
    print("  [VERIFY OK] VoiceFixer import succeeded.", flush=True)
except Exception as e:
    print(f"  [VERIFY WARN] VoiceFixer check: {e}", flush=True)

try:
    import safetensors
    print(f"  [VERIFY OK] Safetensors: {safetensors.__version__}", flush=True)
except Exception as e:
    print(f"  [VERIFY WARN] Safetensors check: {e}", flush=True)

try:
    from inworld import voice_isolation
    print("  [VERIFY OK] Inworld Voice Isolator (inworld.voice_isolation) import succeeded.", flush=True)
except Exception as e:
    print(f"  [VERIFY WARN] Inworld Voice Isolator check: {e}", flush=True)

try:
    import transformers
    import speechbrain
    import ruaccent
    print(f"  [VERIFY OK] Acting QA stack: transformers {transformers.__version__}, speechbrain {speechbrain.__version__}", flush=True)
except Exception as e:
    print(f"  [VERIFY WARN] Acting QA stack check: {e}", flush=True)

print("  [VERIFY COMPLETE] All required neural audio processing modules verified successfully!", flush=True)
"""
    verify_script_path.write_text(verify_script_content, encoding="utf-8")
    run_cmd([str(venv_python), str(verify_script_path)])
    if verify_script_path.exists():
        try:
            os.remove(verify_script_path)
        except Exception:
            pass

    # 6. Preload base models for offline operation
    print("\n[STEP 6] Preloading AI base models for offline operation (DeepFilterNet3, Demucs htdemucs)...")
    models_dir = build_temp_dir / "models"
    torch_models_dir = models_dir / "torch"
    hf_models_dir = models_dir / "huggingface"
    df_models_dir = models_dir / "deepfilternet"
    
    torch_models_dir.mkdir(parents=True, exist_ok=True)
    hf_models_dir.mkdir(parents=True, exist_ok=True)
    df_models_dir.mkdir(parents=True, exist_ok=True)

    preload_script = f"""
import os
import sys

os.environ["TORCH_HOME"] = r"{torch_models_dir}"
os.environ["HF_HOME"] = r"{hf_models_dir}"
os.environ["DEEPFILTERNET_CACHE"] = r"{df_models_dir}"

print("  -> Preloading DeepFilterNet3 weights...")
try:
    import df
    from df.enhance import init_df
    model, df_state, _ = init_df("DeepFilterNet3", log_level="none")
    print("  [OK] DeepFilterNet3 model preloaded.")
except Exception as e:
    print(f"  [WARN] DeepFilterNet3 preload warning: {{e}}")

print("  -> Preloading Demucs base model (htdemucs)...")
try:
    import demucs.pretrained
    model = demucs.pretrained.get_model('htdemucs')
    print("  [OK] Demucs htdemucs model preloaded.")
except Exception as e:
    print(f"  [WARN] Demucs preload warning: {{e}}")
"""
    preload_py_file = build_temp_dir / "preload_models.py"
    preload_py_file.write_text(preload_script, encoding="utf-8")

    preload_env = {
        "TORCH_HOME": str(torch_models_dir),
        "HF_HOME": str(hf_models_dir),
        "DEEPFILTERNET_CACHE": str(df_models_dir)
    }
    
    run_cmd([str(venv_python), str(preload_py_file)], env=preload_env, check=False)
    if preload_py_file.exists():
        try:
            os.remove(preload_py_file)
        except Exception:
            pass

    # Copy user cache checkpoints to build_temp_ai_env/models if created in default home cache
    user_home = Path.home()
    default_torch_checkpoints = user_home / ".cache" / "torch" / "hub" / "checkpoints"
    if default_torch_checkpoints.exists():
        target_ckpt = torch_models_dir / "hub" / "checkpoints"
        target_ckpt.mkdir(parents=True, exist_ok=True)
        for f in default_torch_checkpoints.glob("*"):
            if f.is_file():
                try:
                    shutil.copy2(f, target_ckpt / f.name)
                    print(f"  [PORTABLE] Bundled preloaded checkpoint: {f.name}")
                except Exception:
                    pass

    # Check all possible DeepFilterNet cache directories across platforms
    possible_df_caches = [
        user_home / ".cache" / "DeepFilterNet",
        user_home / ".cache" / "deepfilternet",
        user_home / "AppData" / "Local" / "DeepFilterNet",
        user_home / "AppData" / "Local" / "deepfilternet"
    ]
    for df_cache in possible_df_caches:
        if df_cache.exists():
            for f in df_cache.glob("*"):
                try:
                    if f.is_dir():
                        shutil.copytree(f, df_models_dir / f.name, dirs_exist_ok=True)
                    else:
                        shutil.copy2(f, df_models_dir / f.name)
                    print(f"  [PORTABLE] Bundled preloaded DeepFilterNet model: {f.name}")
                except Exception:
                    pass

    # Bundle VoiceFixer models if present in user cache or uvr directories
    vf_models_dir = models_dir / "voicefixer"
    vf_models_dir.mkdir(parents=True, exist_ok=True)
    possible_vf_caches = [
        user_home / ".cache" / "voicefixer",
        user_home / "AppData" / "Roaming" / "anime-dub-manager" / "models" / "uvr",
        user_home / ".config" / "anime-dub-manager" / "models" / "uvr"
    ]
    for vf_cache in possible_vf_caches:
        if vf_cache.exists():
            for f in vf_cache.rglob("*"):
                if f.is_file() and f.name in ["vf.ckpt", "model.ckpt-1490000_trimed.pt"]:
                    try:
                        shutil.copy2(f, vf_models_dir / f.name)
                        print(f"  [PORTABLE] Bundled preloaded VoiceFixer model: {f.name}")
                    except Exception:
                        pass

    # 7. Copy base Python binaries & stdlib for portable execution
    print("\n[STEP 7] Bundling portable Python base binaries and standard library...")
    if is_win:
        base_dir = Path(sys.base_prefix)
        # 1. Copy base DLLs and python.exe into env_dir and Scripts/
        for item in base_dir.iterdir():
            if item.is_file() and item.suffix.lower() in [".dll", ".exe"]:
                try:
                    shutil.copy2(item, env_dir / item.name)
                    shutil.copy2(item, env_dir / "Scripts" / item.name)
                except Exception:
                    pass

        # 2. Copy DLLs folder (_socket.pyd, _ctypes.pyd, _ssl.pyd, etc.)
        dlls_src = base_dir / "DLLs"
        if dlls_src.exists():
            shutil.copytree(dlls_src, env_dir / "DLLs", dirs_exist_ok=True)
            print("  [PORTABLE] Copied DLLs/ folder (standard C-extensions)")

        # 3. Copy Lib/ standard library (encodings, os, json, etc.)
        lib_src = base_dir / "Lib"
        lib_dst = env_dir / "Lib"
        lib_dst.mkdir(parents=True, exist_ok=True)
        if lib_src.exists():
            for item in lib_src.iterdir():
                if item.name.lower() == "site-packages":
                    continue
                dst_item = lib_dst / item.name
                if item.is_dir():
                    shutil.copytree(item, dst_item, dirs_exist_ok=True)
                else:
                    shutil.copy2(item, dst_item)
            print("  [PORTABLE] Copied Lib/ standard library (encodings, os, json, etc.)")

        # 4. Set self-contained pyvenv.cfg
        cfg_path = env_dir / "pyvenv.cfg"
        try:
            cfg_path.write_text("home = .\ninclude-system-site-packages = false\nversion = 3.10.11\napplocal = true\n", encoding="utf-8")
        except Exception:
            pass

    if is_linux or is_mac:
        base_dir = Path(sys.base_prefix)
        py_ver = f"python3.{sys.version_info.minor}"
        base_lib = base_dir / "lib" / py_ver
        target_lib = env_dir / "lib" / py_ver
        target_lib.mkdir(parents=True, exist_ok=True)
        if base_lib.exists():
            for item in base_lib.iterdir():
                if item.name.lower() == "site-packages":
                    continue
                dst_item = target_lib / item.name
                if not dst_item.exists():
                    if item.is_dir():
                        shutil.copytree(item, dst_item, dirs_exist_ok=True)
                    else:
                        shutil.copy2(item, dst_item)
            print(f"  [PORTABLE] Copied Unix standard library to {target_lib}")

        # Copy libpython*.so / libpython*.dylib shared libraries for self-contained runtime
        base_parent_lib = base_dir / "lib"
        target_parent_lib = env_dir / "lib"
        if base_parent_lib.exists():
            for so_pattern in ["libpython*.so*", "libpython*.dylib*"]:
                for so_file in base_parent_lib.glob(so_pattern):
                    try:
                        dst_so = target_parent_lib / so_file.name
                        if not dst_so.exists():
                            shutil.copy2(so_file, dst_so)
                            print(f"  [PORTABLE] Bundled Unix shared library: {so_file.name}")
                    except Exception:
                        pass

        # Ensure real python executables (replace broken symlinks created by venv)
        bin_dir = env_dir / "bin"
        base_bin = base_dir / "bin"
        for py_name in ["python", "python3", f"python3.{sys.version_info.minor}"]:
            venv_bin_file = bin_dir / py_name
            base_bin_file = base_bin / py_name
            if base_bin_file.exists():
                try:
                    if venv_bin_file.is_symlink() or not venv_bin_file.exists():
                        if venv_bin_file.is_symlink() or venv_bin_file.exists():
                            venv_bin_file.unlink()
                        shutil.copy2(base_bin_file, venv_bin_file)
                        os.chmod(venv_bin_file, 0o755)
                        print(f"  [PORTABLE] Bundled standalone python binary: {venv_bin_file.name}")
                except Exception as bin_e:
                    print(f"  [WARN] Could not copy standalone binary {py_name}: {bin_e}")

        # Set portable pyvenv.cfg for Unix
        cfg_path = env_dir / "pyvenv.cfg"
        try:
            cfg_path.write_text(f"home = bin\ninclude-system-site-packages = false\nversion = {platform.python_version()}\n", encoding="utf-8")
        except Exception:
            pass

    # 8. Copy sidecars into environment bundle for self-containment
    print("\n[STEP 8] Bundling audio_ai_processor and qa_acting_analyzer sidecar scripts...")
    sidecar_dst_dir = build_temp_dir / "sidecars"
    sidecar_dst_dir.mkdir(parents=True, exist_ok=True)
    for sc_name in ("audio_ai_processor.py", "qa_acting_analyzer.py"):
        sidecar_src = root_dir / "electron" / "sidecars" / sc_name
        if sidecar_src.exists():
            shutil.copy2(sidecar_src, sidecar_dst_dir / sc_name)
            print(f"  [OK] Copied {sc_name} to {sidecar_dst_dir}")

    # 8b. Setup Airwindows VST3 DSP Suite plugins bundle directory
    print("\n[STEP 8b] Setting up Airwindows VST3 DSP Suite plugins directory...")
    airwindows_base = build_temp_dir / "plugins" / "airwindows"
    airwindows_win = airwindows_base / "win64"
    airwindows_mac = airwindows_base / "mac"
    airwindows_linux = airwindows_base / "linux"
    
    airwindows_win.mkdir(parents=True, exist_ok=True)
    airwindows_mac.mkdir(parents=True, exist_ok=True)
    airwindows_linux.mkdir(parents=True, exist_ok=True)

    # Copy any locally available Airwindows VST3 files from repo or build sources
    local_plugins_src = root_dir / "plugins" / "airwindows"
    if local_plugins_src.exists():
        for plat in ["win64", "mac", "linux"]:
            src_plat = local_plugins_src / plat
            dst_plat = airwindows_base / plat
            if src_plat.exists():
                for item in src_plat.glob("*"):
                    try:
                        if item.is_dir():
                            shutil.copytree(item, dst_plat / item.name, dirs_exist_ok=True)
                        else:
                            shutil.copy2(item, dst_plat / item.name)
                        print(f"  [AIRWINDOWS] Bundled plugin: {plat}/{item.name}")
                    except Exception:
                        pass
    print(f"  [OK] Airwindows VST3 directory initialized at {airwindows_base}")

    # 9. Create portable launcher / environment marker
    def _compute_ai_env_deps_hash(repo_root: Path) -> str:
        hasher = hashlib.sha256()
        for rel in ("scripts/build-ai-env.py", "requirements-ai.txt"):
            hasher.update(f"FILE:{rel}\n".encode("utf-8"))
            fpath = repo_root / rel
            if fpath.exists():
                text = fpath.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n")
                hasher.update(text.encode("utf-8"))
            else:
                hasher.update(b"MISSING")
            hasher.update(b"\n")
        return hasher.hexdigest()

    ai_env_deps_hash = os.environ.get("ADM_AI_ENV_HASH") or _compute_ai_env_deps_hash(root_dir)
    env_info_payload = {
        "platform": tag,
        "python_version": platform.python_version(),
        "numpy_version": "1.26.4",
        "aiEnvDepsHash": ai_env_deps_hash,
        "builtAt": datetime.now(timezone.utc).isoformat(),
        "deepfilternet": True,
        "demucs": True,
        "inworld_voice_isolator": True,
        "pedalboard_version": "0.9.26",
        "legacy_cpu_compatible": True,
        "min_cpu_isa": "sse2" if (legacy_cpu and not is_arm64) else ("avx" if not is_arm64 else "arm64"),
    }
    if is_cuda_build and cuda_spec:
        env_info_payload.update({
            "cuda": True,
            "cuda_variant": cuda_spec["variant"],
            "cuda_version": cuda_spec["cuda_version"],
            "torch_version": cuda_spec["torch_pkg"].split("==", 1)[1],
            "torchaudio_version": cuda_spec["torchaudio_pkg"].split("==", 1)[1],
            "supported_archs": cuda_spec["supported_archs"],
            "min_compute_capability": cuda_spec["min_compute_capability"],
            "pascal_compatible": True,
        })
    version_info_path = build_temp_dir / "env_info.json"
    with open(version_info_path, "w", encoding="utf-8") as f:
        f.write(json.dumps(env_info_payload, indent=2) + "\n")
    print(f"  [OK] env_info.json written (aiEnvDepsHash={ai_env_deps_hash[:12]}...)")

    # 10. Prune bloat
    prune_unneeded_files(build_temp_dir, strip_cuda=(use_cpu_wheels and (is_win or is_linux)))

    if is_linux:
        clear_linux_elf_execstack(build_temp_dir)

    # 10.1 Post-pruning verification: Ensure PyTorch, CUDA module stub, DeepFilterNet and Demucs are fully intact!
    print("\n[STEP 8.5] Post-pruning integrity verification inside runtime...")
    post_verify_code = """
import sys
import traceback
import subprocess
try:
    import numpy as np
    assert np.__version__.startswith("1.26"), f"NumPy version mismatch: {np.__version__}"
    import torch
    # Verify torch.cuda submodule is present and callable
    import torch.cuda
    _ = torch.cuda.is_available()
    import torchaudio
    import df
    import demucs
    import numba
    import librosa
    import soundfile
    import scipy
    import onnxruntime
    import safetensors
    try:
        from inworld import voice_isolation
        inworld_status = "OK"
    except Exception as iw_e:
        inworld_status = f"WARN ({iw_e})"
    
    pb_ver = "unsupported on host"
    try:
        pb_res = subprocess.run([sys.executable, "-c", "import pedalboard; print(pedalboard.__version__)"], capture_output=True, text=True)
        if pb_res.returncode == 0:
            pb_ver = pb_res.stdout.strip()
    except Exception:
        pass

    qa_qa_status = "OK"
    try:
        import transformers
        import speechbrain
        import ruaccent
    except Exception as qa_e:
        qa_qa_status = f"WARN ({qa_e})"

    print(f"  [POST-PRUNE OK] All core packages intact: NumPy {np.__version__}, PyTorch {torch.__version__}, TorchAudio {torchaudio.__version__}, Safetensors {safetensors.__version__}, Inworld {inworld_status}, QA_Acting {qa_qa_status}, Pedalboard {pb_ver}, Numba {numba.__version__}")
except Exception as e:
    sys.stderr.write(f"  [POST-PRUNE ERROR] Crucial AI package was damaged by cleanup: {e}\\n")
    traceback.print_exc()
    sys.exit(1)
"""
    post_py_file = build_temp_dir / "post_verify.py"
    post_py_file.write_text(post_verify_code, encoding="utf-8")
    run_cmd([str(venv_python), str(post_py_file)], check=True)
    if post_py_file.exists():
        try: os.remove(post_py_file)
        except Exception: pass

    # 11. Install directly to directory (Docker/Server) and/or package zip archives
    if install_dir:
        dest_dir = Path(install_dir).resolve()
        print(f"\n[STEP 9a] Installing AI_env directly to '{dest_dir}'...")
        if dest_dir.exists():
            shutil.rmtree(dest_dir, ignore_errors=True)
        dest_dir.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(build_temp_dir, dest_dir, dirs_exist_ok=True, symlinks=False)
        if is_linux or is_mac:
            for py_bin in (dest_dir / "python_env" / "bin").glob("python*"):
                try:
                    os.chmod(py_bin, 0o755)
                except Exception:
                    pass
        print(f"  [INSTALL OK] AI_env installed directly to: {dest_dir}")

    if not skip_zip:
        print("\n[STEP 9b] Archiving AI_env bundle with maximum compression...")
        if is_cuda_build and cuda_spec:
            primary_zip_name = f"ai_env_{cuda_spec['full_asset_infix']}_{tag}.zip"
            primary_zip_path = out_dir / primary_zip_name
            make_zip(
                str(build_temp_dir),
                str(primary_zip_path),
                root_folder_name="ai_env",
                compresslevel=6,
                allow_split=True,
                max_part_bytes=1900 * 1024 * 1024,
            )
        else:
            primary_zip_name = f"ai_env_{tag}.zip"
            primary_zip_path = out_dir / primary_zip_name
            make_zip(str(build_temp_dir), str(primary_zip_path), root_folder_name="ai_env")

            # If windows, also produce generic ai_env.zip for backward compatibility
            if "windows" in tag:
                compat_zip_path = out_dir / "ai_env.zip"
                shutil.copyfile(primary_zip_path, compat_zip_path)
                print(f"  [OK] Created backward-compatible alias: {compat_zip_path}")

        print("\n[SUCCESS] Portable AI_env build completed successfully!")
        print(f"  Primary Archive: {primary_zip_path}")
    else:
        shutil.rmtree(build_temp_dir, ignore_errors=True)
        print("\n[SUCCESS] Direct AI_env build completed (--skip-zip enabled)!")


def build_cuda_addon(output_dir="out", custom_tag=None, cuda_variant="default"):
    """
    Builds a standalone NVIDIA CUDA GPU acceleration addon archive:
      - default (cu121): ai_env_cuda_<tag>.zip (PyTorch 2.2.2+cu121, driver >= 530 Linux / 527 Win)
      - pascal  (cu118): ai_env_cuda_pascal_<tag>.zip (PyTorch 2.2.2+cu118, Pascal sm_60/sm_61 P104-100 & older drivers)
    When extracted onto the base CPU AI_env, it upgrades the environment to full GPU acceleration.
    """
    root_dir = Path(__file__).resolve().parent.parent
    tag = custom_tag or get_platform_tag()
    is_win = "windows" in tag or platform.system().lower() == "windows"
    is_linux = "linux" in tag or platform.system().lower() == "linux"
    
    if not (is_win or is_linux):
        print(f"[INFO] CUDA addon is not applicable for {tag} (macOS uses Metal / MPS). Skipping.")
        return

    cuda_spec = resolve_cuda_variant(cuda_variant)
    variant_key = cuda_spec["variant"]
    cuda_ver = cuda_spec["cuda_version"]
    wheel_tag = cuda_spec["wheel_tag"]
    torch_pkg = cuda_spec["torch_pkg"]
    torchaudio_pkg = cuda_spec["torchaudio_pkg"]
    index_url = cuda_spec["index_url"]
    asset_infix = cuda_spec["asset_infix"]

    out_dir = root_dir / output_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    build_temp_cuda = root_dir / f"build_temp_ai_env_{asset_infix}"
    env_dir = build_temp_cuda / "python_env"
    
    if build_temp_cuda.exists():
        shutil.rmtree(build_temp_cuda, ignore_errors=True)
    build_temp_cuda.mkdir(parents=True, exist_ok=True)

    print("=" * 60)
    print(f"[CUDA ADDON] Building standalone CUDA {cuda_ver} ({variant_key} / {wheel_tag}) addon for: {tag}")
    print(f"[PATH] Output Directory: {out_dir}")
    print("=" * 60)

    # 1. Create temporary venv
    print("\n[STEP 1] Creating temporary virtual environment for CUDA packages...")
    run_cmd([sys.executable, "-m", "venv", "--copies", str(env_dir)])
    venv_python = (env_dir / "Scripts" / "python.exe") if is_win else (env_dir / "bin" / "python")
    
    # 2. Upgrade pip
    print("\n[STEP 2] Upgrading pip, setuptools, wheel...")
    run_cmd([
        str(venv_python), "-m", "pip", "install", "--upgrade",
        "pip<25.0", "setuptools<70.0.0", "wheel<0.45.0", "packaging>=23.0,<24.0",
        "--no-cache-dir"
    ])

    # 3. Install matching CUDA PyTorch & TorchAudio
    print(f"\n[STEP 3] Installing {torch_pkg} & {torchaudio_pkg} from {index_url}...")
    constraints_file = build_temp_cuda / "constraints.txt"
    constraints_file.write_text(
        "numpy==1.26.4\n"
        "packaging>=23.0,<24.0\n",
        encoding="utf-8"
    )

    run_cmd([
        str(venv_python), "-m", "pip", "install",
        "--no-cache-dir",
        "--index-url", index_url,
        "--extra-index-url", "https://pypi.org/simple",
        "-c", str(constraints_file),
        torch_pkg,
        torchaudio_pkg
    ])

    # 4. Verify import and compiled CUDA arch list inside temporary venv
    verify_cmd = [
        str(venv_python),
        "-c",
        (
            "import torch; import torchaudio; "
            "archs = torch.cuda.get_arch_list() if hasattr(torch.cuda, 'get_arch_list') else []; "
            "print(f'  [VERIFY OK] CUDA Addon Build: torch {torch.__version__}, torchaudio {torchaudio.__version__}, archs={archs}')"
        ),
    ]
    run_cmd(verify_cmd)

    # 5. Write addon metadata
    addon_info = {
        "platform": tag,
        "addon": "cuda",
        "cuda": True,
        "cuda_variant": variant_key,
        "cuda_version": cuda_ver,
        "wheel_tag": wheel_tag,
        "torch_version": torch_pkg.split("==", 1)[1],
        "torchaudio_version": torchaudio_pkg.split("==", 1)[1],
        "numpy_version": "1.26.4",
        "min_compute_capability": cuda_spec["min_compute_capability"],
        "supported_archs": cuda_spec["supported_archs"],
        "pascal_compatible": True,
        "legacy_cpu_compatible": True,
        "min_cpu_isa": "avx",
        "min_linux_driver": cuda_spec["min_linux_driver"],
        "min_windows_driver": cuda_spec["min_windows_driver"],
        "builtAt": datetime.now(timezone.utc).isoformat()
    }
    (build_temp_cuda / "cuda_addon_info.json").write_text(json.dumps(addon_info, indent=2) + "\n", encoding="utf-8")

    # Strip redundant base venv wrappers (Scripts/bin/include/pyvenv.cfg/pip/setuptools/wheel)
    # because the CUDA addon overlays strictly onto site-packages of an existing base AI_env.
    for redundant_sub in ["Scripts", "bin", "include", "Include", "share", "pyvenv.cfg", "lib64"]:
        p = env_dir / redundant_sub
        if p.exists():
            if p.is_dir() or p.is_symlink():
                shutil.rmtree(p, ignore_errors=True)
            else:
                try:
                    p.unlink()
                except OSError:
                    pass

    site_pkg_dirs = list(env_dir.glob("Lib/site-packages")) + list(env_dir.glob("lib/python*/site-packages"))
    for sp in site_pkg_dirs:
        for pattern in ["pip", "pip-*", "setuptools", "setuptools-*", "wheel", "wheel-*", "pkg_resources", "_distutils_hack", "distutils-precedence.pth"]:
            for match in sp.glob(pattern):
                if match.is_dir():
                    shutil.rmtree(match, ignore_errors=True)
                else:
                    try:
                        match.unlink()
                    except OSError:
                        pass

    # Overlay legacy CPU ISA guard so Pascal/legacy GPU rigs on pre-AVX2 CPUs auto-cap OpenBLAS/oneDNN/MKL/NumPy
    install_legacy_cpu_sitecustomize(env_dir)

    # Prune unneeded (.pyc, tests, docs) while strictly keeping CUDA libs!
    prune_unneeded_files(build_temp_cuda, strip_cuda=False)
    if is_linux:
        clear_linux_elf_execstack(build_temp_cuda)

    # 6. Archive standalone CUDA addon (automatically split into <1900MB parts if >1900MB)
    zip_name = f"ai_env_{asset_infix}_{tag}.zip"
    zip_path = out_dir / zip_name
    print(f"\n[STEP 4] Archiving CUDA Addon package ({variant_key}) to '{zip_path}'...")
    make_zip(
        str(build_temp_cuda),
        str(zip_path),
        root_folder_name="ai_env",
        compresslevel=6,
        allow_split=True,
        max_part_bytes=1900 * 1024 * 1024
    )
    print(f"\n[SUCCESS] CUDA Addon ({variant_key} / {wheel_tag}) created successfully: {zip_path} (or split .part* files)")
    shutil.rmtree(build_temp_cuda, ignore_errors=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Build portable AI_env for Anime Dub Manager")
    parser.add_argument("--out", "--out-dir", dest="out", default="out", help="Output directory for zipped packages")
    parser.add_argument("--tag", default=None, help="Custom platform tag (e.g. windows_x64, macos_arm64, macos_x64, linux_x64, linux_arm64)")
    parser.add_argument("--cuda", action="store_true", help="Build full environment with CUDA wheels")
    parser.add_argument("--cuda-addon", dest="cuda_addon", action="store_true", help="Build standalone NVIDIA CUDA GPU acceleration addon archive (ai_env_cuda_<tag>.zip or ai_env_cuda_pascal_<tag>.zip)")
    parser.add_argument(
        "--cuda-variant",
        dest="cuda_variant",
        default="default",
        choices=["default", "cu121", "pascal", "cu118"],
        help="CUDA wheel variant: 'default'/'cu121' (CUDA 12.1) or 'pascal'/'cu118' (CUDA 11.8 for Pascal P104-100 / sm_61 & older drivers)",
    )
    parser.add_argument("--install-dir", dest="install_dir", default=None, help="Install built AI_env directly to this directory (e.g. /opt/ai_env)")
    parser.add_argument("--skip-zip", dest="skip_zip", action="store_true", help="Skip zip archive creation (useful in Docker builds)")
    parser.add_argument("--skip-system-deps", dest="skip_system_deps", action="store_true", help="Skip apt-get/brew system dependency installation")
    parser.add_argument("--legacy-cpu", dest="legacy_cpu", action="store_true", help="Attempt building NumPy 1.26.4 with baseline SSE2 CPU optimizations for very old CPUs/VMs lacking SSE4.2/POPCNT")
    args = parser.parse_args()
    
    if args.cuda_addon:
        build_cuda_addon(
            output_dir=args.out,
            custom_tag=args.tag,
            cuda_variant=args.cuda_variant,
        )
    else:
        build_ai_env(
            output_dir=args.out,
            custom_tag=args.tag,
            use_cpu_wheels=not args.cuda,
            install_dir=args.install_dir,
            skip_zip=args.skip_zip,
            skip_system_deps=args.skip_system_deps,
            cuda_variant=args.cuda_variant,
            legacy_cpu=args.legacy_cpu,
        )
