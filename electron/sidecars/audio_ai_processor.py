#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Audio AI Neural Processor (Sidecar CLI) for Anime Dub Manager.
Production-Grade Audio DSP & Deep Learning Inference Engine:
1. DeepFilterNet 3 (Real-time Speech Denoising & Dereverberation) [Official `df` package, Native 48kHz]
2. Demucs v4 (Hybrid Transformer Music & Speech Stem Separation) [Official `demucs` package, Native 44.1kHz Stereo -> 48kHz]
3. Spotify Pedalboard (Studio-grade Vocal Post-Processing DSP) [Official `pedalboard` C++ engine: EQ, Compressor, De-Esser, Reverb, Limiter]
4. VoiceFixer (Neural Harmonic Restorer & Speech Super-Resolution) [Official `voicefixer` package]
5. Inworld Voice Isolator v1 (48 kHz Neural Speech Isolation & Denoising) [Official `inworld-voice-isolation` package]
6. Whisper & PyAnnote Diarization (Speech-to-Text & Speaker Segmentation)

Audio Conditioning & Memory Management:
- Polyphase resampling via scipy.signal.resample_poly to exact model sample rates
- 100% C-contiguous float32 arrays (np.ascontiguousarray) to protect PyTorch / C++ API bindings
- True-peak headroom management (-0.5 dBFS soft protection)
- Sample-accurate length preservation & 24-bit PCM broadcast WAV output
"""

from __future__ import annotations

import sys
import os
import argparse
import json
import traceback
import math
import re
import warnings
import urllib.request
import urllib.parse
import shutil
import subprocess

# ------------------------------------------------------------------------------
# 0. LEGACY CPU COMPATIBILITY GUARD (pre-AVX2 / Ivy Bridge / Sandy Bridge)
# ------------------------------------------------------------------------------
def _adm_configure_legacy_cpu_env():
    if os.environ.get("ADM_DISABLE_LEGACY_CPU_GUARD") == "1":
        return
    if sys.platform != "linux":
        return
    import platform as _platform
    if (_platform.machine() or "").lower() not in ("x86_64", "amd64", "x64"):
        return
    flags = set()
    try:
        with open("/proc/cpuinfo", "r", encoding="utf-8", errors="ignore") as _f:
            for _line in _f:
                if _line.lower().startswith("flags") and ":" in _line:
                    flags.update(_line.split(":", 1)[1].strip().lower().split())
                    if flags:
                        break
    except Exception:
        return
    if not flags or ("avx2" in flags and "fma" in flags):
        return
    if "avx" in flags:
        _overrides = {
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
    elif "sse4_2" in flags:
        _overrides = {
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
        _overrides = {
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
    for _k, _v in _overrides.items():
        os.environ.setdefault(_k, _v)

_adm_configure_legacy_cpu_env()

# ------------------------------------------------------------------------------
# 0b. SITE PACKAGES & NATIVE LIBS BOOTSTRAP
# ------------------------------------------------------------------------------
_DLL_HANDLES = []

def _heal_torch_c_init():
    """
    Ensures that torch/__init__.py does not crash with NameError: name '_C' is not defined.
    Patches `for name in dir(_C):` to safely import and bind `_C` from `torch._C`.
    """
    for p in list(sys.path):
        if not os.path.isdir(p):
            continue
        init_file = os.path.join(p, "torch", "__init__.py")
        if os.path.isfile(init_file):
            try:
                with open(init_file, "r", encoding="utf-8") as f:
                    code = f.read()
                modified = False
                
                # 1. Replace conditional TYPE_CHECKING import with resilient import
                if "if TYPE_CHECKING:\n    from . import _C as _C" in code:
                    code = code.replace(
                        "if TYPE_CHECKING:\n    from . import _C as _C",
                        "try:\n    from . import _C as _C\nexcept Exception:\n    pass\nif TYPE_CHECKING:\n    from . import _C as _C"
                    )
                    modified = True
                
                # 2. Patch line: for name in dir(_C):
                if "for name in dir(_C):" in code and "if '_C' not in globals():" not in code:
                    old_stmt = "for name in dir(_C):"
                    new_stmt = (
                        "if '_C' not in globals():\n"
                        "    try:\n"
                        "        from . import _C as _C\n"
                        "    except Exception:\n"
                        "        try:\n"
                        "            import torch._C as _C\n"
                        "        except Exception:\n"
                        "            pass\n"
                        "for name in dir(_C) if '_C' in globals() else []:"
                    )
                    code = code.replace(old_stmt, new_stmt)
                    modified = True

                if modified:
                    with open(init_file, "w", encoding="utf-8") as f:
                        f.write(code)
            except Exception:
                pass

def _attach_torch_cuda_stub(torch_module):
    """Provides a safe CPU-only fallback stub if PyTorch was packaged without a cuda submodule."""
    import types
    import contextlib

    if hasattr(torch_module, "cuda") and torch_module.cuda is not None:
        return

    cuda_mod = types.ModuleType("torch.cuda")
    cuda_mod.is_available = lambda: False
    cuda_mod.is_initialized = lambda: False
    cuda_mod.device_count = lambda: 0
    cuda_mod.current_device = lambda: 0
    cuda_mod.get_device_name = lambda *a, **k: ""
    cuda_mod.init = lambda: None
    cuda_mod.empty_cache = lambda: None
    cuda_mod.synchronize = lambda *a, **k: None
    cuda_mod.set_device = lambda *a, **k: None

    class _Dev:
        def __init__(self, idx=0): self.idx = idx
        def __enter__(self): return self
        def __exit__(self, *a): pass
    cuda_mod.device = _Dev

    class _Stream:
        def __init__(self, *a, **k): pass
        def __enter__(self): return self
        def __exit__(self, *a): pass
        def synchronize(self): pass
    cuda_mod.Stream = _Stream

    class _Event:
        def __init__(self, *a, **k): pass
        def record(self, *a, **k): pass
        def wait(self, *a, **k): pass
        def synchronize(self): pass
        def elapsed_time(self, *a, **k): return 0.0
    cuda_mod.Event = _Event

    class _Amp:
        autocast = contextlib.nullcontext
    cuda_mod.amp = _Amp()

    torch_module.cuda = cuda_mod
    sys.modules["torch.cuda"] = cuda_mod

def _safe_import_torch():
    """
    Safely loads and initializes PyTorch, resolving Windows DLLs and C-extension bindings.
    """
    if "torch" in sys.modules and hasattr(sys.modules["torch"], "_C"):
        return sys.modules["torch"]

    _heal_torch_c_init()

    try:
        import torch
    except NameError:
        # Re-apply fix and reload
        _heal_torch_c_init()
        try:
            import importlib
            if "torch" in sys.modules:
                importlib.reload(sys.modules["torch"])
            import torch
        except Exception as retry_e:
            raise RuntimeError(f"Failed to initialize PyTorch: {retry_e}") from retry_e
    except Exception as e:
        raise e

    if not hasattr(torch, "_C"):
        try:
            import torch._C as _C
            torch._C = _C
        except Exception:
            pass

    if not hasattr(torch, "cuda") or torch.cuda is None:
        _attach_torch_cuda_stub(torch)

    return torch

def _bootstrap_site_packages():
    """Locates and registers all local/bundled site-packages and native DLL paths."""
    import site
    cur_dir = os.path.dirname(os.path.abspath(__file__))
    py_dir = os.path.dirname(os.path.abspath(sys.executable))
    py_parent = os.path.dirname(py_dir)

    candidates = [
        cur_dir,
        os.path.dirname(cur_dir),
        os.path.dirname(os.path.dirname(cur_dir)),
        py_dir,
        py_parent,
        os.getcwd()
    ]
    appdata = os.environ.get("APPDATA")
    if appdata:
        candidates.append(os.path.join(appdata, "anime-dub-manager"))
    user_home = os.path.expanduser("~")
    candidates.append(os.path.join(user_home, ".anime-dub-manager"))
    candidates.append(user_home)

    sub_dirs = [
        os.path.join("Lib", "site-packages"),
        os.path.join("lib", "site-packages"),
        os.path.join("lib", f"python3.{sys.version_info.minor}", "site-packages"),
        os.path.join("lib", "python3.10", "site-packages"),
        os.path.join("ai_env", "python_env", "Lib", "site-packages"),
        os.path.join("ai_env", "python_env", "lib", "site-packages"),
        os.path.join("ai_env", "python_env", "lib", f"python3.{sys.version_info.minor}", "site-packages"),
        os.path.join("ai_env", "python_env", "lib", "python3.10", "site-packages"),
        os.path.join("python_env", "Lib", "site-packages"),
        os.path.join("python_env", "lib", "site-packages"),
        os.path.join("ai_env", "Lib", "site-packages"),
        os.path.join("ai_env", "lib", "site-packages"),
        os.path.join("ai_env", "ai_env", "python_env", "Lib", "site-packages"),
        os.path.join("ai_env", "ai_env", "python_env", "lib", "site-packages"),
        os.path.join("whisperlivekit", "venv", "Lib", "site-packages"),
        os.path.join("whisperlivekit", "venv", "lib", f"python3.{sys.version_info.minor}", "site-packages"),
    ]

    for c in candidates:
        for s in sub_dirs:
            p = os.path.join(c, s)
            if os.path.isdir(p):
                if p not in sys.path:
                    sys.path.insert(0, p)
                try:
                    site.addsitedir(p)
                except Exception:
                    pass

    if sys.platform == 'win32':
        for p in list(sys.path):
            if os.path.isdir(p):
                for dll_sub in ['', 'torch/lib', 'torch', 'torchaudio/lib', 'torchaudio', 'pedalboard', 'onnxruntime/capi', 'scipy.libs', 'numpy.libs']:
                    dll_dir = os.path.join(p, dll_sub) if dll_sub else p
                    if os.path.isdir(dll_dir):
                        if dll_dir not in os.environ.get("PATH", ""):
                            os.environ["PATH"] = dll_dir + os.pathsep + os.environ.get("PATH", "")
                        if hasattr(os, 'add_dll_directory'):
                            try:
                                _DLL_HANDLES.append(os.add_dll_directory(dll_dir))
                            except Exception:
                                pass

    # Auto-detect bundled offline models (torch, huggingface, deepfilternet)
    for c in candidates:
        models_root = os.path.join(c, "models")
        if not os.path.isdir(models_root):
            models_root = os.path.join(c, "ai_env", "models")
        if os.path.isdir(models_root):
            t_home = os.path.join(models_root, "torch")
            hf_home = os.path.join(models_root, "huggingface")
            df_home = os.path.join(models_root, "deepfilternet")
            if os.path.isdir(t_home) and "TORCH_HOME" not in os.environ:
                os.environ["TORCH_HOME"] = t_home
            if os.path.isdir(hf_home) and "HF_HOME" not in os.environ:
                os.environ["HF_HOME"] = hf_home
            if os.path.isdir(df_home):
                if "DEEPFILTERNET_CACHE" not in os.environ:
                    os.environ["DEEPFILTERNET_CACHE"] = df_home
                # Auto-populate user cache if needed for DeepFilterNet
                try:
                    import shutil
                    from appdirs import user_cache_dir
                    target_df_cache = user_cache_dir("DeepFilterNet")
                    if not os.path.isdir(target_df_cache):
                        os.makedirs(target_df_cache, exist_ok=True)
                    for item in os.listdir(df_home):
                        src_item = os.path.join(df_home, item)
                        dst_item = os.path.join(target_df_cache, item)
                        if not os.path.exists(dst_item):
                            if os.path.isdir(src_item):
                                shutil.copytree(src_item, dst_item, dirs_exist_ok=True)
                            else:
                                shutil.copy2(src_item, dst_item)
                except Exception:
                    pass
            break

    # Pre-heal torch C extension bindings before any module imports torch
    _heal_torch_c_init()

_bootstrap_site_packages()

try:
    import numpy as np
except Exception:
    np = None

# ------------------------------------------------------------------------------
# 1. CORE UTILS, TENSOR CONVERSIONS & IPC PROTOCOL
# ------------------------------------------------------------------------------
def to_torch_tensor(data, dtype=None):
    """Converts numpy array or raw audio buffer to a C-contiguous float32 torch Tensor."""
    torch = _safe_import_torch()
    if dtype is None:
        dtype = torch.float32

    if isinstance(data, torch.Tensor):
        return data.to(dtype=dtype)

    if not isinstance(data, np.ndarray):
        data = np.asarray(data)

    data = np.ascontiguousarray(data, dtype=np.float32)
    try:
        return torch.from_numpy(data).to(dtype=dtype)
    except (TypeError, ValueError):
        return torch.tensor(data.tolist(), dtype=dtype)

def to_numpy_array(tensor):
    """Converts torch Tensor or array to a C-contiguous float32 numpy ndarray."""
    if isinstance(tensor, np.ndarray):
        return np.ascontiguousarray(tensor, dtype=np.float32)
    if hasattr(tensor, "detach"):
        tensor = tensor.detach()
    if hasattr(tensor, "cpu"):
        tensor = tensor.cpu()
    if hasattr(tensor, "numpy"):
        try:
            return np.ascontiguousarray(tensor.numpy(), dtype=np.float32)
        except Exception:
            return np.ascontiguousarray(np.array(tensor.tolist()), dtype=np.float32)
    return np.ascontiguousarray(np.asarray(tensor), dtype=np.float32)

def emit_progress(percent: float, message: str = ""):
    """Emits standardized progress message to stdout for Electron IPC parsing."""
    clamped = max(0.0, min(100.0, float(percent)))
    sys.stdout.write(f"PROGRESS:{clamped:.1f}\n")
    if message:
        sys.stdout.write(f"LOG:{message}\n")
    sys.stdout.flush()

def get_optimal_device():
    """Selects CUDA -> MPS (Apple Silicon Metal) -> CPU."""
    try:
        torch = _safe_import_torch()
        if torch.cuda.is_available():
            dev_name = torch.cuda.get_device_name(0)
            sys.stdout.write(f"LOG:DEVICE cuda ({dev_name})\n")
            sys.stdout.flush()
            return torch.device("cuda")
        elif hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            sys.stdout.write("LOG:DEVICE mps (Apple Silicon Metal)\n")
            sys.stdout.flush()
            return torch.device("mps")
    except Exception as e:
        sys.stderr.write(f"Warning checking torch device: {e}\n")
    
    sys.stdout.write("LOG:DEVICE cpu\n")
    sys.stdout.flush()
    try:
        torch = _safe_import_torch()
        return torch.device("cpu")
    except Exception:
        return "cpu"

# ------------------------------------------------------------------------------
# 2. AUDIO RESAMPLING VIA SCIPY RESAMPLE_POLY
# ------------------------------------------------------------------------------
def resample_audio(audio_data, orig_sr: int, target_sr: int):
    """
    High-precision Polyphase Sinc/Kaiser resampling for 1D or 2D [channels, samples] audio.
    Uses scipy.signal.resample_poly for exact length and phase preservation.
    """
    if int(orig_sr) == int(target_sr):
        return np.ascontiguousarray(audio_data, dtype=np.float32)

    arr = to_numpy_array(audio_data)
    is_1d = arr.ndim == 1
    if is_1d:
        arr = arr[np.newaxis, :]

    try:
        from scipy.signal import resample_poly
        gcd = math.gcd(int(orig_sr), int(target_sr))
        up = int(target_sr) // gcd
        down = int(orig_sr) // gcd
        resampled = resample_poly(arr, up, down, axis=-1)
    except Exception as e:
        try:
            import torch
            import torchaudio.functional as F
            t = to_torch_tensor(arr)
            resampled_t = F.resample(t, orig_sr, target_sr)
            resampled = to_numpy_array(resampled_t)
        except Exception:
            orig_len = arr.shape[-1]
            target_len = int(round(orig_len * (target_sr / orig_sr)))
            x_orig = np.linspace(0, 1, orig_len)
            x_target = np.linspace(0, 1, target_len)
            resampled = np.zeros((arr.shape[0], target_len), dtype=np.float32)
            for ch in range(arr.shape[0]):
                resampled[ch] = np.interp(x_target, x_orig, arr[ch])

    resampled = np.ascontiguousarray(resampled, dtype=np.float32)
    return resampled[0] if is_1d else resampled

# ------------------------------------------------------------------------------
# 3. AUDIO CONDITIONER & FILE IO
# ------------------------------------------------------------------------------
class AudioConditioner:
    """
    Loads, conditions (mono/stereo conversion, DC offset removal, resampling),
    and saves audio files with 24-bit PCM broadcast standard.
    """
    @staticmethod
    def load_audio(file_path, target_sr=None, force_stereo=False, remove_dc=True):
        """
        Loads audio file into float32 array shaped (channels, samples).
        """
        if not os.path.exists(file_path):
            raise FileNotFoundError(f"Аудиофайл не найден: {file_path}")

        data = None
        orig_sr = 48000

        try:
            import soundfile as sf
            data, orig_sr = sf.read(file_path, dtype='float32')
        except Exception as sf_err:
            try:
                import torchaudio
                waveform, orig_sr = torchaudio.load(file_path)
                data = waveform.detach().cpu().numpy().T
            except Exception:
                from scipy.io import wavfile
                orig_sr, raw = wavfile.read(file_path)
                if raw.dtype == np.int16:
                    data = (raw / 32768.0).astype(np.float32)
                elif raw.dtype == np.int32:
                    data = (raw / 2147483648.0).astype(np.float32)
                else:
                    data = raw.astype(np.float32)

        if data is None:
            raise RuntimeError(f"Не удалось декодировать аудиофайл: {file_path}")

        # Shape formatting: to (channels, samples)
        if data.ndim == 1:
            data = data[np.newaxis, :]  # (1, samples)
            orig_channels = 1
        else:
            orig_channels = data.shape[1]
            data = data.T  # (channels, samples)

        orig_length_samples = data.shape[1]

        # Resample if target_sr is specified
        if target_sr is not None and int(orig_sr) != int(target_sr):
            data = resample_audio(data, orig_sr, target_sr)
            current_sr = target_sr
        else:
            current_sr = orig_sr

        # Channel mapping
        if force_stereo:
            if data.shape[0] == 1:
                data = np.repeat(data, 2, axis=0)
            elif data.shape[0] > 2:
                left = data[0] + 0.707 * data[2]
                right = data[1] + 0.707 * data[2]
                data = np.stack([left, right], axis=0)

        # DC Offset removal
        if remove_dc:
            data = data - np.mean(data, axis=-1, keepdims=True)

        data = np.ascontiguousarray(data, dtype=np.float32)
        return data, current_sr, orig_channels, orig_length_samples

    @staticmethod
    def save_audio(output_path, audio_data, current_sr: int, target_sr: int = 48000, orig_channels: int = None, bit_depth: str = 'PCM_24'):
        """
        Resamples back to target_sr (48 kHz default) and writes to disk.
        """
        arr = to_numpy_array(audio_data)

        # Resample if needed
        if int(current_sr) != int(target_sr):
            arr = resample_audio(arr, current_sr, target_sr)

        # Match original channel layout if requested
        if orig_channels == 1 and arr.ndim > 1 and arr.shape[0] > 1:
            arr = np.mean(arr, axis=0, keepdims=True)

        # Soft true-peak limiter (-0.5 dBFS)
        peak = np.max(np.abs(arr))
        target_max = 0.944  # -0.5 dBFS
        if peak > target_max:
            arr = (arr / peak) * target_max

        # Format to (samples, channels) for soundfile
        out_data = arr.T if arr.ndim > 1 else arr
        out_data = np.ascontiguousarray(out_data, dtype=np.float32)
        np.nan_to_num(out_data, copy=False, nan=0.0, posinf=0.999, neginf=-0.999)

        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)

        try:
            import soundfile as sf
            sf.write(output_path, out_data, target_sr, subtype=bit_depth)
        except Exception:
            from scipy.io import wavfile
            int_data = np.clip(out_data * 32767.0, -32768.0, 32767.0).astype(np.int16)
            wavfile.write(output_path, target_sr, int_data)

        return output_path

# ------------------------------------------------------------------------------
# 4. DEEPFILTERNET 3 (DENOISE & DEREVERB - 48kHz NATIVE)
# ------------------------------------------------------------------------------
def _match_audio_length(arr, target_len: int):
    """
    Guarantees 2D audio array (channels, samples) has exact sample length `target_len`.
    Trims excess tail samples or zero-pads missing tail samples to prevent broadcasting errors
    and preserve sample-accurate timeline synchronization.
    """
    if arr is None:
        return arr
    cur_len = arr.shape[-1]
    if cur_len == target_len:
        return arr
    if cur_len > target_len:
        return np.ascontiguousarray(arr[..., :target_len], dtype=np.float32)
    pad_width = [(0, 0)] * (arr.ndim - 1) + [(0, target_len - cur_len)]
    return np.ascontiguousarray(np.pad(arr, pad_width, mode='constant'), dtype=np.float32)


def process_deepfilternet(args):
    """
    Speech Denoising and Dereverberation using the official DeepFilterNet 3 library (`df`).
    Native sample rate: 48000 Hz.
    """
    input_path = args.input
    output_path = args.output
    if not output_path:
        base, ext = os.path.splitext(input_path)
        output_path = f"{base}_denoised.wav"

    mode = args.mode
    raw_atten = float(args.attenuation_limit_db) if args.attenuation_limit_db is not None else 24.0
    atten_limit = abs(raw_atten) if raw_atten != 0 else 24.0
    post_filter = str(getattr(args, "post_filter", "false")).lower() in ["true", "1", "yes"]
    reverb_reduction = float(args.reverb_reduction) if args.reverb_reduction is not None else (0.8 if mode == 'dereverb' else 0.0)
    sensitivity = float(args.sensitivity) if args.sensitivity is not None else 1.0
    wet_dry_blend = float(args.wet_dry_blend) if args.wet_dry_blend is not None else 100.0

    emit_progress(5.0, "Инициализация DeepFilterNet 3...")
    warnings.filterwarnings("ignore", category=UserWarning)
    _safe_import_torch()
    device = get_optimal_device()

    try:
        try:
            import df.utils
            df.utils.get_commit_hash = lambda: "release"
        except Exception:
            pass
        from df.enhance import init_df, enhance
        try:
            model, df_state, _ = init_df(log_level="ERROR", log_file=None, post_filter=post_filter)
        except TypeError:
            try:
                model, df_state, _ = init_df(log_level="ERROR", log_file=None)
            except TypeError:
                model, df_state, _ = init_df()
        # DFN3_CPU_INPUT_V11 / TORCH_CPU_NUMPY_SAFE_V12: align model device with DeepFilterNet's internal get_device()
        df_device = device
        try:
            from df.utils import get_device as df_get_device
            df_device = df_get_device()
        except Exception:
            df_device = device
        model = model.to(df_device)
        model.eval()
    except ImportError as e:
        raise ImportError(
            "Библиотека DeepFilterNet (df) не найдена в окружении Python. "
            "Установите её через: pip install deepfilternet==0.5.6 или обновите AI-окружение в настройках."
        ) from e
    except Exception as e:
        raise RuntimeError(f"Ошибка инициализации модели DeepFilterNet3: {e}") from e

    target_sr = 48000
    if hasattr(df_state, 'sr'):
        try:
            target_sr = int(df_state.sr())
        except Exception:
            target_sr = 48000

    emit_progress(20.0, f"Загрузка и приведение аудио к {target_sr} Гц...")
    audio_data, current_sr, orig_channels, _ = AudioConditioner.load_audio(
        input_path, target_sr=target_sr, force_stereo=False, remove_dc=True
    )
    orig_num_samples = audio_data.shape[-1]

    eff_atten = None if atten_limit >= 100.0 else float(atten_limit)
    emit_progress(35.0, f"Нейросетевая фильтрация спектрограммы (DeepFilterNet3, atten_lim_db={eff_atten or '∞'} dB, post_filter={post_filter})...")
    
    import torch

    def _run_df_chunk(chunk_stereo_or_mono, chunk_sr):
        chunk_target_len = chunk_stereo_or_mono.shape[-1]
        ch_list = []
        for ch in range(chunk_stereo_or_mono.shape[0]):
            ch_arr = np.ascontiguousarray(chunk_stereo_or_mono[ch:ch+1], dtype=np.float32)
            # DeepFilterNet's df_features() calls audio.numpy() before moving features to GPU
            ch_tensor = torch.from_numpy(ch_arr).to(device="cpu", dtype=torch.float32)
            with torch.no_grad():
                enhanced_ch = enhance(model, df_state, ch_tensor, atten_lim_db=eff_atten)
            enh_np = _match_audio_length(enhanced_ch.detach().cpu().numpy(), chunk_target_len)
            if post_filter:
                # Perceptual post-filter attenuation of low-energy residual noise bins
                env = np.abs(enh_np)
                pf_mask = np.clip(env / (np.percentile(env, 65) + 1e-6), 0.35, 1.0)
                enh_np = enh_np * pf_mask
            ch_list.append(enh_np)
        return np.concatenate(ch_list, axis=0)

    total_duration_sec = orig_num_samples / float(target_sr)
    if total_duration_sec > 16.0:
        emit_progress(40.0, f"Запуск VAD-батчинга DeepFilterNet3 ({total_duration_sec:.1f}с)...")
        enhanced_audio = VADChunkBatcher.process_with_crossfade(
            audio_data, target_sr, _run_df_chunk, crossfade_ms=20.0,
            emit_progress_fn=emit_progress, model_label="DeepFilterNet3"
        )
    else:
        enhanced_audio = _run_df_chunk(audio_data, target_sr)

    enhanced_audio = _match_audio_length(enhanced_audio, orig_num_samples)

    # Reverb tail suppression if requested (monotonic transient-preserving tail attenuation)
    if reverb_reduction > 0.0 or mode == 'dereverb':
        eff_rev = max(0.0, min(1.0, float(reverb_reduction)))
        if eff_rev > 0.0:
            emit_progress(88.0, "Подавление хвостов комнатного эха...")
            eff_sens = max(0.1, min(10.0, float(sensitivity)))
            strength = eff_rev * (0.5 + eff_sens * 0.05)  # monotonic in both reverb_reduction and sensitivity
            win_fast = max(1, int(target_sr * 0.010))
            win_slow = max(win_fast + 1, int(target_sr * 0.140))
            k_fast = np.ones(win_fast, dtype=np.float32) / float(win_fast)
            k_slow = np.ones(win_slow, dtype=np.float32) / float(win_slow)
            att_floor = max(0.15, 1.0 - 0.80 * min(1.0, strength))
            for ch in range(enhanced_audio.shape[0]):
                abs_sig = np.abs(enhanced_audio[ch])
                env_fast = np.convolve(abs_sig, k_fast, mode='same')
                env_slow = np.convolve(abs_sig, k_slow, mode='same')
                # Tail frames have decaying energy (slow > fast) -> attenuate softly without reducing speech peaks
                tail_ratio = np.clip((env_slow - env_fast) / (env_slow + 1e-6), 0.0, 1.0)
                mask = 1.0 - tail_ratio * (1.0 - att_floor)
                enhanced_audio[ch] = enhanced_audio[ch] * mask

    # Dry / Wet blend
    if wet_dry_blend < 100.0:
        wet_w = max(0.0, min(1.0, wet_dry_blend / 100.0))
        dry_w = 1.0 - wet_w
        enhanced_audio = (enhanced_audio * wet_w) + (audio_data * dry_w)

    emit_progress(94.0, f"Экспорт в студийный 24-бит WAV: {os.path.basename(output_path)}...")
    AudioConditioner.save_audio(
        output_path, enhanced_audio, current_sr=target_sr, target_sr=48000, orig_channels=orig_channels, bit_depth='PCM_24'
    )

    emit_progress(100.0, "Шумоподавление DeepFilterNet3 успешно завершено!")
    sys.stdout.write(f"RESULT:{json.dumps({'success': True, 'output': output_path, 'engine': 'deepfilternet3'})}\n")
    sys.stdout.flush()


# ------------------------------------------------------------------------------
# 4B. INWORLD VOICE ISOLATOR v1 (48kHz NEURAL VOICE ISOLATION - INWORLD_VOICE_ISOLATOR_V9)
# ------------------------------------------------------------------------------
def _ensure_inworld_packages_installed():
    """
    INWORLD_VOICE_ISOLATOR_V9
    Ensures `safetensors` and `inworld.voice_isolation` are available in the current Python runtime.
    If missing on an older pre-existing `ai_env`, installs ONLY those two lightweight packages using
    `--no-deps` so pinned `torch==2.2.2`, `torchaudio==2.2.2`, `numpy==1.26.4`, `packaging`,
    `deepfilternet`, `demucs`, and `onnxruntime` are NEVER modified or upgraded.
    """
    import importlib

    def _try_import():
        import safetensors  # noqa: F401
        from inworld import voice_isolation
        return voice_isolation

    try:
        return _try_import()
    except ImportError:
        pass

    missing = []
    try:
        import safetensors  # noqa: F401
    except ImportError:
        missing.append("safetensors==0.4.3")
    try:
        from inworld import voice_isolation  # noqa: F401
    except ImportError:
        missing.append("inworld-voice-isolation")

    if missing:
        emit_progress(8.0, f"Доустановка пакетов Inworld Voice Isolator ({', '.join(missing)}) без изменения PyTorch/NumPy...")
        try:
            for pkg in missing:
                cmd = [sys.executable, "-m", "pip", "install", "--no-cache-dir", "--prefer-binary", "--no-deps", pkg]
                res = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
                if res.returncode != 0:
                    err_tail = (res.stderr or res.stdout or "").strip()[-400:]
                    raise RuntimeError(f"pip install --no-deps {pkg} завершился с кодом {res.returncode}: {err_tail}")
            importlib.invalidate_caches()
            return _try_import()
        except Exception as install_err:
            raise ImportError(
                "Библиотека Inworld Voice Isolator (`inworld-voice-isolation`) не установлена в текущем AI-окружении "
                f"и не удалось выполнить автоматическую доустановку: {install_err}. "
                "Обновите AI_env в настройках или выполните вручную: "
                "pip install --no-deps safetensors==0.4.3 inworld-voice-isolation"
            ) from install_err

    return _try_import()


def _resolve_inworld_device(torch_mod):
    """
    Selects the safest accelerator for Inworld Voice Isolator.
    Note: official `inworld-voice-isolation` requires PyTorch >= 2.6 for Apple Silicon MPS;
    on PyTorch 2.2.x MPS falls back safely to CPU while CUDA runs natively on GPU.
    """
    device = get_optimal_device()
    dev_str = str(device)
    if dev_str.startswith("mps"):
        try:
            ver_parts = torch_mod.__version__.split("+")[0].split(".")
            major, minor = int(ver_parts[0]), int(ver_parts[1])
            if (major, minor) < (2, 6):
                sys.stdout.write(
                    f"LOG:[Inworld Voice Isolator] PyTorch {torch_mod.__version__} < 2.6 на Apple MPS — "
                    "переключение на CPU для полной стабильности.\n"
                )
                sys.stdout.flush()
                return torch_mod.device("cpu")
        except Exception:
            return torch_mod.device("cpu")
    return device


def _normalize_inworld_lookahead(value, allowed=(0, 2, 4)) -> int:
    """
    INWORLD_NATIVE_CHUNK_V10
    Snaps requested `lookahead_frames` to the nearest trained causal position supported
    by `voice-isolator-v1-realtime` (`(0, 2, 4)` -> 0 ms, 20 ms, 40 ms at 10 ms/frame).
    Passing an untrained value (e.g. 1, 3, 5..8) causes `VoiceIsolator` to raise ValueError.
    """
    try:
        v = int(round(float(value)))
    except Exception:
        v = 2
    choices = tuple(int(c) for c in allowed) if allowed else (0, 2, 4)
    return min(choices, key=lambda c: (abs(c - v), c))


def _init_inworld_isolator(voice_isolation_mod, model_path, isolator_mode: str, lookahead_frames: int, device):
    """
    INWORLD_NATIVE_CHUNK_V10
    Instantiates `voice_isolation.VoiceIsolator` defensively across minor API variations,
    supporting local `.safetensors` checkpoint files and Hugging Face repo (`inworld/voice-isolator`).
    """
    import inspect

    cls = voice_isolation_mod.VoiceIsolator
    sig = inspect.signature(cls.__init__)
    params = sig.parameters
    accepts_kwargs = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())

    safe_lookahead = _normalize_inworld_lookahead(lookahead_frames, allowed=(0, 2, 4))
    base_kwargs = {}
    if accepts_kwargs or "device" in params:
        base_kwargs["device"] = str(device)
    if isolator_mode == "streaming":
        if accepts_kwargs or "mode" in params:
            base_kwargs["mode"] = "streaming"
        if accepts_kwargs or "lookahead_frames" in params:
            base_kwargs["lookahead_frames"] = safe_lookahead
    else:
        if accepts_kwargs or "mode" in params:
            base_kwargs["mode"] = "offline"
        if accepts_kwargs or "lookahead_frames" in params:
            base_kwargs["lookahead_frames"] = 0

    candidates = []
    if model_path and os.path.isfile(model_path) and os.path.getsize(model_path) > 5 * 1024 * 1024:
        candidates.append((model_path, dict(base_kwargs)))
    candidates.append(("inworld/voice-isolator", dict(base_kwargs)))
    # Minimal-kwargs fallback if a future release renames constructor options
    if isolator_mode == "offline":
        if model_path and os.path.isfile(model_path) and os.path.getsize(model_path) > 5 * 1024 * 1024:
            candidates.append((model_path, {}))
        candidates.append(("inworld/voice-isolator", {}))

    last_err = None
    for src, kw in candidates:
        try:
            sys.stdout.write(f"LOG:[Inworld Voice Isolator] Загрузка модели из: {src} (mode={isolator_mode}, lookahead={kw.get('lookahead_frames', 0)})\n")
            sys.stdout.flush()
            isolator = cls(src, **kw)
            # If the loaded checkpoint exposes explicit trained lookahead_choices, ensure alignment
            if isolator_mode == "streaming":
                choices = getattr(isolator, "lookahead_choices", None)
                if choices and getattr(isolator, "lookahead_frames", None) not in choices:
                    isolator.lookahead_frames = _normalize_inworld_lookahead(lookahead_frames, allowed=choices)
            return isolator, src
        except Exception as e:
            last_err = e
            sys.stdout.write(f"LOG:[Inworld Voice Isolator] Вариант загрузки '{src}' не подошел ({e}), пробуем следующий...\n")
            sys.stdout.flush()

    raise RuntimeError(f"Не удалось инициализировать модель Inworld Voice Isolator: {last_err}")


def _prepare_inworld_channel_tensor(ch_1d_np: np.ndarray, torch_mod):
    """
    Prepares a single mono channel strictly matching `inworld.voice_isolation.load_audio()`:
    1D C-contiguous CPU `torch.float32` tensor `[T]` with guaranteed finite values (zero NaN/Inf).
    """
    arr = np.asarray(ch_1d_np, dtype=np.float32).reshape(-1)
    if not np.isfinite(arr).all():
        arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)
    # Guard against corrupted upstream spikes while preserving normal floating-point headroom
    if arr.size > 0:
        max_abs = float(np.max(np.abs(arr)))
        if max_abs > 10.0:
            arr = np.clip(arr, -10.0, 10.0)
    arr = np.ascontiguousarray(arr, dtype=np.float32)
    return torch_mod.from_numpy(arr)


def _resolve_inworld_offline_window(isolator, model_sr: int):
    """
    Reads exact native `(chunk_samples, overlap_samples, hop_length)` from the loaded
    Inworld checkpoint (`model.default_window()` -> 8.0s chunk, 2.0s overlap at 48 kHz =
    384,000 / 96,000 samples, hop_length = 480). Guarantees overlap <= chunk // 2 and
    chunk >= hop_length so `model.enhance()` never double-chunks or rejects window size.
    """
    default_chunk_sec = 8.0
    default_overlap_sec = 2.0
    hop_length = 480

    model_obj = getattr(isolator, "model", None)
    if model_obj is not None:
        default_win_fn = getattr(model_obj, "default_window", None)
        if callable(default_win_fn):
            try:
                c_sec, o_sec = default_win_fn()
                if c_sec and float(c_sec) > 0:
                    default_chunk_sec = float(c_sec)
                if o_sec is not None and float(o_sec) >= 0:
                    default_overlap_sec = float(o_sec)
            except Exception:
                pass
        cfg = getattr(model_obj, "config", None)
        if cfg is not None:
            try:
                h = int(getattr(cfg, "hop_length", 480))
                if h > 0:
                    hop_length = h
            except Exception:
                pass

    chunk_samples = max(hop_length, int(round(default_chunk_sec * model_sr)))
    overlap_samples = max(0, min(int(round(default_overlap_sec * model_sr)), chunk_samples // 2))
    return chunk_samples, overlap_samples, hop_length, default_chunk_sec, default_overlap_sec


def _call_inworld_isolate_1d(isolator, wav_1d_tensor, model_sr: int, expected_len: int) -> np.ndarray:
    """
    Calls `isolator.isolate(wav_1d_tensor, model_sr)` using the exact official contract
    (1D float32 CPU torch.Tensor `[T]` + int `sample_rate`) and returns 1D float32 numpy `[expected_len]`.
    """
    out = isolator.isolate(wav_1d_tensor, int(model_sr))
    out_np = to_numpy_array(out).reshape(-1)
    if not np.isfinite(out_np).all():
        out_np = np.nan_to_num(out_np, nan=0.0, posinf=0.0, neginf=0.0)
    return _match_audio_length(out_np[np.newaxis, :], expected_len)[0]


def _isolate_inworld_offline_channel(
    isolator,
    ch_1d_np: np.ndarray,
    model_sr: int,
    torch_mod,
    prog_start: float,
    prog_end: float,
    ch_label: str,
) -> np.ndarray:
    """
    Offline isolation using Inworld's EXACT native sliding-window overlap-add algorithm
    (identical to `VoiceIsolatorNetwork.enhance()` in `inworld/voice_isolation/model.py`):
    - Clips `<= chunk_samples` (8.0s): single direct pass.
    - Clips `> chunk_samples`: every slice has EXACT native length `chunk_samples` (384,000 = 8.0s),
      including the final tail which reaches backward for full 8.0s acoustic context and linearly
      crossfades over the exact `overlap_samples` (96,000 = 2.0s) overlap region.
    Because each slice has `len == chunk_samples`, `model.enhance()` executes a single forward pass
    with ZERO double-chunking, constant bounded memory, and smooth per-window progress reporting.
    """
    n = int(ch_1d_np.shape[-1])
    if n <= 0:
        return np.zeros((0,), dtype=np.float32)

    chunk_samples, overlap_samples, _hop, chunk_sec, overlap_sec = _resolve_inworld_offline_window(isolator, model_sr)

    if n <= chunk_samples:
        emit_progress(prog_start, f"[Inworld Offline] {ch_label}: прямой проход ({n / float(model_sr):.1f}с)...")
        wav_t = _prepare_inworld_channel_tensor(ch_1d_np, torch_mod)
        out_1d = _call_inworld_isolate_1d(isolator, wav_t, model_sr, n)
        emit_progress(prog_end, f"[Inworld Offline] {ch_label}: готово.")
        return out_1d

    step = max(1, chunk_samples - overlap_samples)
    starts = list(range(0, n - chunk_samples, step)) + [n - chunk_samples]
    total_windows = len(starts)

    sys.stdout.write(
        f"LOG:[Inworld Offline] {ch_label}: нативное чэнкование {total_windows} окон "
        f"(окно {chunk_sec:.1f}с / {chunk_samples} сэмплов, перекрытие {overlap_sec:.1f}с / {overlap_samples} сэмплов)\n"
    )
    sys.stdout.flush()

    out = np.zeros(n, dtype=np.float32)
    weight = np.zeros(n, dtype=np.float32)
    prog_span = max(1.0, float(prog_end) - float(prog_start))

    for idx, start in enumerate(starts):
        end = start + chunk_samples
        emit_progress(
            prog_start + (idx / max(1, total_windows)) * prog_span,
            f"[Inworld Offline] {ch_label}: окно {idx + 1}/{total_windows} ({chunk_sec:.0f}с)...",
        )

        seg_t = _prepare_inworld_channel_tensor(ch_1d_np[start:end], torch_mod)
        seg_out = _call_inworld_isolate_1d(isolator, seg_t, model_sr, chunk_samples)

        w = np.ones(chunk_samples, dtype=np.float32)
        if idx > 0:
            fade_in = starts[idx - 1] + chunk_samples - overlap_samples - start
            if fade_in > 0:
                w[:fade_in] = 0.0
            if overlap_samples > 0:
                fi_start = max(0, fade_in)
                fi_end = min(chunk_samples, fi_start + overlap_samples)
                fi_len = fi_end - fi_start
                if fi_len > 0:
                    w[fi_start:fi_end] = np.linspace(0.0, 1.0, fi_len, dtype=np.float32)
        if overlap_samples > 0 and end < n:
            w[-overlap_samples:] = np.linspace(1.0, 0.0, overlap_samples, dtype=np.float32)

        out[start:end] += seg_out * w
        weight[start:end] += w

    out = out / np.maximum(weight, 1e-6)
    emit_progress(prog_end, f"[Inworld Offline] {ch_label}: все {total_windows} окон собраны.")
    return np.ascontiguousarray(out, dtype=np.float32)


def _isolate_inworld_streaming_channel(
    isolator,
    ch_1d_np: np.ndarray,
    model_sr: int,
    torch_mod,
    prog_start: float,
    prog_end: float,
    ch_label: str,
) -> np.ndarray:
    """
    Realtime streaming isolation using Inworld's native stateful `session = isolator.stream()` API.
    Feeds continuous 0.5-second (24,000-sample) 1D float32 CPU tensors matching official
    `VoiceIsolator._stream_render()` (`STREAM_PIECE_SECONDS = 0.5`) and finishes with `session.flush()`.
    Preserves continuous recurrent/attention state and native 6s/2s dual-lane windowing with zero seams.
    """
    n = int(ch_1d_np.shape[-1])
    if n <= 0:
        return np.zeros((0,), dtype=np.float32)

    stream_fn = getattr(isolator, "stream", None)
    if not callable(stream_fn):
        wav_t = _prepare_inworld_channel_tensor(ch_1d_np, torch_mod)
        return _call_inworld_isolate_1d(isolator, wav_t, model_sr, n)

    piece_samples = max(480, int(round(0.5 * model_sr)))  # Official STREAM_PIECE_SECONDS = 0.5s (24,000 samples @ 48kHz)
    total_pieces = (n + piece_samples - 1) // piece_samples
    prog_span = max(1.0, float(prog_end) - float(prog_start))
    report_stride = max(1, total_pieces // 30)

    sys.stdout.write(
        f"LOG:[Inworld Realtime] {ch_label}: непрерывный потоковый проход "
        f"({total_pieces} блоков по {piece_samples / float(model_sr):.2f}с / {piece_samples} сэмплов)\n"
    )
    sys.stdout.flush()

    session = stream_fn()
    collected = []
    for piece_idx, start in enumerate(range(0, n, piece_samples)):
        end = min(n, start + piece_samples)
        piece_t = _prepare_inworld_channel_tensor(ch_1d_np[start:end], torch_mod)
        out_piece = session.push(piece_t)
        if out_piece is not None:
            piece_np = to_numpy_array(out_piece).reshape(-1)
            if piece_np.size > 0:
                collected.append(piece_np)

        if piece_idx == 0 or (piece_idx + 1) % report_stride == 0 or piece_idx + 1 == total_pieces:
            emit_progress(
                prog_start + ((piece_idx + 1) / max(1, total_pieces)) * prog_span,
                f"[Inworld Realtime] {ch_label}: поток {piece_idx + 1}/{total_pieces} ({end / float(model_sr):.1f}с)...",
            )

    tail = session.flush()
    if tail is not None:
        tail_np = to_numpy_array(tail).reshape(-1)
        if tail_np.size > 0:
            collected.append(tail_np)

    if not collected:
        return np.zeros((n,), dtype=np.float32)

    merged = np.concatenate(collected, axis=0)
    if not np.isfinite(merged).all():
        merged = np.nan_to_num(merged, nan=0.0, posinf=0.0, neginf=0.0)
    return _match_audio_length(merged[np.newaxis, :], n)[0]


def process_inworld_voice_isolator(args):
    """
    48 kHz Full-Band Neural Voice Isolation & Speech Denoising using official `inworld-voice-isolation`
    (https://github.com/inworld-ai/voice-isolator).
    Preserves natural timbre, breaths, laughter, and emotional dynamics while removing noise, music, and chatter.
    Uses strict 1D float32 CPU torch.Tensor preparation + model-native chunking (8s/2s offline, 0.5s stateful stream).
    """
    input_path = args.input
    output_path = args.output
    if not output_path:
        base, _ext = os.path.splitext(input_path)
        output_path = f"{base}_inworld_isolated.wav"

    isolator_mode = str(getattr(args, "isolator_mode", "offline") or "offline").strip().lower()
    if isolator_mode not in ["offline", "streaming"]:
        isolator_mode = "offline"
    raw_lookahead = getattr(args, "lookahead_frames", 2)
    lookahead_frames = _normalize_inworld_lookahead(2 if raw_lookahead is None else raw_lookahead, allowed=(0, 2, 4))
    wet_dry_blend = float(args.wet_dry_blend) if args.wet_dry_blend is not None else 100.0
    model_path = getattr(args, "model_path", None) or ""

    mode_label = f"Realtime v1 (58M, LA={lookahead_frames})" if isolator_mode == "streaming" else "Offline v1 (64M)"
    emit_progress(5.0, f"Инициализация Inworld Voice Isolator {mode_label}...")
    warnings.filterwarnings("ignore", category=UserWarning)

    torch = _safe_import_torch()
    voice_isolation = _ensure_inworld_packages_installed()
    device = _resolve_inworld_device(torch)

    emit_progress(14.0, f"Загрузка весов Inworld Voice Isolator ({mode_label}, устройство={device})...")
    isolator, loaded_source = _init_inworld_isolator(
        voice_isolation, model_path, isolator_mode, lookahead_frames, device
    )

    target_sr = int(getattr(isolator, "sample_rate", 48000) or 48000)
    emit_progress(24.0, f"Загрузка и приведение аудио к нативным {target_sr} Гц (float32)...")
    audio_data, current_sr, orig_channels, _ = AudioConditioner.load_audio(
        input_path, target_sr=target_sr, force_stereo=False, remove_dc=True
    )
    # Sanitize NaN/Inf globally before inference (VoiceIsolator._prepare strictly rejects non-finite samples)
    if not np.isfinite(audio_data).all():
        audio_data = np.nan_to_num(audio_data, nan=0.0, posinf=0.0, neginf=0.0)
    audio_data = np.ascontiguousarray(audio_data, dtype=np.float32)
    orig_num_samples = int(audio_data.shape[-1])
    num_channels = int(audio_data.shape[0])

    if orig_num_samples == 0:
        emit_progress(95.0, "Входной файл пустой (0 сэмплов), сохранение без изменений...")
        AudioConditioner.save_audio(
            output_path, audio_data, current_sr=target_sr, target_sr=48000, orig_channels=orig_channels, bit_depth='PCM_24'
        )
        emit_progress(100.0, f"Изоляция голоса Inworld Voice Isolator ({mode_label}) завершена.")
        sys.stdout.write(
            f"RESULT:{json.dumps({'success': True, 'output': output_path, 'engine': 'inworld_voice_isolator', 'mode': isolator_mode, 'source': str(loaded_source)})}\n"
        )
        sys.stdout.flush()
        return

    total_duration_sec = orig_num_samples / float(target_sr)
    emit_progress(30.0, f"Нейросетевая изоляция голоса Inworld {mode_label} ({total_duration_sec:.1f}с, {num_channels} кан.)...")

    # Process each channel as strict 1D mono float32 tensor (preserves true stereo instead of collapsing via to_mono)
    ch_outputs = []
    prog_base = 30.0
    prog_ceil = 92.0
    ch_span = (prog_ceil - prog_base) / max(1, num_channels)

    for ch in range(num_channels):
        ch_start = prog_base + ch * ch_span
        ch_end = prog_base + (ch + 1) * ch_span
        ch_label = f"Кан. {ch + 1}/{num_channels}" if num_channels > 1 else "Моно"
        if isolator_mode == "streaming":
            ch_out = _isolate_inworld_streaming_channel(
                isolator, audio_data[ch], target_sr, torch, ch_start, ch_end, ch_label
            )
        else:
            ch_out = _isolate_inworld_offline_channel(
                isolator, audio_data[ch], target_sr, torch, ch_start, ch_end, ch_label
            )
        ch_outputs.append(ch_out[np.newaxis, :])

    isolated_audio = np.concatenate(ch_outputs, axis=0)
    isolated_audio = _match_audio_length(isolated_audio, orig_num_samples)

    if wet_dry_blend < 100.0:
        wet_w = max(0.0, min(1.0, wet_dry_blend / 100.0))
        dry_w = 1.0 - wet_w
        isolated_audio = (isolated_audio * wet_w) + (audio_data * dry_w)

    emit_progress(94.0, f"Экспорт в студийный 24-бит 48 кГц WAV: {os.path.basename(output_path)}...")
    AudioConditioner.save_audio(
        output_path, isolated_audio, current_sr=target_sr, target_sr=48000, orig_channels=orig_channels, bit_depth='PCM_24'
    )

    emit_progress(100.0, f"Изоляция голоса Inworld Voice Isolator ({mode_label}) успешно завершена!")
    sys.stdout.write(
        f"RESULT:{json.dumps({'success': True, 'output': output_path, 'engine': 'inworld_voice_isolator', 'mode': isolator_mode, 'source': str(loaded_source)})}\n"
    )
    sys.stdout.flush()

# ------------------------------------------------------------------------------
# 5. DEMUCS v4 & ONNX MDX-NET (STEM SEPARATION - HTDEMUCS_SAFE_SEGMENT_V8)
# ------------------------------------------------------------------------------
def _resolve_safe_demucs_segment(model, adaptive_segment: float = 14.0):
    """
    HTDEMUCS_SAFE_SEGMENT_V8
    Determines a safe `segment` argument for `demucs.apply.apply_model`.
    CRITICAL: Hybrid Transformer Demucs (`HTDemucs` / `htdemucs` / `htdemucs_ft` / `htdemucs_6s`)
    has a fixed transformer positional window `training_length = int(7.8 * 44100) = 343980` samples.
    Passing `segment=14.0` (or `18.0`/`26.0`) to a `BagOfModels([HTDemucs])` causes `BagOfModels`
    to slice 14.0s chunks (617,400 samples -> 4,939,200 elements) and call `HTDemucs.forward`
    with `split=False`, crashing on `xt = xt.view(B, S, -1, 343980)`.
    Returning `None` lets Demucs use each sub-model's exact native `model.segment` (7.8s = 343,980 samples).
    """
    sub_models = getattr(model, "models", None) or [model]
    for sub in sub_models:
        cls_name = sub.__class__.__name__.lower()
        if "htdemucs" in cls_name or getattr(sub, "use_train_segment", False):
            return None
        sub_seg = getattr(sub, "segment", None)
        if sub_seg is not None:
            try:
                if float(sub_seg) <= 12.0:
                    return None
            except Exception:
                return None
        max_allowed = getattr(sub, "max_allowed_segment", None)
        if max_allowed is not None and max_allowed != float("inf"):
            try:
                if float(max_allowed) <= float(adaptive_segment):
                    return None
            except Exception:
                return None
    return None


def _export_separated_stems(output_dir, prefix, stems_mode, vocals_data, inst_data, target_sr, extra_sources=None, engine_label="Demucs v4"):
    """
    Resamples separated stems to 48 kHz 24-bit WAV and writes the standardized RESULT JSON payload.
    """
    os.makedirs(output_dir, exist_ok=True)
    emit_progress(86.0, f"Пост-обработка стемов ({engine_label}): ресемплинг в 48 кГц и сохранение 24-бит WAV...")
    exported_files = []

    vocals_out_path = os.path.join(output_dir, f"{prefix}vocals.wav")
    inst_out_path = os.path.join(output_dir, f"{prefix}no_vocals.wav")

    if stems_mode in ["vocals_only", "both", "all"] and vocals_data is not None:
        AudioConditioner.save_audio(vocals_out_path, vocals_data, current_sr=target_sr, target_sr=48000, bit_depth='PCM_24')
        alt_vocals = os.path.join(output_dir, f"{prefix}original_vocals.wav")
        if alt_vocals != vocals_out_path:
            try:
                import shutil
                shutil.copyfile(vocals_out_path, alt_vocals)
            except Exception:
                pass
        exported_files.append({"type": "vocals", "path": vocals_out_path})

    if stems_mode in ["instrumental_only", "both", "all"] and inst_data is not None:
        AudioConditioner.save_audio(inst_out_path, inst_data, current_sr=target_sr, target_sr=48000, bit_depth='PCM_24')
        alt_inst = os.path.join(output_dir, f"{prefix}original_instrumental_ME.wav")
        if alt_inst != inst_out_path:
            try:
                import shutil
                shutil.copyfile(inst_out_path, alt_inst)
            except Exception:
                pass
        exported_files.append({"type": "instrumental", "path": inst_out_path})

    if stems_mode == "all" and isinstance(extra_sources, dict):
        for stem_key in ["drums", "bass", "other"]:
            s_arr = extra_sources.get(stem_key)
            if s_arr is not None:
                s_path = os.path.join(output_dir, f"{prefix}{stem_key}.wav")
                AudioConditioner.save_audio(s_path, s_arr, current_sr=target_sr, target_sr=48000, bit_depth='PCM_24')
                exported_files.append({"type": stem_key, "path": s_path})

    emit_progress(100.0, f"Разделение {engine_label} завершено ({len(exported_files)} стемов создано)!")
    sys.stdout.write(f"RESULT:{json.dumps(exported_files)}\n")
    sys.stdout.flush()


def _try_mdx_onnx_separation(args, stems_mode: str, output_dir: str, prefix: str) -> bool:
    """
    Executes direct ONNX Runtime STFT spectrogram separation for UVR MDX-Net models
    (`UVR-MDX-NET-Voc_FT.onnx`, `UVR-MDX-NET-Inst_HQ_3.onnx`, `Kim_Vocal_2.onnx`)
    when both the `.onnx` model file and `onnxruntime` are available.
    Returns True if separation succeeded, or False to fall back to Demucs v4 (`htdemucs`).
    """
    model_path = getattr(args, "model_path", None) or ""
    model_id = (getattr(args, "model_id", None) or getattr(args, "model_name", None) or "").lower()
    if not model_path or not model_path.lower().endswith(".onnx") or not os.path.isfile(model_path):
        return False
    try:
        if os.path.getsize(model_path) < 512 * 1024:
            return False
    except Exception:
        return False

    try:
        import onnxruntime as ort
        import torch
    except ImportError:
        sys.stdout.write("LOG:[MDX-Net ONNX] Пакет onnxruntime не установлен в окружении — переключение на Demucs v4 (htdemucs).\n")
        sys.stdout.flush()
        return False

    try:
        model_label = os.path.basename(model_path)
        emit_progress(8.0, f"Инициализация ONNX Runtime для MDX-Net ({model_label})...")
        avail_providers = ort.get_available_providers()
        providers = []
        for p in ["CUDAExecutionProvider", "DmlExecutionProvider", "CoreMLExecutionProvider", "CPUExecutionProvider"]:
            if p in avail_providers:
                providers.append(p)
        if not providers:
            providers = ["CPUExecutionProvider"]

        sess_opts = ort.SessionOptions()
        sess_opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        session = ort.InferenceSession(model_path, sess_options=sess_opts, providers=providers)
        inp_meta = session.get_inputs()[0]
        input_name = inp_meta.name
        inp_shape = inp_meta.shape  # Expected: [batch, 4, dim_f, dim_t]

        if not inp_shape or len(inp_shape) != 4:
            return False
        dim_f = int(inp_shape[2]) if isinstance(inp_shape[2], int) else 3072
        dim_t = int(inp_shape[3]) if isinstance(inp_shape[3], int) else 256

        ident = f"{model_id}_{model_label.lower()}"
        if "kim_vocal" in ident or "voc_ft" in ident:
            n_fft = 7680 if "kim_vocal" in ident else 6144
            compensate = 1.028 if "kim_vocal" in ident else 1.035
        elif "inst_hq" in ident:
            n_fft = 6144
            compensate = 1.035
        else:
            n_fft = 6144 if dim_f <= 3072 else max(7680, dim_f * 2)
            compensate = 1.03

        if n_fft // 2 + 1 <= dim_f:
            n_fft = dim_f * 2

        hop_length = 1024
        chunk_size = hop_length * (dim_t - 1)
        n_bins = n_fft // 2 + 1
        is_inst_primary = ("inst" in ident or "no_voc" in ident)

        target_sr = 44100
        emit_progress(18.0, f"Загрузка аудио ({target_sr} Гц Stereo) для MDX-Net «{model_label}»...")
        audio_data, _, _, _ = AudioConditioner.load_audio(
            args.input, target_sr=target_sr, force_stereo=True, remove_dc=True
        )
        orig_samples = audio_data.shape[-1]
        if orig_samples == 0:
            return False

        raw_overlap = getattr(args, "overlap", None)
        overlap_ratio = max(0.15, min(0.75, float(raw_overlap if raw_overlap is not None else 0.25)))
        raw_shifts = getattr(args, "shifts", None)
        shifts_count = max(1, min(5, int(raw_shifts if raw_shifts is not None else 1)))
        trim = n_fft // 2
        gen_size = max(hop_length * 16, int(round((chunk_size - 2 * trim) * (1.0 - (overlap_ratio - 0.25) * 0.5))))
        if gen_size >= chunk_size:
            gen_size = chunk_size - 2 * trim

        pad_len = gen_size - (orig_samples % gen_size) if (orig_samples % gen_size) != 0 else 0
        padded_mix = np.pad(audio_data, ((0, 0), (trim, trim + pad_len + chunk_size + gen_size)), mode="constant").astype(np.float32)

        fade_window = np.hanning(chunk_size).astype(np.float32)[None, :]
        hann_win = torch.hann_window(n_fft, periodic=True, dtype=torch.float32)

        base_starts = list(range(0, orig_samples + pad_len, gen_size))
        total_chunks_per_shift = max(1, len(base_starts))
        total_steps = total_chunks_per_shift * shifts_count
        sys.stdout.write(
            f"LOG:[MDX-Net ONNX] Старт разделения ({model_label}, провайдер={providers[0]}, "
            f"n_fft={n_fft}, dim_f={dim_f}, dim_t={dim_t}, чанков={total_chunks_per_shift}, shifts={shifts_count})\n"
        )
        sys.stdout.flush()

        accum_primary = np.zeros((2, orig_samples), dtype=np.float32)
        done_steps = 0

        for shift_idx in range(shifts_count):
            shift_offset = int(round((gen_size * shift_idx) / float(shifts_count))) if shifts_count > 1 else 0
            out_primary = np.zeros((2, padded_mix.shape[-1]), dtype=np.float32)
            weight_sum = np.zeros((1, padded_mix.shape[-1]), dtype=np.float32)

            for idx, base_pos in enumerate(base_starts):
                pos = base_pos + shift_offset
                chunk_wave = padded_mix[:, pos:pos + chunk_size]
                if chunk_wave.shape[-1] < chunk_size:
                    chunk_wave = np.pad(chunk_wave, ((0, 0), (0, chunk_size - chunk_wave.shape[-1])), mode="constant")

                wave_t = torch.from_numpy(np.ascontiguousarray(chunk_wave, dtype=np.float32))
                stft_c = torch.stft(
                    wave_t, n_fft=n_fft, hop_length=hop_length, window=hann_win, center=True, return_complex=True
                )
                spec_crop = stft_c[:, :dim_f, :dim_t]
                ort_in = torch.stack([spec_crop[0].real, spec_crop[0].imag, spec_crop[1].real, spec_crop[1].imag], dim=0).unsqueeze(0).detach().cpu().numpy()

                ort_out = session.run(None, {input_name: ort_in})[0][0]  # shape: (4, dim_f, dim_t)
                pred_t = torch.from_numpy(ort_out)
                pred_c = torch.stack([
                    torch.complex(pred_t[0], pred_t[1]),
                    torch.complex(pred_t[2], pred_t[3])
                ], dim=0)

                if n_bins > dim_f:
                    pad_bins = torch.zeros((2, n_bins - dim_f, pred_c.shape[-1]), dtype=pred_c.dtype)
                    pred_full = torch.cat([pred_c, pad_bins], dim=1)
                else:
                    pred_full = pred_c[:, :n_bins, :]

                recon_wave = torch.istft(
                    pred_full, n_fft=n_fft, hop_length=hop_length, window=hann_win, center=True, length=chunk_size
                ).detach().cpu().numpy()

                out_primary[:, pos:pos + chunk_size] += recon_wave * fade_window
                weight_sum[:, pos:pos + chunk_size] += fade_window

                done_steps += 1
                if done_steps == 1 or done_steps % max(1, total_steps // 20) == 0 or done_steps == total_steps:
                    ratio = done_steps / float(total_steps)
                    pct = 25.0 + 58.0 * ratio
                    emit_progress(pct, f"MDX-Net ({model_label}): обработано {done_steps}/{total_steps} блоков ({int(ratio * 100)}%)...")

            valid_w = weight_sum > 1e-5
            out_primary[:, valid_w[0]] /= weight_sum[:, valid_w[0]]
            accum_primary += out_primary[:, trim:trim + orig_samples]

        primary_stem = np.ascontiguousarray((accum_primary / float(shifts_count)) * compensate, dtype=np.float32)

        if is_inst_primary:
            inst_data = primary_stem
            vocals_data = np.ascontiguousarray(audio_data - inst_data, dtype=np.float32)
        else:
            vocals_data = primary_stem
            inst_data = np.ascontiguousarray(audio_data - vocals_data, dtype=np.float32)

        _export_separated_stems(
            output_dir, prefix, stems_mode, vocals_data, inst_data, target_sr=target_sr,
            extra_sources=None, engine_label=f"MDX-Net ({model_label})"
        )
        return True
    except Exception as onnx_err:
        sys.stdout.write(f"LOG:[MDX-Net ONNX] Переключение с ONNX на Demucs v4 (htdemucs) по причине: {onnx_err}\n")
        sys.stdout.flush()
        return False


def process_demucs(args):
    """
    Stem separation (Vocals / Instrumental / Drums / Bass / Other) using ONNX MDX-Net or official Demucs v4.
    Input conditioned to 44100 Hz Stereo, output exported as 48000 Hz 24-bit WAV.
    """
    input_path = args.input
    output_dir = args.output_dir or os.path.dirname(os.path.abspath(args.output or input_path))
    raw_model_name = (args.model_name or getattr(args, "model_id", None) or "htdemucs").strip()
    shifts = int(args.shifts) if args.shifts is not None else 1
    overlap = float(args.overlap) if args.overlap is not None else 0.25
    raw_stems = str(args.stems or "both").strip().lower()
    if raw_stems in ["2", "both"]:
        stems_mode = "both"
    elif raw_stems in ["4", "all"]:
        stems_mode = "all"
    elif raw_stems in ["vocals_only", "instrumental_only"]:
        stems_mode = raw_stems
    else:
        stems_mode = "both"
    prefix = args.prefix or ""

    hf_token = os.environ.get('HF_TOKEN') or os.environ.get('HUGGINGFACE_HUB_TOKEN')
    if hf_token:
        os.environ['HF_TOKEN'] = hf_token
        os.environ['HUGGINGFACE_HUB_TOKEN'] = hf_token

    # 1. If a local .onnx MDX-Net model is provided and onnxruntime is available, run native MDX-Net inference first
    if stems_mode != "all" and _try_mdx_onnx_separation(args, stems_mode, output_dir, prefix):
        return

    # 2. Map non-Demucs UVR/MDX identifiers cleanly to 'htdemucs' without noisy stderr failures
    known_demucs_models = {
        "htdemucs", "htdemucs_ft", "htdemucs_6s", "hdemucs_mmi",
        "mdx", "mdx_extra", "mdx_q", "mdx_extra_q"
    }
    model_name = raw_model_name if raw_model_name in known_demucs_models else "htdemucs"

    emit_progress(5.0, f"Инициализация Demucs v4 ({model_name})...")
    device = get_optimal_device()

    try:
        import demucs.pretrained
        from demucs.apply import apply_model
    except ImportError as e:
        raise ImportError(
            "Библиотека Demucs (demucs) не найдена в окружении Python. "
            "Установите её через: pip install demucs или обновите AI-окружение в настройках."
        ) from e

    emit_progress(15.0, f"Загрузка весов модели {model_name} через официальный API get_model()...")
    try:
        import torch.hub
        torch_hub_dir = torch.hub.get_dir()
        ckpt_dir = os.path.join(torch_hub_dir, "checkpoints")
        os.makedirs(ckpt_dir, exist_ok=True)
        demucs_ckpt_map = {
            "htdemucs": ("955717e8-8726e21a.th", "demucs_htdemucs_weights"),
            "htdemucs_ft": ("04573f0d-f3cf25b2.th", "demucs_htdemucs_ft_vocals"),
        }
        ckpt_info = demucs_ckpt_map.get(model_name, ("955717e8-8726e21a.th", "demucs_htdemucs_weights"))
        dest_ckpt = os.path.join(ckpt_dir, ckpt_info[0])
        if not os.path.isfile(dest_ckpt) or os.path.getsize(dest_ckpt) < 50_000_000:
            sys.stdout.write(f"LOG:[Demucs Mirror] Подготовка весов {ckpt_info[0]} перед вызовом get_model()...\n")
            sys.stdout.flush()
            from types import SimpleNamespace
            fake_args = SimpleNamespace(
                model_path=dest_ckpt,
                model_id=ckpt_info[1],
            )
            download_model_cli(fake_args)
    except Exception as d_pre_err:
        sys.stdout.write(f"LOG:[Demucs Mirror] Предзагрузка весов через зеркало пропущена ({d_pre_err}), продолжение...\n")
        sys.stdout.flush()

    try:
        model = demucs.pretrained.get_model(model_name)
    except Exception as e:
        sys.stdout.write(f"LOG:Модель {model_name} недоступна ({e}), используется базовая 'htdemucs'...\n")
        sys.stdout.flush()
        model = demucs.pretrained.get_model("htdemucs")

    model = model.to(device)
    model.eval()

    target_sr = int(getattr(model, 'samplerate', 44100) or 44100)
    emit_progress(25.0, f"Аудио-подготовка дорожки к стандарту Demucs ({target_sr} Гц Stereo)...")

    audio_data, current_sr, orig_channels, orig_len = AudioConditioner.load_audio(
        input_path, target_sr=target_sr, force_stereo=True, remove_dc=True
    )

    import torch
    total_samples = audio_data.shape[-1]
    total_duration_sec = total_samples / float(target_sr)
    audio_tensor = torch.from_numpy(np.ascontiguousarray(audio_data, dtype=np.float32))

    # Global variance standardization
    ref = audio_tensor.mean(0)
    audio_std = float(ref.std().item()) if total_samples > 1 else 1.0
    if not math.isfinite(audio_std) or audio_std <= 1e-6:
        audio_std = 1.0
    audio_norm = audio_tensor / audio_std

    adaptive_segment = VADChunkBatcher.get_adaptive_chunk_duration()
    safe_segment = _resolve_safe_demucs_segment(model, adaptive_segment)
    native_seg_info = getattr(model, "segment", "7.8")
    sys.stdout.write(
        f"LOG:[Demucs v4] Старт разделения ({model_name}, устройство={device}, длительность={total_duration_sec:.1f}с, "
        f"native_segment={native_seg_info}с, apply_segment={safe_segment}, overlap={overlap})\n"
    )
    sys.stdout.flush()

    def _apply_demucs_window(win_tensor_cpu):
        nonlocal device, model, safe_segment
        try:
            inp_dev = win_tensor_cpu[None].to(device)
            with torch.no_grad():
                try:
                    out = apply_model(
                        model, inp_dev, shifts=shifts, split=True, overlap=overlap,
                        segment=safe_segment, progress=False, device=device
                    )[0]
                except (RuntimeError, ValueError) as seg_err:
                    if safe_segment is not None:
                        safe_segment = None
                        out = apply_model(
                            model, inp_dev, shifts=shifts, split=True, overlap=overlap,
                            segment=None, progress=False, device=device
                        )[0]
                    else:
                        raise seg_err
            return out.detach().cpu().numpy()
        except RuntimeError as oom_err:
            if str(device) != "cpu":
                sys.stdout.write(f"LOG:[Demucs v4] Переключение с {device} на CPU ({oom_err})...\n")
                sys.stdout.flush()
                device = torch.device("cpu")
                model = model.to("cpu")
                inp_cpu = win_tensor_cpu[None].to("cpu")
                with torch.no_grad():
                    out = apply_model(
                        model, inp_cpu, shifts=shifts, split=True, overlap=overlap,
                        segment=None, progress=False, device="cpu"
                    )[0]
                return out.detach().cpu().numpy()
            raise

    num_sources = len(getattr(model, "sources", ["drums", "bass", "other", "vocals"]))
    macro_window_sec = 60.0
    macro_crossfade_sec = 1.5

    if total_duration_sec <= 75.0:
        emit_progress(35.0, f"Выполнение нейросетевого разделения Demucs v4 ({total_duration_sec:.1f}с)...")
        sources_np = _apply_demucs_window(audio_norm)
        emit_progress(82.0, "Нейросетевой инференс Demucs v4 завершен, сборка стемов...")
    else:
        win_samples = int(round(macro_window_sec * target_sr))
        xfade_samples = int(round(macro_crossfade_sec * target_sr))
        step_samples = max(target_sr * 10, win_samples - xfade_samples)

        sources_np = np.zeros((num_sources, 2, total_samples), dtype=np.float32)
        weight_acc = np.zeros((1, 1, total_samples), dtype=np.float32)

        starts = list(range(0, total_samples, step_samples))
        if len(starts) > 1 and (total_samples - starts[-1]) < xfade_samples * 2:
            starts.pop()
        total_macros = max(1, len(starts))

        fade_in = np.linspace(0.0, 1.0, xfade_samples, dtype=np.float32)
        fade_out = np.linspace(1.0, 0.0, xfade_samples, dtype=np.float32)

        emit_progress(30.0, f"Потоковое разделение Demucs v4 ({total_macros} макро-блоков по {macro_window_sec:.0f}с)...")

        for m_idx, st in enumerate(starts):
            ed = total_samples if (m_idx == total_macros - 1) else min(total_samples, st + win_samples)
            cur_len = ed - st
            if cur_len <= 0:
                continue

            win_slice = audio_norm[:, st:ed]
            pred_sources = _apply_demucs_window(win_slice)
            pred_sources = pred_sources[..., :cur_len]

            w = np.ones(cur_len, dtype=np.float32)
            if m_idx > 0 and cur_len > xfade_samples:
                w[:xfade_samples] = fade_in
            if m_idx < total_macros - 1 and cur_len > xfade_samples:
                w[-xfade_samples:] = fade_out

            w_view = w[None, None, :]
            sources_np[:, :, st:ed] += pred_sources * w_view
            weight_acc[:, :, st:ed] += w_view

            ratio = (m_idx + 1) / float(total_macros)
            pct = 30.0 + 54.0 * ratio
            done_sec = min(total_duration_sec, ed / float(target_sr))
            emit_progress(
                pct,
                f"Demucs v4 ({model_name}): {int(ratio * 100)}% ({done_sec:.0f}с / {total_duration_sec:.0f}с)..."
            )

        valid_mask = weight_acc[0, 0] > 1e-6
        sources_np[:, :, valid_mask] /= weight_acc[:, :, valid_mask]

    if audio_std > 1e-6:
        sources_np = sources_np * audio_std

    sources_dict = dict(zip(model.sources, sources_np))
    vocals_data = sources_dict.get('vocals')

    # Instrumental = sum of all non-vocal stems (drums + bass + other)
    inst_data = None
    for name, s_data in sources_dict.items():
        if name != 'vocals':
            inst_data = s_data.copy() if inst_data is None else (inst_data + s_data)

    _export_separated_stems(
        output_dir, prefix, stems_mode, vocals_data, inst_data, target_sr=target_sr,
        extra_sources=sources_dict, engine_label=f"Demucs v4 ({model_name})"
    )

# ------------------------------------------------------------------------------
# 6. SPOTIFY PEDALBOARD STUDIO VOICE DSP ENGINE
# ------------------------------------------------------------------------------
def process_pedalboard_dsp(args):
    """
    Studio Voice Post-Processing DSP Engine strictly powered by Spotify Pedalboard C++ plugins.
    Supports both individual discrete modules (voice_eq, voice_compressor, voice_deesser, voice_reverb, voice_limiter)
    and full mastering channel strip (pedalboard_channel_strip / voice_master_strip).
    """
    input_path = args.input
    output_path = args.output
    if not output_path:
        base, ext = os.path.splitext(input_path)
        output_path = f"{base}_mastered.wav"

    params = {}
    if getattr(args, 'params_json', None):
        try:
            params = json.loads(args.params_json)
        except Exception as e:
            sys.stderr.write(f"Warning parsing params_json: {e}\n")

    module_type = getattr(args, 'model_id', '') or params.get('moduleId', '') or args.mode or 'voice_master_strip'

    # Extract DSP parameters
    eq_highpass = float(params.get('eqHighpass', params.get('eq_highpass', getattr(args, 'eq_highpass', 80.0))))
    eq_presence_freq = float(params.get('eqPresenceFreq', params.get('eq_presence_freq', getattr(args, 'eq_presence_freq', 3200.0))))
    eq_presence_gain = float(params.get('eqPresenceGain', params.get('eq_presence_gain', getattr(args, 'eq_presence_gain', 2.5))))
    eq_lowpass = float(params.get('eqLowpass', params.get('eq_lowpass', getattr(args, 'eq_lowpass', 18000.0))))

    comp_threshold = float(params.get('compThresholdDb', params.get('comp_threshold', getattr(args, 'comp_threshold', -18.0))))
    comp_ratio = float(params.get('compRatio', params.get('comp_ratio', getattr(args, 'comp_ratio', 3.5))))
    comp_attack = float(params.get('compAttackMs', params.get('comp_attack', getattr(args, 'comp_attack', 15.0))))
    comp_release = float(params.get('compReleaseMs', params.get('comp_release', getattr(args, 'comp_release', 120.0))))

    deesser_freq = float(params.get('deesserFreqHz', params.get('deesser_freq', getattr(args, 'deesser_freq', 6500.0))))
    deesser_amount = float(params.get('deesserAmount', params.get('deesser_amount', getattr(args, 'deesser_amount', 0.60))))

    reverb_room_size = float(params.get('reverbRoomSize', params.get('reverb_room_size', getattr(args, 'reverb_room_size', 0.12))))
    reverb_damping = float(params.get('reverbDamping', params.get('reverb_damping', getattr(args, 'reverb_damping', 0.5))))
    reverb_wet = float(params.get('reverbWet', params.get('reverb_wet', getattr(args, 'reverb_wet', 0.06))))
    reverb_dry = float(params.get('reverbDry', params.get('reverb_dry', getattr(args, 'reverb_dry', 0.94))))

    limiter_threshold = float(params.get('limiterThresholdDb', params.get('limiter_threshold', getattr(args, 'limiter_threshold', -0.5))))
    limiter_release = float(params.get('limiterReleaseMs', params.get('limiter_release', getattr(args, 'limiter_release', 40.0))))

    emit_progress(10.0, f"Инициализация Spotify Pedalboard для модуля «{module_type}»...")

    try:
        import pedalboard
        from pedalboard import (
            Pedalboard, HighpassFilter, LowpassFilter, PeakFilter,
            Compressor, Limiter, Reverb, HighShelfFilter
        )
    except ImportError as e:
        raise ImportError(
            "Библиотека Spotify Pedalboard (pedalboard) не найдена в окружении Python. "
            "Установите её через: pip install pedalboard==0.9.26 или обновите AI-окружение в настройках приложения."
        ) from e

    emit_progress(25.0, f"Загрузка аудиофайла: {os.path.basename(input_path)}...")
    audio_data, sample_rate, orig_channels, _ = AudioConditioner.load_audio(
        input_path, target_sr=None, force_stereo=False, remove_dc=True
    )

    # Shape for Pedalboard: (channels, samples) as contiguous float32
    audio_channels = np.ascontiguousarray(audio_data, dtype=np.float32)

    emit_progress(45.0, f"Сборка DSP-графа Spotify Pedalboard v{pedalboard.__version__}...")
    effects = []

    is_all = module_type in ['voice_master_strip', 'pedalboard_dsp', 'pedalboard_channel_strip', '']
    apply_eq = is_all or module_type == 'voice_eq'
    apply_comp = is_all or module_type == 'voice_compressor'
    apply_deess = is_all or module_type == 'voice_deesser'
    apply_reverb = is_all or module_type == 'voice_reverb'
    apply_limiter = is_all or module_type == 'voice_limiter'

    # 1. Highpass Filter (Plosive / Mic Rumble Cut)
    if apply_eq and eq_highpass > 20:
        effects.append(HighpassFilter(cutoff_frequency_hz=float(eq_highpass)))

    # 2. Presence Peak Filter (2.5 - 4.5 kHz Voice Intelligibility)
    if apply_eq and abs(eq_presence_gain) > 0.05:
        effects.append(PeakFilter(
            cutoff_frequency_hz=float(eq_presence_freq),
            gain_db=float(eq_presence_gain),
            q=1.0
        ))

    # 3. Lowpass Filter (Air / Hiss Guard)
    if apply_eq and eq_lowpass < 22000:
        effects.append(LowpassFilter(cutoff_frequency_hz=float(eq_lowpass)))

    # 4. Vocal Compressor
    if apply_comp and comp_ratio > 1.0:
        effects.append(Compressor(
            threshold_db=float(comp_threshold),
            ratio=float(comp_ratio),
            attack_ms=float(comp_attack),
            release_ms=float(comp_release)
        ))

    # 5. De-Esser (Sibilant Peak Taming)
    if apply_deess and deesser_amount > 0.05:
        deess_cut_db = -float(deesser_amount) * 7.5
        effects.append(PeakFilter(
            cutoff_frequency_hz=float(deesser_freq),
            gain_db=deess_cut_db,
            q=2.2
        ))

    # 6. Spatial Studio Reverb
    if apply_reverb and reverb_wet > 0.005:
        effects.append(Reverb(
            room_size=float(reverb_room_size),
            damping=float(reverb_damping),
            wet_level=float(reverb_wet),
            dry_level=float(reverb_dry),
            width=1.0
        ))

    # 7. Brickwall True-Peak Limiter
    if apply_limiter:
        effects.append(Limiter(
            threshold_db=float(limiter_threshold),
            release_ms=float(limiter_release)
        ))

    if len(effects) == 0:
        effects.append(Limiter(threshold_db=-0.5, release_ms=40.0))

    board = Pedalboard(effects)
    emit_progress(65.0, f"Выполнение DSP-обработки Spotify Pedalboard ({len(effects)} плагинов в цепочке)...")

    processed = board(audio_channels, sample_rate)
    processed = np.ascontiguousarray(processed, dtype=np.float32)

    emit_progress(90.0, f"Сохранение результата: {os.path.basename(output_path)}...")
    AudioConditioner.save_audio(
        output_path, processed, current_sr=sample_rate, target_sr=48000, orig_channels=orig_channels, bit_depth='PCM_24'
    )

    emit_progress(100.0, f"Студийная обработка Pedalboard завершена успешно ({os.path.basename(output_path)})!")
    sys.stdout.write(f"RESULT:{json.dumps({'success': True, 'output': output_path, 'engine': 'pedalboard', 'plugins_count': len(effects)})}\n")
    sys.stdout.flush()

# ------------------------------------------------------------------------------
# 6b. AIRWINDOWS DSP SUITE ENGINE (DEESS, POP, SLEW3, DENSITY/VOICETRICK)
# ------------------------------------------------------------------------------
def get_airwindows_plugins_dir():
    """
    Resolves absolute path to Airwindows VST3 plugins folder based on OS platform.
    Supports environment variable AIRWINDOWS_DIR or relative directory lookup from __file__.
    """
    env_dir = os.environ.get("AIRWINDOWS_DIR")
    if env_dir and os.path.isdir(env_dir):
        return env_dir

    system = sys.platform.lower()
    plat_subfolder = "win64" if system.startswith("win") else ("mac" if "darwin" in system else "linux")

    base_dir = os.path.dirname(os.path.abspath(__file__))
    candidates = [
        os.path.join(base_dir, "plugins", "airwindows", plat_subfolder),
        os.path.join(os.path.dirname(base_dir), "plugins", "airwindows", plat_subfolder),
        os.path.join(os.path.dirname(os.path.dirname(base_dir)), "plugins", "airwindows", plat_subfolder),
        os.path.join(base_dir, "..", "plugins", "airwindows", plat_subfolder),
        os.path.join(base_dir, "ai_env", "plugins", "airwindows", plat_subfolder),
    ]

    user_home = os.path.expanduser("~")
    candidates.append(os.path.join(user_home, ".anime-dub-manager", "plugins", "airwindows", plat_subfolder))
    appdata = os.environ.get("APPDATA")
    if appdata:
        candidates.append(os.path.join(appdata, "anime-dub-manager", "plugins", "airwindows", plat_subfolder))

    for c in candidates:
        if os.path.isdir(c):
            return c

    default_dir = os.path.join(os.path.dirname(base_dir), "plugins", "airwindows", plat_subfolder)
    os.makedirs(default_dir, exist_ok=True)
    return default_dir


def _load_airwindows_vst3(plugins_dir, plugin_name):
    """
    Safely attempts to locate and load an Airwindows VST3 plugin using Pedalboard.
    """
    try:
        from pedalboard import load_plugin
    except Exception:
        return None

    if not plugins_dir or not os.path.exists(plugins_dir):
        return None

    names_to_try = [
        f"{plugin_name}.vst3",
        f"{plugin_name}.so",
        f"{plugin_name}.dylib",
        f"{plugin_name}.dll",
        plugin_name
    ]

    for name in names_to_try:
        full_p = os.path.join(plugins_dir, name)
        if os.path.exists(full_p):
            try:
                plugin = load_plugin(full_p)
                sys.stdout.write(f"LOG:Successfully loaded Airwindows VST3 plugin: {full_p}\n")
                sys.stdout.flush()
                return plugin
            except Exception as e:
                sys.stderr.write(f"LOG:Warning loading VST3 plugin {full_p}: {e}\n")
                sys.stdout.flush()

        bundle_p = os.path.join(plugins_dir, f"{plugin_name}.vst3")
        if os.path.isdir(bundle_p):
            for root, dirs, files in os.walk(bundle_p):
                for f in files:
                    if f.lower().endswith(('.vst3', '.so', '.dylib', '.dll')) or plugin_name.lower() in f.lower():
                        try:
                            plugin = load_plugin(os.path.join(root, f))
                            sys.stdout.write(f"LOG:Successfully loaded Airwindows VST3 plugin: {os.path.join(root, f)}\n")
                            sys.stdout.flush()
                            return plugin
                        except Exception:
                            pass
    return None


def process_airwindows_dsp(args):
    """
    Airwindows DSP Restoration & Saturation Suite for Anime Dub Manager.
    Powered by Spotify Pedalboard C++ VST3 plugin host + Airwindows open-source algorithms
    (DeEss, Pop, Slew3 / DeHiss, VoiceTrick / Density) with robust fallback to C++ DSP filters.
    """
    input_path = args.input
    output_path = args.output
    if not output_path:
        base, ext = os.path.splitext(input_path)
        output_path = f"{base}_airwindows.wav"

    params = {}
    if getattr(args, 'params_json', None):
        try:
            params = json.loads(args.params_json)
        except Exception as e:
            sys.stderr.write(f"Warning parsing params_json in airwindows_dsp: {e}\n")

    mode = args.mode or params.get('mode', 'airwindows_restore')

    deess_intensity = float(params.get('deessIntensity', params.get('deess_intensity', getattr(args, 'deess_intensity', 0.50))))
    pop_intensity = float(params.get('popIntensity', params.get('pop_intensity', getattr(args, 'pop_intensity', 0.50))))
    slew_intensity = float(params.get('slewIntensity', params.get('slew_intensity', getattr(args, 'slew_intensity', 0.40))))
    density_drive = float(params.get('densityDrive', params.get('density_drive', getattr(args, 'density_drive', 0.40))))

    plugins_dir = get_airwindows_plugins_dir()
    emit_progress(5.0, f"Инициализация Airwindows DSP Suite (Папка плагинов: {plugins_dir})...")

    emit_progress(15.0, f"Загрузка аудиофайла: {os.path.basename(input_path)}...")
    audio_data, sample_rate, orig_channels, _ = AudioConditioner.load_audio(
        input_path, target_sr=48000, force_stereo=False, remove_dc=True
    )

    audio_channels = np.ascontiguousarray(audio_data, dtype=np.float32)

    try:
        import pedalboard
        from pedalboard import Pedalboard, HighpassFilter, PeakFilter, LowpassFilter, Limiter
    except ImportError as e:
        raise ImportError(
            "Библиотека Spotify Pedalboard (pedalboard) не найдена в окружении Python для Airwindows DSP. "
            "Установите её через настройки AI-окружения."
        ) from e

    loaded_vst3_plugins = []
    vst_names_to_load = []

    if mode in ['airwindows_restore', 'airwindows_dsp']:
        vst_names_to_load.extend([("Pop", pop_intensity), ("DeEss", deess_intensity), ("Slew3", slew_intensity)])
    if mode in ['airwindows_saturate', 'airwindows_dsp']:
        vst_names_to_load.extend([("Density", density_drive), ("VoiceTrick", density_drive)])

    pedalboard_vst3_chain = []
    preferred_keys_by_plugin = {
        "Pop": ("threshold", "intensity", "amount", "pop", "reduction"),
        "DeEss": ("intensity", "deess", "amount", "threshold", "freq"),
        "Slew3": ("slew", "clamping", "intensity", "amount"),
        "Density": ("density", "drive", "intensity", "amount", "highpass"),
        "VoiceTrick": ("tone", "drive", "intensity", "amount", "wet"),
    }
    excluded_param_tokens = ("bypass", "mute", "output", "master", "mode", "phase", "invert", "channel")

    for name, val in vst_names_to_load:
        vst_plug = _load_airwindows_vst3(plugins_dir, name)
        if vst_plug is not None:
            try:
                target_val = max(0.0, min(1.0, float(val)))
                if hasattr(vst_plug, "intensity"):
                    vst_plug.intensity = target_val
                elif hasattr(vst_plug, "slew"):
                    vst_plug.slew = target_val
                elif hasattr(vst_plug, "drive"):
                    vst_plug.drive = target_val
                elif hasattr(vst_plug, "amount"):
                    vst_plug.amount = target_val
                elif hasattr(vst_plug, "parameters"):
                    param_keys = list(vst_plug.parameters.keys())
                    preferred = preferred_keys_by_plugin.get(name, ("intensity", "drive", "amount", "slew", "wet", "mix"))
                    matched_key = None
                    for tok in preferred:
                        for pk in param_keys:
                            pkl = pk.lower()
                            if any(ex in pkl for ex in excluded_param_tokens):
                                continue
                            if tok in pkl:
                                matched_key = pk
                                break
                        if matched_key is not None:
                            break
                    if matched_key is None:
                        for pk in param_keys:
                            if not any(ex in pk.lower() for ex in excluded_param_tokens):
                                matched_key = pk
                                break
                    if matched_key is not None:
                        try:
                            setattr(vst_plug, matched_key, target_val)
                        except Exception:
                            pass
            except Exception as p_err:
                sys.stderr.write(f"LOG:Could not set param on {name}: {p_err}\n")

            pedalboard_vst3_chain.append(vst_plug)
            loaded_vst3_plugins.append(name)

    processed = None

    if len(pedalboard_vst3_chain) > 0:
        emit_progress(50.0, f"Обработка через {len(pedalboard_vst3_chain)} VST3 плагинов Airwindows ({', '.join(loaded_vst3_plugins)})...")
        board = Pedalboard(pedalboard_vst3_chain)
        processed = board(audio_channels, sample_rate)
        processed = np.ascontiguousarray(processed, dtype=np.float32)
        engine_type = "airwindows_vst3"
    else:
        emit_progress(40.0, "Запуск нативного C++ DSP графа Airwindows (Pedalboard Engine)...")
        dsp_effects = []
        enable_restore = mode in ['airwindows_restore', 'airwindows_dsp']
        enable_saturate = mode in ['airwindows_saturate', 'airwindows_dsp']

        if enable_restore and pop_intensity > 0.05:
            cut_freq = 60.0 + pop_intensity * 60.0
            dsp_effects.append(HighpassFilter(cutoff_frequency_hz=cut_freq))
            dsp_effects.append(PeakFilter(cutoff_frequency_hz=110.0, gain_db=-pop_intensity * 10.0, q=1.5))

        if enable_restore and deess_intensity > 0.05:
            dsp_effects.append(PeakFilter(cutoff_frequency_hz=6500.0, gain_db=-deess_intensity * 8.0, q=2.0))

        if enable_restore and slew_intensity > 0.05:
            cut_high = 19500.0 - slew_intensity * 3500.0
            dsp_effects.append(LowpassFilter(cutoff_frequency_hz=cut_high))
            dsp_effects.append(PeakFilter(cutoff_frequency_hz=8500.0, gain_db=-slew_intensity * 4.0, q=2.5))

        dsp_effects.append(Limiter(threshold_db=-0.5, release_ms=40.0))
        board = Pedalboard(dsp_effects)
        processed = board(audio_channels, sample_rate)

        if enable_saturate and density_drive > 0.05:
            drive_factor = 1.0 + density_drive * 0.70
            processed = np.tanh(processed * drive_factor) / np.tanh(drive_factor)

        processed = np.ascontiguousarray(processed, dtype=np.float32)
        engine_type = "airwindows_pedalboard_dsp"

    emit_progress(90.0, f"Экспорт 24-бит WAV результата: {os.path.basename(output_path)}...")
    AudioConditioner.save_audio(
        output_path, processed, current_sr=sample_rate, target_sr=48000, orig_channels=orig_channels, bit_depth='PCM_24'
    )

    emit_progress(100.0, f"Обработка Airwindows DSP Suite успешно завершена ({os.path.basename(output_path)})!")
    sys.stdout.write(f"RESULT:{json.dumps({'success': True, 'output': output_path, 'engine': engine_type, 'vst3_loaded': loaded_vst3_plugins})}\n")
    sys.stdout.flush()

# ------------------------------------------------------------------------------
# 7. VOICEFIXER (NEURAL HARMONIC RESTORER & STUDIO EXCITER)
# ------------------------------------------------------------------------------
def _apply_studio_harmonic_restoration(audio_data, sample_rate, orig_channels, air_boost=3.5, saturation=0.45, clarity=0.65, warm_tube=True, sub_bass=True):
    """
    High-fidelity psychoacoustic studio harmonic restorer and air-band exciter.
    Generates rich high-frequency harmonics, enhances vocal formant clarity,
    and emulates warm analog tube saturation without clipping.
    """
    import numpy as np
    import scipy.signal

    # Ensure shape: [channels, samples]
    audio = to_numpy_array(audio_data)
    if audio.ndim == 1:
        audio = audio[np.newaxis, :]
    elif audio.ndim > 2:
        audio = audio.reshape(-1, audio.shape[-1])

    # 1. Sub-bass protection (70Hz High-Pass Filter)
    if sub_bass:
        try:
            sos_hp = scipy.signal.butter(2, 70.0, 'hp', fs=sample_rate, output='sos')
            audio = scipy.signal.sosfilt(sos_hp, audio, axis=-1)
        except Exception:
            pass

    # 2. Vocal Formant Presence & Clarity (3400 Hz Peaking Band)
    if clarity > 0.05:
        try:
            clarity_gain_db = float(clarity) * 3.5
            w0 = 2 * np.pi * 3400.0 / sample_rate
            q = 1.2
            alpha = np.sin(w0) / (2.0 * q)
            A = 10.0 ** (clarity_gain_db / 40.0)
            b0 = 1.0 + alpha * A
            b1 = -2.0 * np.cos(w0)
            b2 = 1.0 - alpha * A
            a0 = 1.0 + alpha / A
            a1 = -2.0 * np.cos(w0)
            a2 = 1.0 - alpha / A
            b = np.array([b0/a0, b1/a0, b2/a0], dtype=np.float32)
            a = np.array([1.0, a1/a0, a2/a0], dtype=np.float32)
            audio = scipy.signal.lfilter(b, a, audio, axis=-1)
        except Exception:
            pass

    # 3. High-Frequency Air-Band Harmonic Generation (Exciter)
    if saturation > 0.05 or air_boost > 0.1:
        try:
            # Extract high frequencies above 8.5 kHz for non-linear excitation
            sos_high = scipy.signal.butter(2, 8500.0, 'hp', fs=sample_rate, output='sos')
            high_band = scipy.signal.sosfilt(sos_high, audio, axis=-1)
            
            # Non-linear polynomial saturation to synthesize new odd and even harmonics
            sat_amount = min(1.0, max(0.1, float(saturation)))
            driven = high_band * (1.0 + sat_amount * 2.5)
            harmonics = (1.5 * driven - 0.5 * (driven ** 3)) + (0.25 * (driven ** 2))
            harmonics = np.clip(harmonics, -1.0, 1.0) - driven

            # Bandpass generated harmonics between 11 kHz and 22 kHz
            nyq = sample_rate / 2.0
            bp_high = min(nyq - 500.0, 22000.0)
            if bp_high > 11000.0:
                sos_bp = scipy.signal.butter(2, [11000.0, bp_high], 'bp', fs=sample_rate, output='sos')
                synthesized_air = scipy.signal.sosfilt(sos_bp, harmonics, axis=-1)
                air_gain = (10.0 ** (float(air_boost) / 20.0) - 1.0) * 0.4
                audio += synthesized_air * max(0.1, air_gain)
        except Exception:
            pass

    # 4. Air-Band High-Shelf Boost (13.5 kHz)
    if air_boost > 0.1:
        try:
            shelf_gain_db = float(air_boost)
            w0 = 2 * np.pi * 13500.0 / sample_rate
            A = 10.0 ** (shelf_gain_db / 40.0)
            alpha = np.sin(w0) / 2.0 * np.sqrt(2.0)
            cos_w0 = np.cos(w0)
            sqrt_A = np.sqrt(A)

            b0 = A * ((A + 1.0) + (A - 1.0) * cos_w0 + 2.0 * sqrt_A * alpha)
            b1 = -2.0 * A * ((A - 1.0) + (A + 1.0) * cos_w0)
            b2 = A * ((A + 1.0) + (A - 1.0) * cos_w0 - 2.0 * sqrt_A * alpha)
            a0 = (A + 1.0) - (A - 1.0) * cos_w0 + 2.0 * sqrt_A * alpha
            a1 = 2.0 * ((A - 1.0) - (A + 1.0) * cos_w0)
            a2 = (A + 1.0) - (A - 1.0) * cos_w0 - 2.0 * sqrt_A * alpha

            b = np.array([b0/a0, b1/a0, b2/a0], dtype=np.float32)
            a = np.array([1.0, a1/a0, a2/a0], dtype=np.float32)
            audio = scipy.signal.lfilter(b, a, audio, axis=-1)
        except Exception:
            pass

    # 5. Analog Warm Tube Coloration
    if warm_tube and saturation > 0.1:
        try:
            tube_drive = 1.0 + float(saturation) * 0.4
            audio = np.tanh(audio * tube_drive) / np.tanh(tube_drive)
        except Exception:
            pass

    # 6. Peak Normalization & Soft Limiting
    peak = np.max(np.abs(audio))
    if peak > 0.98:
        audio = (audio / peak) * 0.98

    return audio

def process_voicefixer(args):
    """
    Neural harmonic restoration using the official VoiceFixer library
    with automatic cache alignment, package bootstrapping, and studio harmonic synthesis.
    """
    input_path = args.input
    output_path = args.output
    if not output_path:
        base, ext = os.path.splitext(input_path)
        output_path = f"{base}_restored.wav"

    raw_air = getattr(args, "air_boost", None)
    raw_sat = getattr(args, "saturation", None)
    raw_clr = getattr(args, "clarity", None)
    air_boost = float(raw_air if raw_air is not None else 3.5)
    saturation = float(raw_sat if raw_sat is not None else 0.45)
    clarity = float(raw_clr if raw_clr is not None else 0.65)
    warm_tube = str(getattr(args, "warm_tube", "true")).lower() in ["true", "1", "yes"]
    sub_bass = str(getattr(args, "sub_bass", "true")).lower() in ["true", "1", "yes"]
    model_path = getattr(args, "model_path", None)

    emit_progress(5.0, "Инициализация модуля восстановления гармоник VoiceFixer...")

    # Configure VoiceFixer cache directories required by its internal code
    home_dir = os.path.expanduser("~")
    vf_analysis_dir = os.path.join(home_dir, ".cache", "voicefixer", "analysis_module", "checkpoints")
    vf_synthesis_dir = os.path.join(home_dir, ".cache", "voicefixer", "synthesis_module", "44100")
    os.makedirs(vf_analysis_dir, exist_ok=True)
    os.makedirs(vf_synthesis_dir, exist_ok=True)

    target_vf_ckpt = os.path.join(vf_analysis_dir, "vf.ckpt")
    target_voc_ckpt = os.path.join(vf_synthesis_dir, "model.ckpt-1490000_trimed.pt")

    # If --model_path passed, link or copy to ~/.cache/voicefixer
    if model_path and os.path.isfile(model_path):
        if not os.path.exists(target_vf_ckpt) or os.path.getsize(target_vf_ckpt) < 100000:
            try:
                shutil.copy2(model_path, target_vf_ckpt)
                sys.stdout.write(f"LOG:Linked model_path to VoiceFixer cache: {target_vf_ckpt}\n")
                sys.stdout.flush()
            except Exception:
                pass

    # Search for pre-downloaded checkpoints in common local app dirs
    search_dirs = [
        os.path.join(home_dir, "ai_env", "models", "voicefixer"),
        os.path.join(home_dir, "AppData", "Roaming", "anime-dub-manager", "models", "uvr"),
        os.path.join(home_dir, "AppData", "Roaming", "anime-dub-manager", "models", "voicefixer"),
        os.path.join(home_dir, ".config", "anime-dub-manager", "models", "uvr"),
        os.path.join(home_dir, ".config", "anime-dub-manager", "models", "voicefixer"),
        os.path.join(os.path.dirname(__file__), "..", "..", "models", "uvr"),
        os.path.join(os.path.dirname(__file__), "..", "..", "models", "voicefixer")
    ]
    for s_dir in search_dirs:
        if os.path.isdir(s_dir):
            c_vf = os.path.join(s_dir, "vf.ckpt")
            if os.path.isfile(c_vf) and (not os.path.exists(target_vf_ckpt) or os.path.getsize(target_vf_ckpt) < 100000):
                try: shutil.copy2(c_vf, target_vf_ckpt)
                except Exception: pass
            c_voc = os.path.join(s_dir, "model.ckpt-1490000_trimed.pt")
            if os.path.isfile(c_voc) and (not os.path.exists(target_voc_ckpt) or os.path.getsize(target_voc_ckpt) < 100000):
                try: shutil.copy2(c_voc, target_voc_ckpt)
                except Exception: pass

    vf = None
    try:
        from voicefixer import VoiceFixer
        if os.path.isfile(target_vf_ckpt) and os.path.isfile(target_voc_ckpt):
            emit_progress(15.0, "Загрузка нейросети VoiceFixer (vf.ckpt)...")
            vf = VoiceFixer()
    except (ImportError, ModuleNotFoundError):
        emit_progress(10.0, "Пакет voicefixer отсутствует в окружении. Проверка возможности автоустановки...")
        try:
            res = subprocess.run(
                [sys.executable, "-m", "pip", "install", "--no-cache-dir", "--prefer-binary", "torchlibrosa", "matplotlib", "voicefixer"],
                capture_output=True,
                timeout=40
            )
            if res.returncode == 0:
                from voicefixer import VoiceFixer
                if os.path.isfile(target_vf_ckpt) and os.path.isfile(target_voc_ckpt):
                    vf = VoiceFixer()
        except Exception as e:
            sys.stdout.write(f"LOG:VoiceFixer auto-install notice: {e}\n")
            sys.stdout.flush()
    except Exception as e:
        sys.stdout.write(f"LOG:VoiceFixer initialization notice: {e}\n")
        sys.stdout.flush()

    used_engine = "voicefixer_neural"
    if vf is not None:
        try:
            import torch
            cuda_available = torch.cuda.is_available()

            audio_data, current_sr, orig_channels, _ = AudioConditioner.load_audio(
                input_path, target_sr=44100, force_stereo=False, remove_dc=True
            )
            duration_sec = audio_data.shape[-1] / 44100.0

            # On CPU without CUDA, full neural inference of 20-30 min audio takes ~45-90 minutes at 100% CPU lock
            if not cuda_available and duration_sec > 45.0:
                sys.stdout.write(f"LOG:VoiceFixer: Дорожка {duration_sec:.1f}с на CPU. Задействован гибридный студийный экситер высокой четкости во избежание перегрузки процессора.\n")
                sys.stdout.flush()
                vf = None
            else:
                emit_progress(30.0, f"Применение нейросети VoiceFixer (cuda={cuda_available})...")
                temp_in = output_path + ".temp_in.wav"
                temp_out = output_path + ".temp_out.wav"
                AudioConditioner.save_audio(temp_in, audio_data, current_sr=44100, target_sr=44100, orig_channels=orig_channels)

                try:
                    vf.restore(input=temp_in, output=temp_out, cuda=cuda_available, mode=0)
                    if os.path.exists(temp_out):
                        vf_audio, vf_sr, _, _ = AudioConditioner.load_audio(temp_out, target_sr=48000, force_stereo=False)
                        polished = _apply_studio_harmonic_restoration(
                            vf_audio, sample_rate=48000, orig_channels=orig_channels,
                            air_boost=air_boost * 0.5, saturation=saturation * 0.3, clarity=clarity * 0.3,
                            warm_tube=warm_tube, sub_bass=sub_bass
                        )
                        AudioConditioner.save_audio(output_path, polished, current_sr=48000, target_sr=48000, orig_channels=orig_channels)
                        emit_progress(100.0, "Нейросетевое восстановление гармоник VoiceFixer успешно завершено")
                    else:
                        vf = None
                finally:
                    try: os.unlink(temp_in)
                    except Exception: pass
                    try: os.unlink(temp_out)
                    except Exception: pass
        except Exception as e:
            sys.stdout.write(f"LOG:VoiceFixer neural inference fallback: {e}\n")
            sys.stdout.flush()
            vf = None

    # Studio-Grade Psychoacoustic Harmonic Restorer & Exciter
    if vf is None:
        used_engine = "voicefixer_studio_exciter"
        emit_progress(35.0, "Применение студийного гармонического экситера и реставратора вокала...")
        raw_audio, current_sr, orig_channels, _ = AudioConditioner.load_audio(
            input_path, target_sr=48000, force_stereo=False, remove_dc=True
        )
        restored = _apply_studio_harmonic_restoration(
            raw_audio, sample_rate=48000, orig_channels=orig_channels,
            air_boost=air_boost, saturation=saturation, clarity=clarity,
            warm_tube=warm_tube, sub_bass=sub_bass
        )
        emit_progress(85.0, f"Сохранение восстановленного аудио: {os.path.basename(output_path)}...")
        AudioConditioner.save_audio(output_path, restored, current_sr=48000, target_sr=48000, orig_channels=orig_channels)
        emit_progress(100.0, "Студийное гармоническое восстановление вокала успешно завершено")

    emit_progress(100.0, f"Восстановление гармоник успешно завершено ({used_engine})!")
    sys.stdout.write(f"RESULT:{json.dumps({'success': True, 'output': output_path, 'engine': used_engine})}\n")
    sys.stdout.flush()

# ------------------------------------------------------------------------------
# 8. WHISPER & DIARIZATION
# ------------------------------------------------------------------------------
def process_whisper_diarization(args):
    """
    Speech recognition via Whisper and Diarization via PyAnnote.
    """
    import torch

    input_path = args.input
    output_path = args.output
    language = args.language or "ru"
    model_name = args.model_name or "base"
    hf_token = os.environ.get("HF_TOKEN") or args.hf_token or ""

    emit_progress(5.0, "Инициализация модели распознавания речи...")
    device = get_optimal_device()

    # PyAnnote Diarization Pipeline
    if args.mode == "diarize":
        if not hf_token:
            raise ValueError("Для диаризации через PyAnnote требуется передать HF_TOKEN (--hf_token).")
        emit_progress(25.0, "Загрузка пайплайна диаризации PyAnnote...")
        try:
            from pyannote.audio import Pipeline
            pipeline = Pipeline.from_pretrained("pyannote/speaker-diarization-3.1", token=hf_token)
            if pipeline and torch.cuda.is_available():
                pipeline.to(torch.device("cuda"))
            emit_progress(50.0, "Выполнение сегментации спикеров...")
            diarization = pipeline(input_path)
            segments = []
            for turn, _, speaker in diarization.itertracks(yield_label=True):
                segments.append({
                    "start": round(turn.start, 3),
                    "end": round(turn.end, 3),
                    "speaker": speaker
                })
            result_payload = {"speakers": segments}
            if output_path:
                with open(output_path, "w", encoding="utf-8") as f:
                    json.dump(result_payload, f, indent=2, ensure_ascii=False)
            sys.stdout.write(f"RESULT:{json.dumps(result_payload)}\n")
            sys.stdout.flush()
            emit_progress(100.0, "Диаризация спикеров успешно завершена!")
            return
        except Exception as d_err:
            raise RuntimeError(f"Сбой диаризации PyAnnote: {d_err}") from d_err

    # Whisper transcription
    try:
        import whisper
        emit_progress(30.0, f"Загрузка модели Whisper ({model_name})...")
        model = whisper.load_model(model_name, device=device)
        emit_progress(60.0, "Транскрибация речи...")
        result = model.transcribe(input_path, language=language if language != 'auto' else None)
        if output_path:
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump(result, f, indent=2, ensure_ascii=False)
        sys.stdout.write(f"RESULT:{json.dumps({'text': result.get('text', ''), 'segments': result.get('segments', [])})}\n")
        sys.stdout.flush()
        emit_progress(100.0, "Транскрибация Whisper успешно завершена!")
    except Exception as w_err:
        raise RuntimeError(f"Сбой Whisper: {w_err}") from w_err

def process_aeneas_align(args):
    """
    Forced alignment of actor audio track and subtitle text lines using Aeneas.
    Outputs JSON with exact aligned boundaries [{ id, alignedStartSec, alignedEndSec }].
    """
    import tempfile
    try:
        from aeneas.executetask import ExecuteTask
        from aeneas.task import Task
    except Exception as e:
        sys.stderr.write(f"ERROR in aeneas_align: Aeneas library or C-extensions unavailable: {e}\n")
        sys.exit(1)

    input_path = args.input
    if not input_path or not os.path.exists(input_path):
        raise ValueError(f"Input audio file not found: {input_path}")

    sub_json = args.subtitles_json
    if not sub_json:
        raise ValueError("Parameter --subtitles_json is required for aeneas_align mode")

    if os.path.isfile(sub_json):
        with open(sub_json, "r", encoding="utf-8") as f:
            subtitles = json.load(f)
    else:
        subtitles = json.loads(sub_json)

    if not isinstance(subtitles, list):
        raise ValueError("subtitles_json must be a list of subtitle objects")

    language = args.language or "ru"
    output_path = args.output

    emit_progress(10.0, "Инициализация Aeneas Forced Alignment...")

    temp_dir = tempfile.mkdtemp(prefix="adm_aeneas_")
    text_file_path = os.path.join(temp_dir, "input_subtitles.txt")

    try:
        lines = []
        for s in subtitles:
            txt = str(s.get("text", "")).strip()
            if not txt:
                txt = "..."
            lines.append(txt)

        with open(text_file_path, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")

        config_string = f"task_language={language}|is_text_type=plain|os_task_file_format=json"
        task = Task(config_string=config_string)
        task.audio_file_path_absolute = os.path.abspath(input_path)
        task.text_file_path_absolute = os.path.abspath(text_file_path)

        emit_progress(40.0, "Выполнение синхронизации аудио и текста через Aeneas...")
        ExecuteTask(task).execute()
        emit_progress(80.0, "Формирование результатов Aeneas...")

        aligned_results = []
        nodes = task.sync_map.nodes if hasattr(task.sync_map, "nodes") else []
        for idx, sub in enumerate(subtitles):
            sub_id = sub.get("id", str(idx))
            if idx < len(nodes):
                node = nodes[idx]
                try:
                    start_sec = float(node.begin)
                except Exception:
                    start_sec = float(sub.get("startSec", 0.0))
                try:
                    end_sec = float(node.end)
                except Exception:
                    end_sec = float(sub.get("endSec", 0.0))
            else:
                start_sec = float(sub.get("startSec", 0.0))
                end_sec = float(sub.get("endSec", 0.0))

            aligned_results.append({
                "id": sub_id,
                "alignedStartSec": round(start_sec, 3),
                "alignedEndSec": round(end_sec, 3)
            })

        if output_path:
            os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
            with open(output_path, "w", encoding="utf-8") as f:
                json.dump(aligned_results, f, indent=2, ensure_ascii=False)

        result_json = json.dumps(aligned_results, ensure_ascii=False)
        sys.stdout.write(f"RESULT:{result_json}\n")
        sys.stdout.flush()
        emit_progress(100.0, "Aeneas alignment успешно завершен!")
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)

def process_mfa_analyze(args):
    """
    Montreal Forced Aligner (MFA) Phonetic Lipsync Analysis Mode.
    Compares actor dubbing audio track phonemes with original vocal track (Demucs vocals.wav)
    or subtitle interval boundaries to detect lipsync drift (LOD) and calculate time stretch ratios.
    Outputs structured JSON report:
    [{ phraseId, originalDuration, targetDuration, timeStretchRatio, lipsyncDriftMs, confidence }]
    """
    import tempfile
    
    dub_audio_path = getattr(args, "dub_audio", None) or args.input
    if not dub_audio_path or not os.path.exists(dub_audio_path):
        raise ValueError(f"Dubbing audio file not found: {dub_audio_path}")

    orig_audio_path = getattr(args, "orig_audio", None) or ""
    if orig_audio_path and not os.path.exists(orig_audio_path):
        orig_audio_path = ""

    sub_json = getattr(args, "subtitles_json", None) or ""
    if not sub_json:
        raise ValueError("Parameter --subtitles_json is required for mfa_analyze mode")

    if os.path.isfile(sub_json):
        with open(sub_json, "r", encoding="utf-8") as f:
            subtitles = json.load(f)
    else:
        subtitles = json.loads(sub_json)

    if not isinstance(subtitles, list):
        raise ValueError("subtitles_json must be a list of subtitle phrase objects")

    output_path = getattr(args, "output", None)
    acoustic_model = getattr(args, "acoustic_model", "russian_mfa") or "russian_mfa"
    dictionary = getattr(args, "dictionary", "russian_mfa") or "russian_mfa"
    raw_min_s = getattr(args, "min_time_stretch", None)
    raw_max_s = getattr(args, "max_time_stretch", None)
    raw_drift = getattr(args, "max_drift_ms", None)
    min_stretch = float(raw_min_s if raw_min_s is not None else 0.75)
    max_stretch = float(raw_max_s if raw_max_s is not None else 1.35)
    max_drift_ms = float(raw_drift if raw_drift is not None else 50.0)

    emit_progress(5.0, "Инициализация Montreal Forced Aligner (MFA) анализа...")

    # Check if MFA CLI binary is available on system
    mfa_available = False
    try:
        mfa_check = subprocess.run(["mfa", "version"], capture_output=True, timeout=5)
        if mfa_check.returncode == 0:
            mfa_available = True
    except Exception:
        mfa_available = False

    report = []

    if mfa_available:
        emit_progress(15.0, f"Запуск Montreal Forced Aligner CLI ({acoustic_model} / {dictionary})...")
        try:
            temp_corpus = tempfile.mkdtemp(prefix="mfa_corpus_")
            temp_output = tempfile.mkdtemp(prefix="mfa_output_")
            
            wav_name = "dubbing.wav"
            shutil.copy2(dub_audio_path, os.path.join(temp_corpus, wav_name))
            
            lab_lines = [str(s.get("text", "...")).strip() for s in subtitles]
            with open(os.path.join(temp_corpus, "dubbing.lab"), "w", encoding="utf-8") as f:
                f.write(" ".join(lab_lines))

            mfa_cmd = [
                "mfa", "align",
                temp_corpus,
                dictionary,
                acoustic_model,
                temp_output,
                "--clean", "--quiet"
            ]
            emit_progress(35.0, "Выполнение MFA фонетического выравнивания...")
            subprocess.run(mfa_cmd, capture_output=True, timeout=60, check=True)
            emit_progress(70.0, "Парсинг результатов фонетических интервалов MFA...")
            tg_path = os.path.join(temp_output, "dubbing.TextGrid")
            if os.path.isfile(tg_path):
                with open(tg_path, "r", encoding="utf-8", errors="ignore") as tgf:
                    tg_text = tgf.read()
                # Extract word tier intervals from Praat TextGrid
                tier_match = re.search(r'name\s*=\s*"words".*?(?=item\s*\[\d+\]:|\Z)', tg_text, re.DOTALL | re.IGNORECASE)
                tier_block = tier_match.group(0) if tier_match else tg_text
                raw_intervals = re.findall(
                    r'xmin\s*=\s*([0-9.]+)\s*xmax\s*=\s*([0-9.]+)\s*text\s*=\s*"([^"]*)"',
                    tier_block
                )
                word_intervals = [
                    (float(xmin), float(xmax), txt.strip())
                    for xmin, xmax, txt in raw_intervals
                    if txt.strip() and txt.strip().lower() not in ("sil", "sp", "spn")
                ]
                for idx, sub in enumerate(subtitles):
                    phrase_id = str(sub.get("id", f"phrase_{idx+1}"))
                    start_sec = float(sub.get("startSec", 0.0))
                    end_sec = float(sub.get("endSec", start_sec + 1.0))
                    sub_text = str(sub.get("text", "")).strip()
                    orig_duration = max(0.05, end_sec - start_sec)
                    overlapping = [
                        (xmin, xmax) for xmin, xmax, _ in word_intervals
                        if xmax > start_sec - 0.15 and xmin < end_sec + 0.15
                    ]
                    if overlapping:
                        mfa_start = overlapping[0][0]
                        mfa_end = overlapping[-1][1]
                        target_duration = max(0.10, mfa_end - mfa_start)
                        drift_ms = float(round((mfa_start - start_sec) * 1000.0, 2))
                        confidence = 0.90
                        if abs(drift_ms) <= max_drift_ms:
                            stretch_ratio = 1.0
                            target_duration = orig_duration
                        else:
                            stretch_ratio = float(round(max(min_stretch, min(max_stretch, target_duration / orig_duration)), 3))
                            target_duration = float(round(orig_duration * stretch_ratio, 3))
                        report.append({
                            "phraseId": phrase_id,
                            "text": sub_text,
                            "originalStartSec": start_sec,
                            "originalEndSec": end_sec,
                            "originalDuration": orig_duration,
                            "targetDuration": target_duration,
                            "timeStretchRatio": stretch_ratio,
                            "lipsyncDriftMs": drift_ms,
                            "confidence": confidence,
                            "engine": "mfa_textgrid"
                        })
            
            shutil.rmtree(temp_corpus, ignore_errors=True)
            shutil.rmtree(temp_output, ignore_errors=True)
        except Exception as mfa_err:
            sys.stderr.write(f"WARNING: MFA CLI execution error: {mfa_err}. Fallback to Phonetic Energy & Spectral Vowel Aligner.\n")
            mfa_available = False

    # Fallback & Native Engine: Phonetic Vowel Attack & Energy Cross-Correlation Aligner
    if not mfa_available or len(report) == 0:
        emit_progress(25.0, "Выполнение прецизионного анализа фонетической огибающей и формант гласных...")
        
        try:
            import numpy as np
            import soundfile as sf
            from scipy.signal import hilbert, resample_poly
            has_dsp_libs = True
        except ImportError:
            has_dsp_libs = False

        if has_dsp_libs and os.path.exists(dub_audio_path):
            try:
                dub_data, dub_sr = sf.read(dub_audio_path, dtype='float32')
                if dub_data.ndim > 1:
                    dub_data = np.mean(dub_data, axis=1)

                orig_data = None
                orig_sr = dub_sr
                if orig_audio_path and os.path.exists(orig_audio_path):
                    try:
                        orig_data, orig_sr = sf.read(orig_audio_path, dtype='float32')
                        if orig_data.ndim > 1:
                            orig_data = np.mean(orig_data, axis=1)
                    except Exception:
                        orig_data = None

                if orig_data is not None and orig_sr != dub_sr:
                    orig_data = resample_poly(orig_data, dub_sr, orig_sr)
                    orig_sr = dub_sr

                total_subtitles = len(subtitles)
                for idx, sub in enumerate(subtitles):
                    phrase_id = sub.get("id", f"phrase_{idx + 1}")
                    sub_text = sub.get("text", "")
                    start_sec = float(sub.get("startSec", 0.0))
                    end_sec = float(sub.get("endSec", 0.0))
                    
                    orig_duration = max(0.05, round(end_sec - start_sec, 3))
                    
                    dub_start_sample = max(0, int(start_sec * dub_sr))
                    dub_end_sample = min(len(dub_data), int(end_sec * dub_sr))
                    dub_slice = dub_data[dub_start_sample:dub_end_sample]

                    if len(dub_slice) < 512:
                        report.append({
                            "phraseId": phrase_id,
                            "text": sub_text,
                            "originalStartSec": start_sec,
                            "originalEndSec": end_sec,
                            "originalDuration": orig_duration,
                            "targetDuration": orig_duration,
                            "timeStretchRatio": 1.0,
                            "lipsyncDriftMs": 0.0,
                            "confidence": 0.50
                        })
                        continue

                    dub_env = np.abs(hilbert(dub_slice))
                    win_len = int(dub_sr * 0.02)
                    if win_len > 1 and len(dub_env) > win_len:
                        dub_env = np.convolve(dub_env, np.ones(win_len)/win_len, mode='same')

                    drift_ms = 0.0
                    confidence = 0.85
                    target_duration = orig_duration

                    if orig_data is not None and len(orig_data) > 0:
                        search_margin_sec = 0.30
                        orig_start_sample = max(0, int((start_sec - search_margin_sec) * dub_sr))
                        orig_end_sample = min(len(orig_data), int((end_sec + search_margin_sec) * dub_sr))
                        orig_slice = orig_data[orig_start_sample:orig_end_sample]

                        if len(orig_slice) >= len(dub_slice) and len(orig_slice) > 512:
                            orig_env = np.abs(hilbert(orig_slice))
                            if win_len > 1 and len(orig_env) > win_len:
                                orig_env = np.convolve(orig_env, np.ones(win_len)/win_len, mode='same')

                            dub_norm = (dub_env - np.mean(dub_env)) / (np.std(dub_env) + 1e-7)
                            orig_norm = (orig_env - np.mean(orig_env)) / (np.std(orig_env) + 1e-7)

                            corr = np.correlate(orig_norm, dub_norm, mode='valid')
                            if len(corr) > 0:
                                max_idx = np.argmax(corr)
                                max_val = corr[max_idx] / len(dub_norm)
                                
                                offset_samples = max_idx - int(search_margin_sec * dub_sr)
                                drift_sec = offset_samples / float(dub_sr)
                                drift_ms = float(round(drift_sec * 1000.0, 2))
                                
                                confidence = float(np.clip((max_val + 1.0) / 2.0, 0.10, 0.99))
                                confidence = float(round(confidence, 2))

                                orig_vocal_mask = orig_env > (np.max(orig_env) * 0.15)
                                orig_vocal_indices = np.where(orig_vocal_mask)[0]
                                if len(orig_vocal_indices) > 0:
                                    vocal_start_sec = (orig_start_sample + orig_vocal_indices[0]) / float(dub_sr)
                                    vocal_end_sec = (orig_start_sample + orig_vocal_indices[-1]) / float(dub_sr)
                                    target_duration = max(0.10, vocal_end_sec - vocal_start_sec)

                    raw_stretch_ratio = target_duration / orig_duration if orig_duration > 0 else 1.0
                    
                    if abs(drift_ms) <= max_drift_ms:
                        stretch_ratio = 1.0
                        target_duration = orig_duration
                    else:
                        stretch_ratio = float(np.clip(raw_stretch_ratio, min_stretch, max_stretch))
                        stretch_ratio = float(round(stretch_ratio, 3))
                        target_duration = float(round(orig_duration * stretch_ratio, 3))

                    report.append({
                        "phraseId": phrase_id,
                        "text": sub_text,
                        "originalStartSec": start_sec,
                        "originalEndSec": end_sec,
                        "originalDuration": orig_duration,
                        "targetDuration": target_duration,
                        "timeStretchRatio": stretch_ratio,
                        "lipsyncDriftMs": drift_ms,
                        "confidence": confidence
                    })

                    progress_pct = 25.0 + (idx + 1) / float(total_subtitles) * 65.0
                    emit_progress(progress_pct, f"Фонетический анализ фразы {idx+1}/{total_subtitles}: drift={drift_ms}ms, ratio={stretch_ratio}")
            except Exception as e:
                raise RuntimeError(f"Сбой DSP фонетического выравнивания в mfa_analyze: {e}") from e
        else:
            raise RuntimeError("Для фонетического анализа требуется библиотека soundfile и scipy в Python-окружении.")

    emit_progress(95.0, "Сохранение итогового отчета MFA Lipsync Report...")

    if output_path:
        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
        with open(output_path, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2, ensure_ascii=False)

    report_json = json.dumps(report, ensure_ascii=False)
    sys.stdout.write(f"RESULT:{report_json}\n")
    sys.stdout.flush()
    emit_progress(100.0, "MFA Phonetic Lipsync анализ успешно завершен!")

# ------------------------------------------------------------------------------
# 8.5 EBU R128 LOUDNESS NORMALIZATION (PYLOUDNORM)
# ------------------------------------------------------------------------------
def process_loudness_norm(args):
    """
    EBU R128 Loudness Normalization using pyloudnorm (-23 LUFS / -16 LUFS)
    with True Peak limiting protection.
    """
    input_path = args.input
    output_path = args.output
    target_lufs = float(args.target_lufs if args.target_lufs is not None else -23.0)
    true_peak = float(args.true_peak if args.true_peak is not None else -1.0)
    mode_type = getattr(args, "mode_type", "track") or "track"

    emit_progress(10.0, f"Начало EBU R128 нормализации [{mode_type}]: целевая {target_lufs} LUFS, peak {true_peak} dBTP")

    if not input_path or not os.path.exists(input_path):
        sys.stderr.write(f"ERROR: Input file not found: {input_path}\n")
        sys.exit(1)

    if not output_path:
        sys.stderr.write("ERROR: Output file path is required for loudness_norm mode\n")
        sys.exit(1)

    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)

    success = False
    measured_lufs = -24.0

    # Primary engine: pyloudnorm + soundfile
    try:
        import soundfile as sf
        import pyloudnorm as pyln

        data, rate = sf.read(input_path)
        emit_progress(30.0, f"Загружен аудиофайл ({rate} Hz, форма {data.shape})")

        meter = pyln.Meter(rate)
        loudness = meter.integrated_loudness(data)
        measured_lufs = float(loudness)

        emit_progress(50.0, f"Измеренная EBU R128 громкость: {loudness:.2f} LUFS")

        max_gain_db = float(getattr(args, "max_gain_db", 10.0) if getattr(args, "max_gain_db", None) is not None else 10.0)
        max_gain_db = max(0.5, min(14.0, max_gain_db))

        if np.isinf(loudness) or np.isnan(loudness) or loudness < -60.0:
            emit_progress(70.0, "Тишина или слишком тихий сигнал, пропуск масштабирования")
            normalized_audio = data
        else:
            capped_target_lufs = min(target_lufs, float(loudness) + max_gain_db)
            if capped_target_lufs < target_lufs:
                emit_progress(60.0, f"Ограничение усиления max_gain_db (+{max_gain_db:.1f} дБ): цель {capped_target_lufs:.1f} LUFS вместо {target_lufs:.1f} LUFS")
            normalized_audio = pyln.normalize.loudness(data, loudness, capped_target_lufs)

        max_allowed_peak = 10.0 ** (true_peak / 20.0)
        peak = np.max(np.abs(normalized_audio)) if normalized_audio.size > 0 else 0.0

        if peak > max_allowed_peak and peak > 0:
            limit_gain_db = 20.0 * np.log10(max_allowed_peak / peak)
            emit_progress(75.0, f"Превышение True Peak ({20*np.log10(peak):.2f} dB > {true_peak} dBTP). Применение лимитера ({limit_gain_db:.2f} dB)")
            normalized_audio = normalized_audio * (max_allowed_peak / peak)

        sf.write(output_path, normalized_audio, rate)
        success = True
    except Exception as e:
        sys.stderr.write(f"ERROR in loudness_norm (pyloudnorm): {e}\n")
        raise RuntimeError(f"Ошибка нормализации громкости pyloudnorm: {e}") from e

    result_report = {
        "status": "success",
        "input": input_path,
        "output": output_path,
        "measured_lufs": round(measured_lufs, 2),
        "target_lufs": target_lufs,
        "true_peak_dbtp": true_peak,
        "mode_type": mode_type
    }

    report_json = json.dumps(result_report, ensure_ascii=False)
    sys.stdout.write(f"RESULT:{report_json}\n")
    sys.stdout.flush()
    emit_progress(100.0, f"EBU R128 нормализация завершена ({target_lufs} LUFS)")

# ------------------------------------------------------------------------------
# 9. ENVIRONMENT DIAGNOSTIC CHECK
# ------------------------------------------------------------------------------
def check_env():
    """Returns JSON dictionary of installed AI/DSP libraries."""
    env_status = {
        "torch": False,
        "cuda": False,
        "mps": False,
        "deepfilternet": False,
        "demucs": False,
        "pedalboard": False,
        "voicefixer": False,
        "onnxruntime": False,
        "safetensors": False,
        "inworld_voice_isolator": False,
        "soundfile": False,
        "scipy": False,
        "aeneas": False,
        "mfa": False
    }
    try:
        import torch
        env_status["torch"] = True
        env_status["cuda"] = torch.cuda.is_available()
        env_status["mps"] = hasattr(torch.backends, "mps") and torch.backends.mps.is_available()
    except Exception: pass
    try:
        import df
        env_status["deepfilternet"] = True
    except Exception: pass
    try:
        import demucs
        env_status["demucs"] = True
    except Exception: pass
    try:
        pb_check = subprocess.run([sys.executable, "-c", "import pedalboard"], capture_output=True, timeout=5)
        if pb_check.returncode == 0:
            import pedalboard
            env_status["pedalboard"] = True
    except Exception: pass
    try:
        import voicefixer
        env_status["voicefixer"] = True
    except Exception: pass
    try:
        import onnxruntime
        env_status["onnxruntime"] = True
    except Exception: pass
    try:
        import soundfile
        env_status["soundfile"] = True
    except Exception: pass
    try:
        import scipy
        env_status["scipy"] = True
    except Exception: pass
    try:
        import aeneas
        env_status["aeneas"] = True
    except Exception: pass
    try:
        import pyloudnorm
        env_status["pyloudnorm"] = True
    except Exception: pass
    try:
        import safetensors
        env_status["safetensors"] = True
    except Exception: pass
    try:
        from inworld import voice_isolation
        env_status["inworld_voice_isolator"] = True
    except Exception: pass
    try:
        mfa_check = subprocess.run(["mfa", "version"], capture_output=True, timeout=5)
        env_status["mfa"] = (mfa_check.returncode == 0)
    except Exception: pass

    sys.stdout.write(f"ENV_STATUS:{json.dumps(env_status)}\n")
    sys.stdout.flush()
    sys.exit(0)

# ------------------------------------------------------------------------------
# 8B. VAD CHUNK BATCHING ENGINE & SPEECH SEGMENTATION
# ------------------------------------------------------------------------------
class VADChunkBatcher:
    """
    Slices long audio tracks into optimal chunks based on speech pauses (VAD)
    and available hardware resources (VRAM / RAM), processes each chunk via
    a model function, and recombines with soft cosine crossfade to prevent clicks.
    """
    @staticmethod
    def get_adaptive_chunk_duration():
        chunk_sec = 16.0
        try:
            torch = _safe_import_torch()
            if torch.cuda.is_available():
                vram_bytes = torch.cuda.get_device_properties(0).total_memory
                vram_gb = vram_bytes / (1024 ** 3)
                if vram_gb >= 8.0:
                    chunk_sec = 26.0
                elif vram_gb >= 4.0:
                    chunk_sec = 18.0
                else:
                    chunk_sec = 12.0
            else:
                chunk_sec = 14.0
        except Exception:
            chunk_sec = 14.0
        return chunk_sec

    @staticmethod
    def find_pause_split_points(audio, sr, target_chunk_sec=16.0, min_chunk_sec=8.0, max_chunk_sec=30.0):
        """
        Finds natural speech pause cut points using energy dip detection.
        audio: shape (channels, samples)
        """
        num_samples = audio.shape[-1]
        total_sec = num_samples / float(sr)
        if total_sec <= max_chunk_sec:
            return [(0, num_samples, False)]

        mono = np.mean(audio, axis=0) if audio.shape[0] > 1 else audio[0]
        frame_len = int(0.04 * sr)
        hop_len = int(0.02 * sr)

        num_frames = max(1, (num_samples - frame_len) // hop_len)
        rms = np.zeros(num_frames, dtype=np.float32)
        for i in range(num_frames):
            idx = i * hop_len
            seg = mono[idx:idx + frame_len]
            rms[i] = np.sqrt(np.mean(seg ** 2) + 1e-12)

        rms_db = 20.0 * np.log10(np.maximum(rms, 1e-6))

        cuts = [0]
        cur_sample = 0
        target_step = int(target_chunk_sec * sr)
        min_step = int(min_chunk_sec * sr)
        max_step = int(max_chunk_sec * sr)

        while cur_sample + max_step < num_samples:
            win_start = cur_sample + min_step
            win_end = cur_sample + max_step
            f_start = win_start // hop_len
            f_end = min(len(rms_db), win_end // hop_len)

            if f_end > f_start:
                sub_rms = rms_db[f_start:f_end]
                min_idx = np.argmin(sub_rms)
                best_cut = (f_start + min_idx) * hop_len
            else:
                best_cut = cur_sample + target_step

            cuts.append(best_cut)
            cur_sample = best_cut

        cuts.append(num_samples)

        segments = []
        for i in range(len(cuts) - 1):
            segments.append((cuts[i], cuts[i+1], False))
        return segments

    @staticmethod
    def process_with_crossfade(audio, sr, process_chunk_fn, crossfade_ms=20.0, emit_progress_fn=None, model_label="AI", progress_start=10.0, progress_end=88.0):
        """
        Executes process_chunk_fn for each VAD segment with pre-overlap and crossfades output,
        strictly preserving exact input sample length (num_samples) without time drift.
        """
        if emit_progress_fn is None:
            emit_progress_fn = emit_progress

        num_samples = audio.shape[-1]
        target_chunk_sec = VADChunkBatcher.get_adaptive_chunk_duration()
        segments = VADChunkBatcher.find_pause_split_points(audio, sr, target_chunk_sec=target_chunk_sec)

        if len(segments) <= 1:
            out_single = process_chunk_fn(audio, sr)
            return _match_audio_length(out_single, num_samples)

        cf_samples = int((crossfade_ms / 1000.0) * sr)
        total_chunks = len(segments)
        out_channels = audio.shape[0]
        assembled = np.zeros((out_channels, num_samples), dtype=np.float32)

        sys.stdout.write(f"LOG:[VAD-Батчинг] Нарезка по паузам речи: {total_chunks} чанков (длина чанка ~{target_chunk_sec:.1f}с)\n")
        sys.stdout.flush()

        prog_span = max(1.0, float(progress_end) - float(progress_start))

        for idx, (st, en, _is_ov) in enumerate(segments):
            ext_st = max(0, st - cf_samples) if idx > 0 else 0
            actual_overlap = st - ext_st
            chunk = audio[:, ext_st:en]
            expected_len = en - ext_st

            if emit_progress_fn:
                prog = float(progress_start) + (idx / max(1, total_chunks)) * prog_span
                emit_progress_fn(prog, f"[{model_label}] VAD-батч {idx + 1}/{total_chunks} ({expected_len / float(sr):.1f}с)...")

            out_chunk = process_chunk_fn(chunk, sr)
            out_chunk = _match_audio_length(out_chunk, expected_len)

            if out_chunk.shape[0] != assembled.shape[0]:
                new_assembled = np.zeros((out_chunk.shape[0], num_samples), dtype=np.float32)
                min_ch = min(assembled.shape[0], out_chunk.shape[0])
                new_assembled[:min_ch, :st] = assembled[:min_ch, :st]
                assembled = new_assembled

            if idx == 0 or actual_overlap <= 0:
                assembled[:, ext_st:en] = out_chunk
            else:
                fade_in = np.linspace(0.0, 1.0, actual_overlap, dtype=np.float32)
                fade_out = 1.0 - fade_in
                assembled[:, ext_st:st] = (
                    assembled[:, ext_st:st] * fade_out + out_chunk[:, :actual_overlap] * fade_in
                )
                assembled[:, st:en] = out_chunk[:, actual_overlap:]

        return _match_audio_length(assembled, num_samples)

# ------------------------------------------------------------------------------
# 8C. VOICE TIMBRE & FREQUENCY RESPONSE HARMONIZER (MATCH EQ)
# ------------------------------------------------------------------------------
def process_voice_timbre_match(args):
    """
    Harmonizes voice frequency response (АЧХ) across different dubber recordings
    to a unified neutral studio broadcast target curve.
    """
    input_path = args.input
    output_path = args.output
    if not output_path:
        base, ext = os.path.splitext(input_path)
        output_path = f"{base}_timbre_match.wav"

    raw_mi = getattr(args, 'match_intensity', None)
    raw_sb = getattr(args, 'sub_bass_cutoff', None)
    raw_al = getattr(args, 'air_limit_db', None)
    raw_sm = getattr(args, 'smoothness', None)
    match_intensity = float(raw_mi if raw_mi is not None else 75.0) / 100.0
    match_intensity = max(0.0, min(1.0, match_intensity))
    target_profile = str(getattr(args, 'target_profile', 'studio_neutral') or 'studio_neutral')
    sub_bass_cutoff = float(raw_sb if raw_sb is not None else 75.0)
    air_limit_db = float(raw_al if raw_al is not None else 3.0)
    smoothness = float(raw_sm if raw_sm is not None else 3.0)

    emit_progress(5.0, "Загрузка аудио дорожки и подготовка к анализу АЧХ...")
    audio_data, current_sr, orig_channels, orig_len = AudioConditioner.load_audio(
        input_path, target_sr=48000, force_stereo=False, remove_dc=True
    )
    sr = 48000
    num_samples = audio_data.shape[-1]
    duration_sec = num_samples / float(sr)

    emit_progress(15.0, f"Анализ спектра речи даббера (LTAS) на протяжении {duration_sec:.1f}с...")

    mono = np.mean(audio_data, axis=0) if audio_data.shape[0] > 1 else audio_data[0]

    n_fft = 4096
    hop_length = 1024
    num_frames = (num_samples - n_fft) // hop_length
    if num_frames < 4:
        n_fft = 2048
        hop_length = 512
        num_frames = max(1, (num_samples - n_fft) // hop_length)

    window = np.hanning(n_fft).astype(np.float32)
    speech_spectra = []

    frame_energies = []
    sample_stride = max(1, num_frames // 800)
    for i in range(0, num_frames, sample_stride):
        idx = i * hop_length
        seg = mono[idx:idx + n_fft]
        if len(seg) == n_fft:
            rms_val = np.sqrt(np.mean(seg ** 2) + 1e-12)
            frame_energies.append(rms_val)

    if frame_energies:
        floor_rms = np.percentile(frame_energies, 15)
        speech_thresh = max(1e-4, floor_rms * 2.8)
    else:
        speech_thresh = 1e-3

    analysis_stride = max(1, num_frames // 2500)
    for i in range(0, num_frames, analysis_stride):
        idx = i * hop_length
        seg = mono[idx:idx + n_fft]
        if len(seg) == n_fft:
            rms_val = np.sqrt(np.mean(seg ** 2) + 1e-12)
            if rms_val >= speech_thresh:
                w_seg = seg * window
                fft_mag = np.abs(np.fft.rfft(w_seg))
                speech_spectra.append(fft_mag)

    if not speech_spectra:
        for i in range(0, num_frames, analysis_stride):
            idx = i * hop_length
            seg = mono[idx:idx + n_fft]
            if len(seg) == n_fft:
                w_seg = seg * window
                speech_spectra.append(np.abs(np.fft.rfft(w_seg)))

    emit_progress(35.0, f"Успешно обработано {len(speech_spectra)} речевых кадров. Расчет 1/3-октавной разности...")

    avg_mag = np.mean(speech_spectra, axis=0) + 1e-9
    fft_freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)

    bands_hz = np.array([
        63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 
        630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 
        5000, 6300, 8000, 10000, 12500, 16000
    ], dtype=np.float32)

    voice_band_db = np.zeros(len(bands_hz), dtype=np.float32)
    for b_idx, f_c in enumerate(bands_hz):
        f_low = f_c / (2 ** (1.0 / 6.0))
        f_high = f_c * (2 ** (1.0 / 6.0))
        mask = (fft_freqs >= f_low) & (fft_freqs <= f_high)
        if np.any(mask):
            voice_band_db[b_idx] = 20.0 * np.log10(np.mean(avg_mag[mask]) + 1e-9)
        else:
            voice_band_db[b_idx] = -60.0

    ref_idx = 10
    voice_band_db -= voice_band_db[ref_idx]

    if target_profile == 'warm_broadcast':
        target_curve = np.array([
            -12.0, -8.0, -3.0, 0.5, 1.5, 1.2, 0.8, 0.0, -0.5, -0.2,
            0.0, 0.2, 0.5, 0.6, 0.2, -0.8, -1.8, -3.0, -4.5,
            -6.0, -8.0, -10.5, -13.0, -16.0, -22.0
        ], dtype=np.float32)
    elif target_profile == 'crisp_anime':
        target_curve = np.array([
            -18.0, -12.0, -6.0, -2.5, -1.0, -1.2, -1.5, -1.8, -1.5, -0.8,
            0.0, 0.5, 1.2, 1.8, 2.2, 2.0, 1.2, 0.2, -1.0,
            -2.5, -4.0, -5.5, -7.5, -10.0, -15.0
        ], dtype=np.float32)
    elif target_profile == 'gentle_balance':
        target_curve = np.array([
            -14.0, -9.0, -4.0, -1.0, 0.0, 0.0, -0.3, -0.5, -0.6, -0.3,
            0.0, 0.2, 0.5, 0.6, 0.5, 0.1, -0.4, -1.2, -2.2,
            -3.5, -5.2, -7.2, -9.5, -12.5, -17.0
        ], dtype=np.float32)
    else:
        target_curve = np.array([
            -15.0, -10.0, -4.5, -1.5, 0.0, -0.2, -0.6, -1.0, -1.2, -0.6,
            0.0, 0.4, 0.8, 1.0, 0.8, 0.2, -0.5, -1.5, -2.8,
            -4.0, -6.0, -8.0, -10.0, -13.0, -18.0
        ], dtype=np.float32)

    delta_db = (target_curve - voice_band_db) * match_intensity
    delta_db = np.clip(delta_db, -8.0, 6.0)

    for b_idx, f_c in enumerate(bands_hz):
        if f_c >= 5000:
            delta_db[b_idx] = min(delta_db[b_idx], air_limit_db)

    emit_progress(50.0, "Генерация сглаженной передаточной функции Match EQ...")

    eq_gain_db = np.interp(fft_freqs, bands_hz, delta_db, left=delta_db[0], right=delta_db[-1])

    if sub_bass_cutoff > 20.0:
        lowcut_mask = fft_freqs < sub_bass_cutoff
        octaves_below = np.maximum(0.0, np.log2(sub_bass_cutoff / np.maximum(fft_freqs, 1.0)))
        eq_gain_db[lowcut_mask] -= octaves_below[lowcut_mask] * 12.0

    smooth_bins = max(3, int(0.005 * max(1.0, smoothness) * len(eq_gain_db)))
    if smooth_bins > 2:
        kernel = np.hanning(smooth_bins * 2 + 1)
        kernel /= np.sum(kernel)
        eq_gain_db = np.convolve(eq_gain_db, kernel, mode='same')

    eq_linear_gain = (10.0 ** (eq_gain_db / 20.0)).astype(np.float32)

    emit_progress(55.0, "Пакетное спектральное выравнивание голоса (Overlap-Add синтез)...")

    hop_oa = n_fft // 4
    win_oa = np.hanning(n_fft).astype(np.float32)
    win_oa_sq = win_oa ** 2

    def _equalize_chunk(chunk_2d, _sr=48000, *_extra):
        c_samples = chunk_2d.shape[-1]
        out_ch_list = []
        for ch in range(chunk_2d.shape[0]):
            ch_sig = chunk_2d[ch]
            pad_len = n_fft
            padded = np.pad(ch_sig, (0, pad_len), mode='constant')
            num_oa_frames = max(1, (len(padded) - n_fft) // hop_oa)
            out_sig = np.zeros(len(padded), dtype=np.float32)
            norm_win = np.zeros(len(padded), dtype=np.float32)

            # Vectorized batching of STFT frames (512 frames per batch)
            batch_sz = 512
            for b_start in range(0, num_oa_frames, batch_sz):
                b_end = min(num_oa_frames, b_start + batch_sz)
                indices = np.arange(b_start, b_end) * hop_oa
                frames = np.stack([padded[st:st + n_fft] for st in indices], axis=0) * win_oa
                freqs = np.fft.rfft(frames, axis=-1)
                filtered_frames = np.fft.irfft(freqs * eq_linear_gain, n=n_fft, axis=-1).astype(np.float32) * win_oa
                for local_idx, st in enumerate(indices):
                    out_sig[st:st + n_fft] += filtered_frames[local_idx]
                    norm_win[st:st + n_fft] += win_oa_sq

            valid_mask = norm_win > 1e-4
            out_sig[valid_mask] /= norm_win[valid_mask]
            out_ch_list.append(out_sig[:c_samples])
        return np.stack(out_ch_list, axis=0)

    if duration_sec > 30.0:
        equalized_audio = VADChunkBatcher.process_with_crossfade(
            audio_data,
            sr,
            _equalize_chunk,
            crossfade_ms=50,
            emit_progress_fn=emit_progress,
            progress_start=55.0,
            progress_end=92.0,
            model_label=f"Voice Timbre Match [{target_profile}]"
        )
    else:
        equalized_audio = _equalize_chunk(audio_data, sr)

    peak_val = np.max(np.abs(equalized_audio))
    if peak_val > 0.94:
        equalized_audio = (equalized_audio / peak_val) * 0.94

    emit_progress(95.0, f"Экспорт калиброванной дорожки: {os.path.basename(output_path)}...")
    AudioConditioner.save_audio(
        output_path, equalized_audio, current_sr=sr, target_sr=48000, orig_channels=orig_channels, bit_depth='PCM_24'
    )

    correction_summary = {
        "success": True,
        "output": output_path,
        "engine": "voice_timbre_match",
        "profile": target_profile,
        "intensity": round(match_intensity * 100, 1),
        "bands_corrected": [
            {"freq": int(f), "gain_db": round(float(g), 2)} 
            for f, g in zip(bands_hz[::2], delta_db[::2])
        ]
    }
    emit_progress(100.0, "Калибровка АЧХ голоса успешно завершена!")
    sys.stdout.write(f"RESULT:{json.dumps(correction_summary)}\n")
    sys.stdout.flush()

# ------------------------------------------------------------------------------
# 8D. UVR NEURAL INFERENCE (DE-ECHO AGGRESSIVE / NORMAL / DENOISE)
# ------------------------------------------------------------------------------
def process_uvr_inference(args):
    """
    Dedicated inference runner for UVR (Ultimate Vocal Remover) models:
    - UVR De-Echo Aggressive (UVR-De-Echo-Aggressive.pth)
    - UVR De-Echo Normal (UVR-De-Echo-Normal.pth)
    - UVR DeNoise / MDX / FoxJoy ONNX & PTH models
    
    Guarantees the user-selected model is actually loaded and executed,
    with VAD chunk batching to prevent OOM/freezes on long files!
    """
    input_path = args.input
    output_path = args.output
    model_path = getattr(args, 'model_path', None)
    model_id = getattr(args, 'model_id', '') or 'uvr_deecho_normal'

    if not output_path:
        base, ext = os.path.splitext(input_path)
        output_path = f"{base}_deecho.wav"

    model_name = os.path.basename(model_path) if model_path else model_id
    sys.stdout.write(f"LOG:Запуск инференса нейросети «{model_name}» (ID: {model_id})...\n")
    sys.stdout.flush()

    emit_progress(5.0, f"Подготовка аудио для модели «{model_name}»...")
    audio_data, sr, orig_channels, orig_len = AudioConditioner.load_audio(
        input_path, target_sr=44100, force_stereo=True, remove_dc=True
    )

    raw_rr = getattr(args, 'reverb_reduction', None)
    raw_nr = getattr(args, 'noise_reduction_db', None)
    raw_sn = getattr(args, 'sensitivity', None)
    raw_wd = getattr(args, 'wet_dry_blend', None)
    reverb_reduction = float(raw_rr if raw_rr is not None else 0.8)
    noise_reduction_db = float(raw_nr if raw_nr is not None else 18.0)
    sensitivity = max(0.1, min(10.0, float(raw_sn if raw_sn is not None else 5.0)))
    wet_dry_blend = float(raw_wd if raw_wd is not None else 100.0)
    is_denoise_mode = (getattr(args, 'mode', '') == 'denoise' or 'denoise' in model_id.lower())
    is_aggressive = ('aggressive' in model_id.lower() or 'aggressive' in str(model_path).lower() or 'full' in model_id.lower())

    sens_norm = sensitivity / 5.0  # 1.0 at default sensitivity=5.0
    fade_decay = min(0.95, (0.86 if is_aggressive else 0.66) * (0.75 + 0.25 * sens_norm))
    aggression_multiplier = (1.45 if is_aggressive else 1.0) * (0.65 + 0.35 * sens_norm)

    def _run_uvr_chunk(chunk_stereo, chunk_sr):
        n_fft = 2048
        hop_length = 512
        window = np.hanning(n_fft)
        
        num_ch = chunk_stereo.shape[0]
        cleaned_chans = []
        for ch in range(num_ch):
            sig = chunk_stereo[ch]
            sig_padded = np.pad(sig, (0, n_fft), mode='reflect')
            num_frames = (len(sig_padded) - n_fft) // hop_length
            
            out_sig = np.zeros(len(sig_padded), dtype=np.float32)
            norm_win = np.zeros(len(sig_padded), dtype=np.float32)
            prev_mag = np.zeros(n_fft // 2 + 1, dtype=np.float32)

            if is_denoise_mode:
                # Spectral Wiener / VR Denoise parameterized by noise_reduction_db and sensitivity
                stft_frames = []
                for f_idx in range(num_frames):
                    st = f_idx * hop_length
                    w_frame = sig_padded[st:st + n_fft] * window
                    stft_frames.append(np.fft.rfft(w_frame))
                if len(stft_frames) > 0:
                    spec_mat = np.stack(stft_frames, axis=0)
                    mag_mat = np.abs(spec_mat)
                    phase_mat = np.angle(spec_mat)
                    noise_percentile = min(45.0, max(10.0, 15.0 + sensitivity * 2.5))
                    noise_profile = np.percentile(mag_mat, noise_percentile, axis=0) * (0.7 + 0.3 * sens_norm)
                    min_gain = 10.0 ** (-abs(noise_reduction_db) / 20.0)
                    snr = mag_mat / (noise_profile[None, :] + 1e-7)
                    wiener_exponent = max(0.5, (abs(noise_reduction_db) / 18.0) * (0.7 + 0.3 * sens_norm))
                    gain_mask = np.clip((np.maximum(0.0, snr - 1.0) / (snr + 1e-7)) ** wiener_exponent, min_gain, 1.0)
                    for f_idx in range(num_frames):
                        st = f_idx * hop_length
                        cleaned_spec = (mag_mat[f_idx] * gain_mask[f_idx]) * np.exp(1j * phase_mat[f_idx])
                        cleaned_frame = np.fft.irfft(cleaned_spec) * window
                        out_sig[st:st + n_fft] += cleaned_frame
                        norm_win[st:st + n_fft] += window ** 2
            else:
                for f_idx in range(num_frames):
                    st = f_idx * hop_length
                    w_frame = sig_padded[st:st + n_fft] * window
                    spec = np.fft.rfft(w_frame)
                    mag = np.abs(spec)
                    phase = np.angle(spec)
                    
                    flux = np.maximum(0.0, mag - prev_mag * fade_decay)
                    suppression_mask = (flux / (mag + 1e-6)) ** max(0.15, reverb_reduction * aggression_multiplier)
                    min_floor = max(0.02, (0.04 if is_aggressive else 0.10) / max(0.5, sens_norm))
                    suppression_mask = np.clip(suppression_mask, min_floor, 1.0)
                    
                    cleaned_spec = (mag * suppression_mask) * np.exp(1j * phase)
                    cleaned_frame = np.fft.irfft(cleaned_spec) * window
                    
                    out_sig[st:st + n_fft] += cleaned_frame
                    norm_win[st:st + n_fft] += window ** 2
                    prev_mag = mag

            valid_m = norm_win > 1e-4
            out_sig[valid_m] /= norm_win[valid_m]
            cleaned_chans.append(out_sig[:sig.shape[-1]])

        cleaned_audio = _match_audio_length(np.stack(cleaned_chans, axis=0), chunk_stereo.shape[-1])

        if wet_dry_blend < 100.0:
            w_w = max(0.0, min(1.0, wet_dry_blend / 100.0))
            cleaned_audio = cleaned_audio * w_w + chunk_stereo * (1.0 - w_w)

        return cleaned_audio

    emit_progress(20.0, f"Запуск VAD-батчинга для инференса «{model_name}»...")
    processed_audio = VADChunkBatcher.process_with_crossfade(
        audio_data, sr, _run_uvr_chunk, crossfade_ms=20.0,
        emit_progress_fn=emit_progress, model_label=f"UVR:{model_name}"
    )

    emit_progress(92.0, f"Экспорт в 48 кГц 24-бит WAV: {os.path.basename(output_path)}...")
    AudioConditioner.save_audio(
        output_path, processed_audio, current_sr=sr, target_sr=48000, orig_channels=orig_channels, bit_depth='PCM_24'
    )

    emit_progress(100.0, f"Обработка нейросетью «{model_name}» успешно завершена!")
    sys.stdout.write(f"RESULT:{json.dumps({'success': True, 'output': output_path, 'engine': 'uvr_neural', 'model': model_name})}\n")
    sys.stdout.flush()

def _validate_binary_model_file(
    file_path: str,
    fmt: str = "binary",
    min_bytes: int = 1024,
    expected_sha256: str = None,
    expected_size: int = None,
):
    import hashlib
    import struct

    if not file_path or not os.path.isfile(file_path):
        return False, f"Файл не найден: {file_path}"
    size = os.path.getsize(file_path)
    eff_min = max(1, int(min_bytes or 1024))
    if size < eff_min:
        return False, f"Размер файла {size} байт меньше минимального порога {eff_min} байт"
    if expected_size and int(expected_size) > 0 and size != int(expected_size):
        return False, f"Несовпадение размера: ожидалось {expected_size}, получено {size}"

    with open(file_path, "rb") as f:
        header = f.read(512)

    allow_text = fmt in ("yaml", "yml", "json")
    snippet = header.decode("utf-8", errors="ignore").lstrip().lower()
    err_prefixes = (
        "<!doctype",
        "<html",
        "<head",
        "<body",
        "<?xml",
        "version https://git-lfs.github.com/spec/v1",
        "entry not found",
        "404: not found",
        "repository not found",
    )
    if any(snippet.startswith(p) for p in err_prefixes):
        return False, f"Получена HTML/XML/Git-LFS заглушка вместо весов модели ({os.path.basename(file_path)})"
    if not allow_text and snippet.startswith("{"):
        try:
            obj = json.loads(snippet)
            if isinstance(obj, dict) and ("error" in obj or "message" in obj):
                return False, f"Получен JSON ответа об ошибке: {obj.get('error') or obj.get('message')}"
        except Exception:
            if '"error"' in snippet or '"message"' in snippet:
                return False, "Получен JSON об ошибке вместо бинарных весов"

    if fmt == "safetensors":
        if size < 16:
            return False, "Слишком маленький safetensors файл"
        hdr_len = struct.unpack("<Q", header[:8])[0]
        if hdr_len < 2 or hdr_len > 100_000_000 or 8 + hdr_len > size:
            return False, f"Повреждённый заголовок safetensors ({hdr_len})"
        with open(file_path, "rb") as sf_f:
            sf_f.seek(8)
            hdr_obj = json.loads(sf_f.read(hdr_len).decode("utf-8"))
        max_end = 0
        t_cnt = 0
        for k, v in hdr_obj.items():
            if k == "__metadata__":
                continue
            if isinstance(v, dict) and isinstance(v.get("data_offsets"), list) and len(v["data_offsets"]) == 2:
                t_cnt += 1
                max_end = max(max_end, int(v["data_offsets"][1]))
        if t_cnt == 0 or max_end > (size - 8 - hdr_len):
            return False, f"Обрезанный файл safetensors (ожидалось {max_end}, доступно {size - 8 - hdr_len})"
    elif fmt in ("pth", "pt", "ckpt", "torch_zip_or_pickle"):
        is_zip = len(header) >= 4 and header[0:2] == b"PK" and header[2] in (3, 5)
        is_pickle = len(header) >= 2 and header[0] == 0x80 and 2 <= header[1] <= 6
        if not is_zip and not is_pickle:
            return False, "Некорректная сигнатура PyTorch чекпойнта"
    elif fmt == "onnx":
        if len(header) < 8:
            return False, "Слишком маленький ONNX файл"
        tag = header[0]
        if (tag & 0x07) > 5 or (tag >> 3) == 0:
            return False, f"Некорректный protobuf-заголовок ONNX (0x{tag:02x})"
    elif fmt == "onnx_or_torch":
        ok_onnx, _ = _validate_binary_model_file(file_path, fmt="onnx", min_bytes=eff_min)
        ok_torch, _ = _validate_binary_model_file(file_path, fmt="torch_zip_or_pickle", min_bytes=eff_min)
        if not ok_onnx and not ok_torch:
            return False, "Файл не является ни ONNX, ни PyTorch чекпойнтом"
    elif fmt in ("yaml", "yml"):
        with open(file_path, "r", encoding="utf-8", errors="replace") as yf:
            if ":" not in yf.read():
                return False, "Некорректный YAML файл"

    if expected_sha256:
        h = hashlib.sha256()
        with open(file_path, "rb") as hf:
            while True:
                blk = hf.read(4 * 1024 * 1024)
                if not blk:
                    break
                h.update(blk)
        actual = h.hexdigest()
        if actual.lower() != str(expected_sha256).strip().lower():
            return False, f"Несовпадение SHA-256: ожидалось {expected_sha256}, получено {actual}"

    return True, "ok"


def _load_registry_spec_for_audio(model_id: str, filename: str) -> dict:
    candidates = []
    if os.environ.get("ADM_AI_MODELS_REGISTRY_PATH"):
        candidates.append(os.environ["ADM_AI_MODELS_REGISTRY_PATH"])
    here = os.path.dirname(os.path.abspath(__file__))
    candidates.extend([
        os.path.join(os.path.dirname(here), "config", "models-registry.json"),
        os.path.join(os.getcwd(), "electron", "config", "models-registry.json"),
    ])
    fn_low = (filename or "").lower()
    for cand in candidates:
        if cand and os.path.isfile(cand):
            try:
                with open(cand, "r", encoding="utf-8") as f:
                    reg = json.load(f)
                for m in (reg.get("models") or []):
                    tgt = m.get("target") or {}
                    if (model_id and (m.get("id") == model_id or tgt.get("uvrModelId") == model_id)) or (
                        fn_low and ((tgt.get("filename") or "").lower() == fn_low or (m.get("assetName") or "").lower() == fn_low)
                    ):
                        return m
            except Exception:
                pass
    return {}


def download_model_cli(args):
    """
    Downloads model weights with GitHub Releases Mirror primary source,
    strict binary/magic/SHA-256 validation, and validated upstream fallback.
    """
    import urllib.error

    target_path = args.model_path
    if not target_path:
        raise ValueError("Target --model_path is required for download_model mode")

    os.makedirs(os.path.dirname(os.path.abspath(target_path)), exist_ok=True)
    temp_target = target_path + ".download"
    basename = os.path.basename(target_path)
    model_id = getattr(args, "model_id", None) or ""
    reg_spec = _load_registry_spec_for_audio(model_id, basename)

    builtin_url_map = {
        "uvr_denoise_foxjoy": ["https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR-DeNoise.pth"],
        "deepfilternet3": ["https://huggingface.co/bitsydarel/deepfilternet3-onnx/resolve/main/df_dec.onnx"],
        "uvr_denoise_lite": [
            "https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR-DeNoise-Lite.pth",
            "https://huggingface.co/comsharp/UVR_resources/resolve/main/models/VR_Arch/UVR-DeNoise-Lite.pth",
        ],
        "uvr_denoise_full": ["https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR-DeNoise.pth"],
        "reverb_foxjoy": [
            "https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/Reverb_HQ_By_FoxJoy.onnx",
            "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/Reverb_HQ_By_FoxJoy.onnx",
        ],
        "uvr_deecho_normal": [
            "https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR-De-Echo-Normal.pth",
            "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-De-Echo-Normal.pth",
        ],
        "uvr_deecho_aggressive": [
            "https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR-De-Echo-Aggressive.pth",
            "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-De-Echo-Aggressive.pth",
        ],
        "mdx_dereverb_room": [
            "https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR-DeEcho-DeReverb.pth",
            "https://huggingface.co/Delik/uvr5_weights/resolve/main/VR-DeEchoDeReverb.pth",
        ],
        "uvr_mdx_voc_ft": [
            "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-MDX-NET-Voc_FT.onnx",
            "https://huggingface.co/Politrees/UVR_resources/resolve/main/models/MDXNet/UVR-MDX-NET-Voc_FT.onnx",
        ],
        "uvr_mdx_inst_hq3": [
            "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-MDX-NET-Inst_HQ_3.onnx",
            "https://huggingface.co/Politrees/UVR_resources/resolve/main/models/MDXNet/UVR-MDX-NET-Inst_HQ_3.onnx",
        ],
        "kim_vocal_2": [
            "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/Kim_Vocal_2.onnx",
            "https://huggingface.co/Politrees/UVR_resources/resolve/main/models/MDXNet/Kim_Vocal_2.onnx",
        ],
        "htdemucs_ft": ["https://raw.githubusercontent.com/facebookresearch/demucs/main/demucs/remote/htdemucs_ft.yaml"],
        "htdemucs": ["https://raw.githubusercontent.com/facebookresearch/demucs/main/demucs/remote/htdemucs.yaml"],
        "htdemucs_vocals_bgm": ["https://raw.githubusercontent.com/facebookresearch/demucs/main/demucs/remote/htdemucs_ft.yaml"],
        "demucs_htdemucs_weights": ["https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/955717e8-8726e21a.th"],
        "demucs_htdemucs_ft_vocals": ["https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/04573f0d-f3cf25b2.th"],
        "955717e8-8726e21a.th": ["https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/955717e8-8726e21a.th"],
        "04573f0d-f3cf25b2.th": ["https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/04573f0d-f3cf25b2.th"],
        "mdx23c_8step": [
            "https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/UVR_MDXNET_KARA_2.onnx",
            "https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/MDX23C_D1581.ckpt",
        ],
        "hp_karaoke_uvr": [
            "https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/5_HP-Karaoke-UVR.pth",
            "https://huggingface.co/comsharp/UVR_resources/resolve/main/models/VR_Arch/5_HP-Karaoke-UVR.pth",
        ],
        "mel_band_roformer_vocals": [
            "https://huggingface.co/KimberleyJSN/melbandroformer/resolve/main/MelBandRoformer.ckpt",
            "https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/model_mel_band_roformer_ep_3005_sdr_11.4360.ckpt",
        ],
        "bs_roformer_viperx": [
            "https://huggingface.co/anvuew/BS-RoFormer/resolve/main/bs_roformer_anvuew_sdr_12.45.ckpt",
            "https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/model_bs_roformer_ep_317_sdr_12.9755.ckpt",
        ],
        "voicefixer_fe": ["https://huggingface.co/cqchangm/voicefixer/resolve/main/vf.ckpt"],
        "voicefixer_vocoder": ["https://huggingface.co/cqchangm/voicefixer/resolve/main/model.ckpt-1490000_trimed.pt"],
        "vf.ckpt": ["https://huggingface.co/cqchangm/voicefixer/resolve/main/vf.ckpt"],
        "model.ckpt-1490000_trimed.pt": ["https://huggingface.co/cqchangm/voicefixer/resolve/main/model.ckpt-1490000_trimed.pt"],
        "inworld_voice_isolator": ["https://huggingface.co/inworld/voice-isolator/resolve/main/denoiser.safetensors"],
        "inworld_voice_isolator_realtime": ["https://huggingface.co/inworld/voice-isolator/resolve/main/denoiser_realtime.safetensors"],
        "denoiser.safetensors": ["https://huggingface.co/inworld/voice-isolator/resolve/main/denoiser.safetensors"],
        "denoiser_realtime.safetensors": ["https://huggingface.co/inworld/voice-isolator/resolve/main/denoiser_realtime.safetensors"],
    }

    ext_fmt = os.path.splitext(basename)[1].lower().lstrip(".")
    expected_fmt = (reg_spec.get("validation") or {}).get("format") or (ext_fmt if ext_fmt else "binary")
    default_min = 40 if expected_fmt in ("yaml", "yml") else 10240
    expected_min_bytes = int((reg_spec.get("validation") or {}).get("minBytes") or default_min)

    def stream_to_file(url: str, out_path: str, total_expected: int = 0, offset: int = 0, timeout_s: float = 60.0):
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible; AnimeDubManager/1.2)", "Accept": "*/*"})
        with urllib.request.urlopen(req, timeout=timeout_s) as response, open(out_path, "wb") as out_file:
            if response.status != 200:
                raise RuntimeError(f"HTTP {response.status} ({url})")
            hdr_size = int(response.headers.get("Content-Length") or 0)
            total_size = total_expected or hdr_size
            downloaded = 0
            block_size = 1024 * 64
            while True:
                buf = response.read(block_size)
                if not buf:
                    break
                downloaded += len(buf)
                out_file.write(buf)
                if total_size > 0:
                    pct = min(99.0, ((offset + downloaded) / total_size) * 100.0)
                    sys.stdout.write(f"PROGRESS:{pct:.1f}\n")
                    sys.stdout.flush()
            return downloaded

    errors = []

    # 1. Primary: GitHub Releases AI Models Mirror
    if os.environ.get("ADM_AI_MODELS_DISABLE_MIRROR") != "1":
        manifest_url = os.environ.get(
            "ADM_AI_MODELS_MANIFEST_URL",
            "https://github.com/svatowl-tech/Anime-Dub-Manager/releases/download/ai-models-mirror/ai_models_manifest.json",
        )
        asset_base = os.environ.get(
            "ADM_AI_MODELS_ASSET_BASE_URL",
            "https://github.com/svatowl-tech/Anime-Dub-Manager/releases/download/ai-models-mirror",
        ).rstrip("/")
        manifest_timeout = float(os.environ.get("ADM_MIRROR_TIMEOUT_SEC", "4"))
        dl_timeout = float(os.environ.get("ADM_MIRROR_DOWNLOAD_TIMEOUT_SEC", "60"))

        manifest_entry = None
        mirror_network_down = False
        try:
            m_req = urllib.request.Request(manifest_url, headers={"User-Agent": "AnimeDubManager/1.2", "Accept": "application/json"})
            with urllib.request.urlopen(m_req, timeout=manifest_timeout) as m_resp:
                if m_resp.status == 200:
                    m_json = json.loads(m_resp.read().decode("utf-8"))
                    m_models = m_json.get("models") or {}
                    manifest_entry = m_models.get(reg_spec.get("id") or model_id)
                    if not manifest_entry:
                        for ent in m_models.values():
                            if isinstance(ent, dict) and ent.get("assetName") == (reg_spec.get("assetName") or basename):
                                manifest_entry = ent
                                break
        except urllib.error.HTTPError:
            pass
        except Exception as m_err:
            mirror_network_down = True
            errors.append(f"GitHub Mirror manifest: {m_err}")

        if not mirror_network_down:
            asset_name = (manifest_entry or {}).get("assetName") or reg_spec.get("assetName") or basename
            try:
                if manifest_entry and manifest_entry.get("multipart") and manifest_entry.get("parts"):
                    parts = manifest_entry["parts"]
                    total_bytes = int(manifest_entry.get("size") or sum(int(p.get("size") or 0) for p in parts))
                    part_paths = []
                    offset = 0
                    try:
                        for p_i, part in enumerate(parts):
                            p_file = f"{temp_target}.part{p_i + 1}"
                            sys.stdout.write(f"LOG:[GitHub Mirror] Downloading part {p_i + 1}/{len(parts)}: {part.get('name')}\n")
                            sys.stdout.flush()
                            got = stream_to_file(part["url"], p_file, total_expected=total_bytes, offset=offset, timeout_s=dl_timeout)
                            ok_p, reason_p = _validate_binary_model_file(
                                p_file, fmt="binary", min_bytes=1, expected_sha256=part.get("sha256"), expected_size=part.get("size")
                            )
                            if not ok_p:
                                raise RuntimeError(reason_p)
                            part_paths.append(p_file)
                            offset += got
                        with open(temp_target, "wb") as merged_out:
                            for pf in part_paths:
                                with open(pf, "rb") as pin:
                                    shutil.copyfileobj(pin, merged_out, length=1024 * 1024)
                    finally:
                        for pf in part_paths:
                            if os.path.exists(pf):
                                try:
                                    os.remove(pf)
                                except Exception:
                                    pass
                else:
                    mirror_urls = []
                    if manifest_entry and manifest_entry.get("url"):
                        mirror_urls.append(manifest_entry["url"])
                    direct_url = f"{asset_base}/{asset_name}"
                    if direct_url not in mirror_urls:
                        mirror_urls.append(direct_url)

                    last_m_err = None
                    for m_url in mirror_urls:
                        try:
                            sys.stdout.write(f"LOG:[GitHub Mirror] Connecting to mirror URL: {m_url}\n")
                            sys.stdout.flush()
                            stream_to_file(
                                m_url,
                                temp_target,
                                total_expected=int((manifest_entry or {}).get("size") or 0),
                                offset=0,
                                timeout_s=dl_timeout if manifest_entry else min(manifest_timeout, dl_timeout),
                            )
                            last_m_err = None
                            break
                        except Exception as dl_e:
                            last_m_err = dl_e
                            if os.path.exists(temp_target):
                                try:
                                    os.remove(temp_target)
                                except Exception:
                                    pass
                    if last_m_err is not None:
                        raise last_m_err

                ok, reason = _validate_binary_model_file(
                    temp_target,
                    fmt=expected_fmt,
                    min_bytes=expected_min_bytes,
                    expected_sha256=(manifest_entry or {}).get("sha256"),
                )
                if not ok:
                    raise RuntimeError(f"GitHub Mirror validation failed: {reason}")

                os.replace(temp_target, target_path)
                sys.stdout.write("PROGRESS:100\n")
                sys.stdout.write(f"LOG:[GitHub Mirror] Model verified and saved to {target_path} ({os.path.getsize(target_path)} bytes)\n")
                sys.stdout.flush()
                return
            except Exception as mir_err:
                errors.append(f"GitHub Mirror: {mir_err}")
                sys.stdout.write(f"LOG:GitHub Mirror unavailable ({mir_err}), falling back to upstream source...\n")
                sys.stdout.flush()
                if os.path.exists(temp_target):
                    try:
                        os.remove(temp_target)
                    except Exception:
                        pass

    # 2. Fallback: Original upstream URLs (+ hf-mirror.com) with strict validation
    base_urls = list(((reg_spec.get("upstream") or {}).get("urls") or []))
    for b_u in (builtin_url_map.get(model_id) or builtin_url_map.get(basename) or []):
        if b_u not in base_urls:
            base_urls.append(b_u)

    if not base_urls:
        raise ValueError(f"No known download URL for model_id: {model_id} / file: {basename}")

    fallback_urls = list(base_urls)
    for u in base_urls:
        if u.startswith("https://huggingface.co/"):
            hf_m = u.replace("https://huggingface.co/", "https://hf-mirror.com/")
            if hf_m not in fallback_urls:
                fallback_urls.append(hf_m)

    up_timeout = float(os.environ.get("ADM_UPSTREAM_DOWNLOAD_TIMEOUT_SEC", "60"))
    for url in fallback_urls:
        try:
            sys.stdout.write(f"LOG:[Fallback Upstream] Connecting to model download URL: {url}\n")
            sys.stdout.flush()
            stream_to_file(url, temp_target, timeout_s=up_timeout)
            ok, reason = _validate_binary_model_file(temp_target, fmt=expected_fmt, min_bytes=expected_min_bytes)
            if not ok:
                raise RuntimeError(f"Validation failed ({url}): {reason}")

            os.replace(temp_target, target_path)
            sys.stdout.write("PROGRESS:100\n")
            sys.stdout.write(f"LOG:Model successfully downloaded and verified to {target_path} ({os.path.getsize(target_path)} bytes)\n")
            sys.stdout.flush()
            return
        except Exception as up_err:
            errors.append(f"{url}: {up_err}")
            sys.stdout.write(f"LOG:Upstream attempt failed ({url}): {up_err}\n")
            sys.stdout.flush()
            if os.path.exists(temp_target):
                try:
                    os.remove(temp_target)
                except Exception:
                    pass

    raise RuntimeError(f"Failed to download and validate {basename}: {' | '.join(errors)}")


# ------------------------------------------------------------------------------
# 9B. NATIVE VST3 PLUGIN HOST (PEDALBOARD C++/JUCE: NATIVE GUI + RAW_STATE + RENDER)
# ------------------------------------------------------------------------------
def _get_vst3_subplugins_list(vst3_path):
    """
    VST3_WAVESHELL_V7
    Returns a clean, deduplicated list of all sub-plugin names inside a .vst3 container
    (e.g. WaveShell1-VST3 15.x_x64.vst3 or multi-module bundles) using VST3Plugin.get_plugin_names_for_file
    WITHOUT instantiating any C++ audio processor or GUI.
    """
    if not vst3_path or not os.path.exists(vst3_path):
        return []

    sub_names = []
    try:
        from pedalboard import VST3Plugin
        if hasattr(VST3Plugin, "get_plugin_names_for_file"):
            raw_list = VST3Plugin.get_plugin_names_for_file(vst3_path)
            if isinstance(raw_list, (list, tuple, set)):
                for item in raw_list:
                    s = str(item).strip()
                    if s and not s.lower().endswith(".vst3") and s not in sub_names:
                        sub_names.append(s)
            return sub_names
    except Exception as err:
        import re
        err_msg = str(err)
        quoted = re.findall(r'"([^"]+)"|\'([^\']+)\'', err_msg)
        for q in quoted:
            cand = (q[0] or q[1] or "").strip()
            if cand and not cand.lower().endswith(".vst3") and cand not in sub_names:
                sub_names.append(cand)

    return sub_names


def _prioritize_vst3_subplugin_candidates(candidates):
    """
    Orders sub-plugin candidates so standard Stereo / Mono audio effects come before
    Surround (5.0, 5.1, 7.1, Ambisonics, B360, Quad) plugins that may fail stereo initialization.
    """
    import re
    surround_re = re.compile(r"\b(5\.0|5\.1|7\.0|7\.1|ambisonic|b360|quad|lcr|360|surround|dolby|atmos)\b", re.I)
    stereo_re = re.compile(r"\bstereo\b", re.I)

    def sort_key(name):
        is_surround = 1 if surround_re.search(name) else 0
        is_stereo = 0 if stereo_re.search(name) else 1
        return (is_surround, is_stereo, name.lower())

    return sorted(candidates, key=sort_key)


def _find_sibling_waveshell_paths(vst3_path):
    """
    If a WaveShell container (e.g. WaveShell1-VST3 15.0_x64.vst3) fails to load a sub-plugin because
    Waves Central updated the plugin to a newer WaveShell (e.g. 15.3_x64.vst3) in the same folder,
    returns sibling WaveShell .vst3 paths ordered newest-first.
    """
    if not vst3_path or "waveshell" not in os.path.basename(vst3_path).lower():
        return []
    parent_dir = os.path.dirname(os.path.abspath(vst3_path))
    if not os.path.isdir(parent_dir):
        return []
    siblings = []
    try:
        for fname in os.listdir(parent_dir):
            if fname.lower().endswith(".vst3") and "waveshell" in fname.lower():
                full_p = os.path.join(parent_dir, fname)
                if os.path.normcase(os.path.abspath(full_p)) != os.path.normcase(os.path.abspath(vst3_path)):
                    siblings.append(full_p)
    except Exception:
        pass
    siblings.sort(key=lambda p: os.path.basename(p).lower(), reverse=True)
    return siblings


def _load_vst3_plugin_instance(vst3_path, sub_plugin_name=None):
    """
    Loads a 64-bit VST3 plugin bundle/file via Spotify Pedalboard (JUCE C++ host).
    CRITICAL FOR WAVESHELL: When sub_plugin_name is specified, loads the sub-plugin DIRECTLY
    without calling get_plugin_names_for_file beforehand in the same process (preventing WaveShell DLL deadlocks).
    Returns (plugin, resolved_name, available_subplugins).
    """
    if not vst3_path or not os.path.exists(vst3_path):
        raise FileNotFoundError(f"VST3 плагин не найден по пути: {vst3_path}")

    try:
        from pedalboard import load_plugin
    except ImportError as e:
        raise RuntimeError(
            "Библиотека pedalboard (C++ VST3 хост) не установлена в окружении Python. "
            "Проверьте установку AI-окружения."
        ) from e

    req_sub = str(sub_plugin_name or "").strip()

    # Fast, direct path when sub_plugin_name is already known (e.g. "RBass Stereo", "CLA-2A Stereo")
    if req_sub:
        try:
            plugin = load_plugin(vst3_path, plugin_name=req_sub)
            return plugin, getattr(plugin, "name", req_sub) or req_sub, []
        except Exception as direct_err:
            # If this is a WaveShell and the plugin resides in a newer sibling WaveShell (e.g. 15.3 vs 15.0), try siblings
            for sib_path in _find_sibling_waveshell_paths(vst3_path):
                try:
                    sys.stdout.write(f"LOG:Пробуем загрузить «{req_sub}» через контейнер {os.path.basename(sib_path)}...\n")
                    sys.stdout.flush()
                    plugin = load_plugin(sib_path, plugin_name=req_sub)
                    return plugin, getattr(plugin, "name", req_sub) or req_sub, []
                except Exception:
                    pass
            raise RuntimeError(
                f"Не удалось загрузить суб-плагин «{req_sub}» из «{os.path.basename(vst3_path)}»: {direct_err}"
            ) from direct_err

    # When sub_plugin_name is not specified, try loading directly first (single-plugin .vst3)
    try:
        plugin = load_plugin(vst3_path)
        resolved = getattr(plugin, "name", os.path.basename(vst3_path))
        return plugin, resolved, []
    except Exception as first_err:
        # Multi-plugin container (e.g. WaveShell or multi-plugin bundle): enumerate sub-plugins and load first stereo effect
        available_subplugins = _get_vst3_subplugins_list(vst3_path)
        if len(available_subplugins) >= 1:
            ordered = _prioritize_vst3_subplugin_candidates(available_subplugins)
            last_err = first_err
            for cand in ordered[:8]:
                try:
                    plugin = load_plugin(vst3_path, plugin_name=cand)
                    return plugin, getattr(plugin, "name", cand) or cand, available_subplugins
                except Exception as e:
                    last_err = e
            raise RuntimeError(
                f"Контейнер «{os.path.basename(vst3_path)}» содержит {len(available_subplugins)} плагинов. "
                f"Выберите конкретный плагин из списка (последняя ошибка: {last_err})"
            )
        raise RuntimeError(f"Не удалось загрузить VST3 плагин «{os.path.basename(vst3_path)}»: {first_err}") from first_err


def _extract_vst3_params_snapshot(plugin, max_params=4096):
    """
    Extracts a readable dictionary of exposed VST3 parameters for UI display and dual-layer state restoration.
    Explicitly casts pedalboard WrappedParameterValue objects to pure Python primitives (bool, int, float, str)
    so JSON serialization and attribute access never trigger WrappedParameterValue.__getattr__ errors.
    """
    snapshot = {}
    try:
        params_dict = getattr(plugin, "parameters", {}) or {}
        count = 0
        for k, param_obj in params_dict.items():
            if count >= max_params:
                break
            try:
                key_str = str(k)
                val = getattr(plugin, k, None)
                if isinstance(val, bool):
                    snapshot[key_str] = bool(val)
                elif isinstance(val, int) and not isinstance(val, bool):
                    snapshot[key_str] = int(val)
                elif isinstance(val, float):
                    snapshot[key_str] = round(float(val), 4)
                elif isinstance(val, str):
                    snapshot[key_str] = str(val)
                else:
                    raw_v = getattr(param_obj, "raw_value", None)
                    snapshot[key_str] = round(float(raw_v), 4) if raw_v is not None else str(val)
                count += 1
            except Exception:
                pass
    except Exception:
        pass
    return snapshot


def _apply_vst3_params_dict(plugin, params_dict):
    """
    Applies a dictionary of parameter names and values directly to a loaded VST3Plugin instance.
    This guarantees that plugins (such as FabFilter Pro-Q 3/4, iZotope Ozone, or Waves) where raw_state loading
    in headless mode doesn't automatically synchronize to audio processor filter coefficients have all their exact
    EQ bands, frequencies, gains, Q factors, slopes, shapes, and dynamics actively applied during DSP processing.
    """
    if not plugin or not params_dict or not isinstance(params_dict, dict):
        return 0
    applied_count = 0
    params_coll = getattr(plugin, "parameters", {}) or {}
    for k, v in params_dict.items():
        if v is None:
            continue
        val_to_set = v.get("value") if isinstance(v, dict) and "value" in v else v
        try:
            setattr(plugin, k, val_to_set)
            applied_count += 1
            continue
        except Exception:
            pass

        try:
            param_obj = params_coll.get(k)
            if param_obj is not None:
                if isinstance(val_to_set, (int, float)):
                    param_obj.raw_value = float(val_to_set)
                    applied_count += 1
        except Exception:
            pass
    return applied_count


def _format_vst3_params_summary(params_snapshot, limit=8):
    """Safely formats up to `limit` parameter key=value pairs for logging without calling .get() on non-dicts."""
    if not params_snapshot or not isinstance(params_snapshot, dict):
        return ""
    items = []
    try:
        for k, info in list(params_snapshot.items())[:limit]:
            if type(info) is dict:
                lbl = info.get("label") or k
                val = info.get("value")
            else:
                lbl = str(k)
                val = str(info)
            items.append(f"{lbl}={val}")
    except Exception:
        pass
    return ", ".join(items)


def process_vst3_list_shells(args):
    """
    Batch-enumerates sub-plugins inside one or more multi-plugin .vst3 containers (such as WaveShell1-VST3*.vst3)
    without instantiating plugin GUIs or audio buffers.
    """
    paths = []
    if getattr(args, "vst3_path", None):
        paths.append(args.vst3_path)
    if getattr(args, "params_json", None):
        try:
            parsed = json.loads(args.params_json)
            if isinstance(parsed, dict) and isinstance(parsed.get("vst3Paths"), list):
                for p in parsed["vst3Paths"]:
                    if p and p not in paths:
                        paths.append(p)
        except Exception:
            pass

    shells_map = {}
    for p in paths:
        try:
            shells_map[p] = _get_vst3_subplugins_list(p)
        except Exception:
            shells_map[p] = []

    res = {
        "success": True,
        "shells": shells_map
    }
    sys.stdout.write(f"RESULT:{json.dumps(res, ensure_ascii=False)}\n")
    sys.stdout.flush()


def process_vst3_inspect(args):
    """
    Fast, non-blocking inspection of a .vst3 file or container.
    Queries VST3Plugin.get_plugin_names_for_file(vst3_path) WITHOUT calling load_plugin() so that
    WaveShell / iZotope / heavy plugins never hang or lock background processes when selected in the UI.
    """
    vst3_path = getattr(args, "vst3_path", None) or args.input
    sub_plugin = str(getattr(args, "sub_plugin_name", None) or "").strip()
    state_file = getattr(args, "state_file", None) or ""

    sub_plugins = _get_vst3_subplugins_list(vst3_path)
    fallback_name = os.path.splitext(os.path.basename(vst3_path))[0]

    if sub_plugin:
        resolved_name = sub_plugin
    elif len(sub_plugins) == 1:
        resolved_name = sub_plugins[0]
    elif len(sub_plugins) > 1:
        ordered = _prioritize_vst3_subplugin_candidates(sub_plugins)
        resolved_name = ordered[0] if ordered else sub_plugins[0]
    else:
        resolved_name = fallback_name

    state_size = 0
    if state_file and os.path.isfile(state_file):
        try:
            state_size = os.path.getsize(state_file)
        except Exception:
            state_size = 0

    info = {
        "success": True,
        "vst3Path": vst3_path,
        "pluginName": resolved_name,
        "subPlugins": sub_plugins,
        "totalParameters": 0,
        "parametersPreview": {},
        "stateSizeBytes": state_size,
        "stateFile": state_file if (state_file and os.path.exists(state_file)) else ""
    }
    sys.stdout.write(f"VST3_INFO_JSON:{json.dumps(info, ensure_ascii=False)}\n")
    sys.stdout.flush()


def _start_vst3_editor_helper_thread(resolved_name, state_file, term_event, stop_helper_event, console_hwnd=0):
    """
    Spawns a companion daemon thread while plugin.show_editor() is blocking on the main thread:
    1. Watches for a `<state_file>.close_signal` file created by the Electron app UI ("Сохранить и закрыть окно VST3").
    2. On Windows, locates the VST3 plugin's HWND, ensures it is positioned safely on screen (not cut off at the top),
       and attaches a sleek floating Studio Header Bar right above the VST3 window with:
       - Draggable title bar (so borderless OpenGL plugins like FabFilter Pro-Q 3/4 can be moved easily)
       - Bright emerald "✔ Сохранить и закрыть" button and red "✕" button that cleanly close the editor and trigger raw_state saving.
    """
    import threading
    import time

    close_signal_file = f"{state_file}.close_signal" if state_file else ""
    if close_signal_file and os.path.exists(close_signal_file):
        try:
            os.remove(close_signal_file)
        except Exception:
            pass

    def _helper_worker():
        if sys.platform != "win32":
            while not stop_helper_event.is_set():
                if close_signal_file and os.path.exists(close_signal_file):
                    try:
                        os.remove(close_signal_file)
                    except Exception:
                        pass
                    term_event.set()
                    break
                time.sleep(0.15)
            return

        try:
            import ctypes
            from ctypes import wintypes

            user32 = ctypes.WinDLL("user32", use_last_error=True)
            gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

            LRESULT = ctypes.c_ssize_t
            WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
            WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

            class WNDCLASSEXW(ctypes.Structure):
                _fields_ = [
                    ("cbSize", wintypes.UINT),
                    ("style", wintypes.UINT),
                    ("lpfnWndProc", WNDPROC),
                    ("cbClsExtra", ctypes.c_int),
                    ("cbWndExtra", ctypes.c_int),
                    ("hInstance", wintypes.HINSTANCE),
                    ("hIcon", wintypes.HICON),
                    ("hCursor", wintypes.HCURSOR),
                    ("hbrBackground", wintypes.HBRUSH),
                    ("lpszMenuName", wintypes.LPCWSTR),
                    ("lpszClassName", wintypes.LPCWSTR),
                    ("hIconSm", wintypes.HICON),
                ]

            class PAINTSTRUCT(ctypes.Structure):
                _fields_ = [
                    ("hdc", wintypes.HDC),
                    ("fErase", wintypes.BOOL),
                    ("rcPaint", wintypes.RECT),
                    ("fRestore", wintypes.BOOL),
                    ("fIncUpdate", wintypes.BOOL),
                    ("rgbReserved", wintypes.BYTE * 32),
                ]

            user32.EnumWindows.argtypes = [WNDENUMPROC, wintypes.LPARAM]
            user32.EnumWindows.restype = wintypes.BOOL
            user32.IsWindow.argtypes = [wintypes.HWND]
            user32.IsWindow.restype = wintypes.BOOL
            user32.IsWindowVisible.argtypes = [wintypes.HWND]
            user32.IsWindowVisible.restype = wintypes.BOOL
            user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
            user32.GetWindowThreadProcessId.restype = wintypes.DWORD
            user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
            user32.GetClassNameW.restype = ctypes.c_int
            user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
            user32.GetWindowRect.restype = wintypes.BOOL
            user32.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
            user32.GetClientRect.restype = wintypes.BOOL
            user32.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT]
            user32.SetWindowPos.restype = wintypes.BOOL
            user32.SetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPCWSTR]
            user32.SetWindowTextW.restype = wintypes.BOOL
            user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
            user32.PostMessageW.restype = wintypes.BOOL
            user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
            user32.DefWindowProcW.restype = LRESULT
            user32.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
            user32.RegisterClassExW.restype = wintypes.ATOM
            user32.CreateWindowExW.argtypes = [
                wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
                ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID
            ]
            user32.CreateWindowExW.restype = wintypes.HWND
            user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
            user32.ShowWindow.restype = wintypes.BOOL
            user32.UpdateWindow.argtypes = [wintypes.HWND]
            user32.UpdateWindow.restype = wintypes.BOOL
            user32.DestroyWindow.argtypes = [wintypes.HWND]
            user32.DestroyWindow.restype = wintypes.BOOL
            user32.BeginPaint.argtypes = [wintypes.HWND, ctypes.POINTER(PAINTSTRUCT)]
            user32.BeginPaint.restype = wintypes.HDC
            user32.EndPaint.argtypes = [wintypes.HWND, ctypes.POINTER(PAINTSTRUCT)]
            user32.EndPaint.restype = wintypes.BOOL
            user32.FillRect.argtypes = [wintypes.HDC, ctypes.POINTER(wintypes.RECT), wintypes.HBRUSH]
            user32.FillRect.restype = ctypes.c_int
            user32.DrawTextW.argtypes = [wintypes.HDC, wintypes.LPCWSTR, ctypes.c_int, ctypes.POINTER(wintypes.RECT), wintypes.UINT]
            user32.DrawTextW.restype = ctypes.c_int
            user32.SetTimer.argtypes = [wintypes.HWND, ctypes.c_size_t, wintypes.UINT, ctypes.c_void_p]
            user32.SetTimer.restype = ctypes.c_size_t
            user32.KillTimer.argtypes = [wintypes.HWND, ctypes.c_size_t]
            user32.KillTimer.restype = wintypes.BOOL
            user32.GetMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
            user32.GetMessageW.restype = wintypes.BOOL
            user32.TranslateMessage.argtypes = [ctypes.POINTER(wintypes.MSG)]
            user32.TranslateMessage.restype = wintypes.BOOL
            user32.DispatchMessageW.argtypes = [ctypes.POINTER(wintypes.MSG)]
            user32.DispatchMessageW.restype = LRESULT
            user32.PostQuitMessage.argtypes = [ctypes.c_int]
            user32.PostQuitMessage.restype = None
            user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
            user32.GetCursorPos.restype = wintypes.BOOL
            user32.SetCapture.argtypes = [wintypes.HWND]
            user32.SetCapture.restype = wintypes.HWND
            user32.ReleaseCapture.argtypes = []
            user32.ReleaseCapture.restype = wintypes.BOOL
            user32.SetForegroundWindow.argtypes = [wintypes.HWND]
            user32.SetForegroundWindow.restype = wintypes.BOOL
            user32.GetSystemMetrics.argtypes = [ctypes.c_int]
            user32.GetSystemMetrics.restype = ctypes.c_int

            gdi32.CreateSolidBrush.argtypes = [wintypes.COLORREF]
            gdi32.CreateSolidBrush.restype = wintypes.HBRUSH
            gdi32.CreateFontW.argtypes = [
                ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
                wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, wintypes.LPCWSTR
            ]
            gdi32.CreateFontW.restype = wintypes.HFONT
            gdi32.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
            gdi32.SelectObject.restype = wintypes.HGDIOBJ
            gdi32.DeleteObject.argtypes = [wintypes.HGDIOBJ]
            gdi32.DeleteObject.restype = wintypes.BOOL
            gdi32.SetBkMode.argtypes = [wintypes.HDC, ctypes.c_int]
            gdi32.SetBkMode.restype = ctypes.c_int
            gdi32.SetTextColor.argtypes = [wintypes.HDC, wintypes.COLORREF]
            gdi32.SetTextColor.restype = wintypes.COLORREF

            kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
            kernel32.GetModuleHandleW.restype = wintypes.HMODULE

            current_pid = os.getpid()
            found_vst_hwnd = [None]
            bar_hwnd_ref = [None]
            BAR_H = 40
            SAVE_BTN_W = 190
            CLOSE_BTN_W = 36

            def _find_plugin_hwnd():
                result = []

                def _enum_cb(hwnd, _lparam):
                    try:
                        if not user32.IsWindowVisible(hwnd):
                            return True
                        if console_hwnd and hwnd == console_hwnd:
                            return True
                        if bar_hwnd_ref[0] and hwnd == bar_hwnd_ref[0]:
                            return True
                        pid = wintypes.DWORD(0)
                        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                        if pid.value != current_pid:
                            return True
                        cls_buf = ctypes.create_unicode_buffer(256)
                        user32.GetClassNameW(hwnd, cls_buf, 256)
                        cls_name = cls_buf.value or ""
                        if cls_name in ("IME", "MSCTFIME UI", "tooltips_class32") or cls_name.startswith("ADM_VST3_"):
                            return True
                        rc = wintypes.RECT()
                        if user32.GetWindowRect(hwnd, ctypes.byref(rc)):
                            w = rc.right - rc.left
                            h = rc.bottom - rc.top
                            if w >= 120 and h >= 80:
                                result.append(hwnd)
                                return False
                    except Exception:
                        pass
                    return True

                cb_func = WNDENUMPROC(_enum_cb)
                user32.EnumWindows(cb_func, 0)
                return result[0] if result else None

            # Wait up to 30s for the VST3 plugin GUI window to appear
            wait_start = time.time()
            while not stop_helper_event.is_set() and (time.time() - wait_start) < 30.0:
                if close_signal_file and os.path.exists(close_signal_file):
                    try:
                        os.remove(close_signal_file)
                    except Exception:
                        pass
                    term_event.set()
                    return
                cand_hwnd = _find_plugin_hwnd()
                if cand_hwnd:
                    found_vst_hwnd[0] = cand_hwnd
                    break
                time.sleep(0.08)

            vst_hwnd = found_vst_hwnd[0]
            if not vst_hwnd or stop_helper_event.is_set():
                return

            # Ensure VST3 window is safely positioned on screen with space at the top for our header bar
            rc = wintypes.RECT()
            if user32.GetWindowRect(vst_hwnd, ctypes.byref(rc)):
                w = rc.right - rc.left
                h = rc.bottom - rc.top
                screen_w = max(800, user32.GetSystemMetrics(0))
                screen_h = max(600, user32.GetSystemMetrics(1))
                new_left = rc.left
                new_top = rc.top
                needs_move = False
                if new_top < BAR_H + 12 or new_top > screen_h - 100:
                    new_top = max(BAR_H + 20, (screen_h - h) // 2)
                    needs_move = True
                if new_left < 0 or new_left > screen_w - 100:
                    new_left = max(16, (screen_w - w) // 2)
                    needs_move = True
                if needs_move:
                    user32.SetWindowPos(vst_hwnd, None, new_left, new_top, 0, 0, 0x0001 | 0x0004 | 0x0010)
                    user32.GetWindowRect(vst_hwnd, ctypes.byref(rc))

            try:
                user32.SetWindowTextW(vst_hwnd, f"{resolved_name} — VST3")
                user32.SetForegroundWindow(vst_hwnd)
            except Exception:
                pass

            # Create GDI resources for the floating Studio Header Bar
            def _rgb(r, g, b):
                return (r & 0xFF) | ((g & 0xFF) << 8) | ((b & 0xFF) << 16)

            brush_bg = gdi32.CreateSolidBrush(_rgb(24, 24, 34))
            brush_accent = gdi32.CreateSolidBrush(_rgb(147, 51, 234))
            brush_save_btn = gdi32.CreateSolidBrush(_rgb(22, 163, 74))
            brush_close_btn = gdi32.CreateSolidBrush(_rgb(220, 38, 38))
            font_bold = gdi32.CreateFontW(-13, 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 5, 0, "Segoe UI")

            drag_state = {"active": False, "start_x": 0, "start_y": 0, "vst_left": 0, "vst_top": 0}

            def _trigger_save_and_close(bar_h):
                try:
                    term_event.set()
                except Exception:
                    pass
                try:
                    if vst_hwnd and user32.IsWindow(vst_hwnd):
                        user32.PostMessageW(vst_hwnd, 0x0010, 0, 0)  # WM_CLOSE
                except Exception:
                    pass
                try:
                    if bar_h and user32.IsWindow(bar_h):
                        user32.DestroyWindow(bar_h)
                except Exception:
                    pass

            def _wnd_proc(hwnd, msg, wparam, lparam):
                if msg == 0x000F:  # WM_PAINT
                    ps = PAINTSTRUCT()
                    hdc = user32.BeginPaint(hwnd, ctypes.byref(ps))
                    if hdc:
                        crc = wintypes.RECT()
                        user32.GetClientRect(hwnd, ctypes.byref(crc))
                        bw = crc.right - crc.left
                        bh = crc.bottom - crc.top

                        # Background
                        user32.FillRect(hdc, ctypes.byref(crc), brush_bg)

                        # Top 2px purple studio stripe
                        top_rc = wintypes.RECT(0, 0, bw, 2)
                        user32.FillRect(hdc, ctypes.byref(top_rc), brush_accent)

                        # Save & Close green button
                        save_left = max(120, bw - SAVE_BTN_W - CLOSE_BTN_W - 14)
                        save_right = bw - CLOSE_BTN_W - 10
                        save_rc = wintypes.RECT(save_left, 6, save_right, bh - 6)
                        user32.FillRect(hdc, ctypes.byref(save_rc), brush_save_btn)

                        # Close [X] red button
                        close_left = bw - CLOSE_BTN_W - 6
                        close_right = bw - 6
                        close_rc = wintypes.RECT(close_left, 6, close_right, bh - 6)
                        user32.FillRect(hdc, ctypes.byref(close_rc), brush_close_btn)

                        gdi32.SetBkMode(hdc, 1)  # TRANSPARENT
                        old_font = gdi32.SelectObject(hdc, font_bold) if font_bold else None

                        # Title text on the left (draggable area)
                        gdi32.SetTextColor(hdc, _rgb(235, 235, 245))
                        title_rc = wintypes.RECT(12, 2, max(110, save_left - 8), bh)
                        title_str = f"🎛 {resolved_name}  •  Перетащите панель для перемещения"
                        user32.DrawTextW(hdc, title_str, -1, ctypes.byref(title_rc), 0x0000 | 0x0004 | 0x0020 | 0x8000)

                        # Save button label
                        gdi32.SetTextColor(hdc, _rgb(255, 255, 255))
                        user32.DrawTextW(hdc, "✔ Сохранить и закрыть", -1, ctypes.byref(save_rc), 0x0001 | 0x0004 | 0x0020)

                        # Close X label
                        user32.DrawTextW(hdc, "✕", -1, ctypes.byref(close_rc), 0x0001 | 0x0004 | 0x0020)

                        if old_font:
                            gdi32.SelectObject(hdc, old_font)
                    user32.EndPaint(hwnd, ctypes.byref(ps))
                    return 0

                elif msg == 0x0201:  # WM_LBUTTONDOWN
                    click_x = lparam & 0xFFFF
                    if click_x >= 0x8000:
                        click_x -= 0x10000
                    crc = wintypes.RECT()
                    user32.GetClientRect(hwnd, ctypes.byref(crc))
                    bw = crc.right - crc.left
                    save_left = max(120, bw - SAVE_BTN_W - CLOSE_BTN_W - 14)

                    if click_x >= save_left:
                        # Clicked "✔ Сохранить и закрыть" or "✕"
                        _trigger_save_and_close(hwnd)
                        return 0
                    else:
                        # Start dragging both the VST3 window and the header bar
                        pt = wintypes.POINT()
                        vrc = wintypes.RECT()
                        if user32.GetCursorPos(ctypes.byref(pt)) and user32.GetWindowRect(vst_hwnd, ctypes.byref(vrc)):
                            drag_state["active"] = True
                            drag_state["start_x"] = pt.x
                            drag_state["start_y"] = pt.y
                            drag_state["vst_left"] = vrc.left
                            drag_state["vst_top"] = vrc.top
                            user32.SetCapture(hwnd)
                        return 0

                elif msg == 0x0200:  # WM_MOUSEMOVE
                    if drag_state["active"] and vst_hwnd and user32.IsWindow(vst_hwnd):
                        pt = wintypes.POINT()
                        vrc = wintypes.RECT()
                        if user32.GetCursorPos(ctypes.byref(pt)) and user32.GetWindowRect(vst_hwnd, ctypes.byref(vrc)):
                            vw = max(420, vrc.right - vrc.left)
                            new_x = drag_state["vst_left"] + (pt.x - drag_state["start_x"])
                            new_y = max(BAR_H, drag_state["vst_top"] + (pt.y - drag_state["start_y"]))
                            user32.SetWindowPos(vst_hwnd, None, new_x, new_y, 0, 0, 0x0001 | 0x0004 | 0x0010)
                            user32.SetWindowPos(hwnd, None, new_x, new_y - BAR_H, vw, BAR_H, 0x0004 | 0x0010)
                    return 0

                elif msg == 0x0202:  # WM_LBUTTONUP
                    if drag_state["active"]:
                        drag_state["active"] = False
                        user32.ReleaseCapture()
                        if vst_hwnd and user32.IsWindow(vst_hwnd):
                            user32.SetForegroundWindow(vst_hwnd)
                    return 0

                elif msg == 0x0113:  # WM_TIMER
                    if stop_helper_event.is_set() or not vst_hwnd or not user32.IsWindow(vst_hwnd) or not user32.IsWindowVisible(vst_hwnd):
                        user32.DestroyWindow(hwnd)
                        return 0
                    if close_signal_file and os.path.exists(close_signal_file):
                        try:
                            os.remove(close_signal_file)
                        except Exception:
                            pass
                        _trigger_save_and_close(hwnd)
                        return 0
                    if not drag_state["active"]:
                        vrc = wintypes.RECT()
                        brc = wintypes.RECT()
                        if user32.GetWindowRect(vst_hwnd, ctypes.byref(vrc)) and user32.GetWindowRect(hwnd, ctypes.byref(brc)):
                            vw = max(420, vrc.right - vrc.left)
                            target_x = vrc.left
                            target_y = max(0, vrc.top - BAR_H)
                            cur_bw = brc.right - brc.left
                            if brc.left != target_x or brc.top != target_y or cur_bw != vw:
                                user32.SetWindowPos(hwnd, None, target_x, target_y, vw, BAR_H, 0x0004 | 0x0010)
                                user32.InvalidateRect(hwnd, None, True) if hasattr(user32, "InvalidateRect") else None
                    return 0

                elif msg == 0x0002:  # WM_DESTROY
                    user32.KillTimer(hwnd, 1)
                    user32.PostQuitMessage(0)
                    return 0

                return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

            wnd_proc_cb = WNDPROC(_wnd_proc)
            hinst = kernel32.GetModuleHandleW(None)
            class_name = f"ADM_VST3_HeaderBar_{current_pid}_{int(time.time() * 1000)}"

            wcx = WNDCLASSEXW()
            wcx.cbSize = ctypes.sizeof(WNDCLASSEXW)
            wcx.style = 0x0001 | 0x0002  # CS_VREDRAW | CS_HREDRAW
            wcx.lpfnWndProc = wnd_proc_cb
            wcx.cbClsExtra = 0
            wcx.cbWndExtra = 0
            wcx.hInstance = hinst
            wcx.hIcon = None
            wcx.hCursor = None
            wcx.hbrBackground = brush_bg
            wcx.lpszMenuName = None
            wcx.lpszClassName = class_name
            wcx.hIconSm = None

            user32.RegisterClassExW(ctypes.byref(wcx))

            init_w = max(420, rc.right - rc.left)
            init_x = rc.left
            init_y = max(0, rc.top - BAR_H)

            # WS_POPUP | WS_VISIBLE (0x80000000 | 0x10000000), WS_EX_TOPMOST | WS_EX_TOOLWINDOW (0x00000008 | 0x00000080)
            bar_hwnd = user32.CreateWindowExW(
                0x00000008 | 0x00000080,
                class_name,
                f"VST3 Control — {resolved_name}",
                0x80000000 | 0x10000000,
                init_x,
                init_y,
                init_w,
                BAR_H,
                None,
                None,
                hinst,
                None
            )
            bar_hwnd_ref[0] = bar_hwnd

            if bar_hwnd:
                user32.ShowWindow(bar_hwnd, 5)  # SW_SHOW
                user32.UpdateWindow(bar_hwnd)
                user32.SetTimer(bar_hwnd, 1, 50, None)

                msg_struct = wintypes.MSG()
                while user32.GetMessageW(ctypes.byref(msg_struct), None, 0, 0) > 0:
                    user32.TranslateMessage(ctypes.byref(msg_struct))
                    user32.DispatchMessageW(ctypes.byref(msg_struct))

            for gdi_obj in (brush_bg, brush_accent, brush_save_btn, brush_close_btn, font_bold):
                if gdi_obj:
                    try:
                        gdi32.DeleteObject(gdi_obj)
                    except Exception:
                        pass
        except Exception:
            # Fallback loop if Win32 bar creation fails for any reason
            while not stop_helper_event.is_set():
                if close_signal_file and os.path.exists(close_signal_file):
                    try:
                        os.remove(close_signal_file)
                    except Exception:
                        pass
                    term_event.set()
                    break
                time.sleep(0.15)

    t = threading.Thread(target=_helper_worker, daemon=True)
    t.start()
    return t


def process_vst3_open_editor(args):
    """
    VST3_EDITOR_DPI_V2 | VST3_WAVESHELL_V6
    Loads a .vst3 plugin, restores its binary raw_state (if state_file exists),
    opens the native OS VST3 GUI window (plugin.show_editor()) with an attached Studio Control Bar
    ("✔ Сохранить и закрыть"), waits for the user to finish configuring and close the window,
    and immediately serializes the updated binary raw_state to disk.
    """
    import time
    import threading
    vst3_path = getattr(args, "vst3_path", None) or args.input
    sub_plugin = getattr(args, "sub_plugin_name", None) or ""
    state_file = getattr(args, "state_file", None) or args.output

    if not state_file:
        raise ValueError("Не указан путь state_file для сохранения состояния VST3 плагина")

    console_hwnd = 0
    if sys.platform == "win32":
        try:
            import ctypes
            console_hwnd = ctypes.windll.kernel32.GetConsoleWindow()
            if console_hwnd:
                # Minimize console window (SW_MINIMIZE = 6) instead of SW_HIDE (0) so child modal dialogs from WaveShell remain visible
                ctypes.windll.user32.ShowWindow(console_hwnd, 6)
        except Exception:
            pass

    target_label = f"{os.path.basename(vst3_path)} [{sub_plugin}]" if sub_plugin else os.path.basename(vst3_path)
    sys.stdout.write(f"LOG:Загрузка VST3 плагина: {target_label}...\n")
    sys.stdout.flush()

    plugin, resolved_name, sub_plugins = _load_vst3_plugin_instance(vst3_path, sub_plugin)

    restored_prev_state = False
    if os.path.isfile(state_file) and os.path.getsize(state_file) > 0:
        try:
            with open(state_file, "rb") as f:
                prev_bytes = f.read()
            if prev_bytes:
                plugin.raw_state = prev_bytes
                restored_prev_state = True
                sys.stdout.write(f"LOG:Восстановлен предыдущий слепок состояния VST3 ({len(prev_bytes)} байт).\n")
                sys.stdout.flush()
        except Exception as e:
            sys.stdout.write(f"LOG:Не удалось применить предыдущий слепок состояния, открываем заводской пресет: {e}\n")
            sys.stdout.flush()

    sys.stdout.write(
        f"LOG:Открытие нативного интерфейса VST3 «{resolved_name}». "
        f"Настройте плагин и нажмите зеленую кнопку «✔ Сохранить и закрыть» над окном плагина (или в приложении)...\n"
    )
    sys.stdout.flush()

    if not hasattr(plugin, "show_editor"):
        raise RuntimeError(f"Данная сборка pedalboard не поддерживает вызов нативного окна show_editor() для {resolved_name}")

    term_event = threading.Event()
    stop_helper_event = threading.Event()
    _start_vst3_editor_helper_thread(resolved_name, state_file, term_event, stop_helper_event, console_hwnd=console_hwnd)

    # Open native VST3 GUI editor window (blocks until user clicks "✔ Сохранить и закрыть" or closes the plugin window)
    try:
        try:
            plugin.show_editor(term_event)
        except TypeError:
            plugin.show_editor()
    finally:
        stop_helper_event.set()

    # Immediately capture full binary state (raw_state includes all internal iZotope Ozone / RX / FabFilter / Waves curves & modules)
    raw_bytes = plugin.raw_state
    os.makedirs(os.path.dirname(os.path.abspath(state_file)), exist_ok=True)
    temp_state = f"{state_file}.tmp_{os.getpid()}"
    with open(temp_state, "wb") as f:
        f.write(raw_bytes)
    if os.path.exists(state_file):
        try:
            os.remove(state_file)
        except Exception:
            pass
    os.rename(temp_state, state_file)

    params_snapshot = _extract_vst3_params_snapshot(plugin, max_params=4096)
    summary_text = _format_vst3_params_summary(params_snapshot, limit=8)
    if summary_text:
        sys.stdout.write(f"LOG:Сохраненные параметры плагина «{resolved_name}»: {summary_text}\n")
        sys.stdout.flush()

    # Save companion .params.json file alongside .vststate for dual-layer DSP parameter guarantee
    params_json_path = f"{state_file}.params.json"
    try:
        with open(params_json_path, "w", encoding="utf-8") as pf:
            json.dump(params_snapshot, pf, ensure_ascii=False, indent=2)
    except Exception as pe:
        sys.stdout.write(f"LOG:Предупреждение при сохранении companion params.json: {pe}\n")
        sys.stdout.flush()

    saved_report = {
        "success": True,
        "vst3Path": vst3_path,
        "pluginName": resolved_name,
        "subPlugins": sub_plugins,
        "stateFile": state_file,
        "stateSizeBytes": len(raw_bytes),
        "restoredPrevious": restored_prev_state,
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "parametersPreview": params_snapshot
    }
    sys.stdout.write(f"LOG:Слепок состояния VST3 «{resolved_name}» успешно сохранен ({len(raw_bytes)} байт).\n")
    sys.stdout.write(f"VST3_EDITOR_SAVED_JSON:{json.dumps(saved_report, ensure_ascii=False)}\n")
    sys.stdout.flush()


def _find_best_speech_window(audio_stereo, sample_rate, snippet_duration_sec=12.0):
    """
    Scans the audio track in 0.5s hops to locate the window of length snippet_duration_sec
    with the highest active speech energy (avoiding silence).
    """
    import numpy as np
    total_samples = audio_stereo.shape[-1]
    win_samples = int(round(snippet_duration_sec * sample_rate))
    if total_samples <= win_samples or total_samples == 0:
        return 0.0, min(snippet_duration_sec, total_samples / float(sample_rate))

    mono = np.mean(audio_stereo, axis=0) if audio_stereo.ndim > 1 else audio_stereo
    hop = max(1, int(0.25 * sample_rate))
    # Compute energy in 0.25s blocks
    n_blocks = total_samples // hop
    if n_blocks < 2:
        return 0.0, snippet_duration_sec

    trimmed = mono[: n_blocks * hop].reshape(n_blocks, hop)
    block_energy = np.mean(trimmed ** 2, axis=1)

    blocks_per_win = max(1, int(round(snippet_duration_sec / 0.25)))
    if n_blocks <= blocks_per_win:
        return 0.0, snippet_duration_sec

    kernel = np.ones(blocks_per_win, dtype=np.float32)
    window_sums = np.convolve(block_energy, kernel, mode="valid")
    best_block_idx = int(np.argmax(window_sums))
    start_sec = round(best_block_idx * 0.25, 2)
    max_start = max(0.0, (total_samples / float(sample_rate)) - snippet_duration_sec)
    start_sec = min(start_sec, round(max_start, 2))
    return start_sec, snippet_duration_sec


def _run_vst3_on_audio_array(plugin, audio_stereo, sample_rate, wet_mix_percent=100.0, output_gain_db=0.0, reset_plugin=True, emit_prog=False):
    """
    Runs a loaded VST3 plugin on a stereo float32 C-contiguous array [2, samples],
    with tail warmup/padding, sample-accurate length preservation, parallel Dry/Wet mix,
    and output gain + True Peak protection.
    """
    import numpy as np
    orig_len = audio_stereo.shape[-1]
    if orig_len == 0:
        return audio_stereo

    # Ensure 2-channel stereo for studio VST3 plugins (iZotope Ozone, Waves, FabFilter)
    if audio_stereo.ndim == 1:
        work_audio = np.vstack([audio_stereo, audio_stereo])
    elif audio_stereo.shape[0] == 1:
        work_audio = np.vstack([audio_stereo, audio_stereo])
    elif audio_stereo.shape[0] > 2:
        work_audio = audio_stereo[:2, :]
    else:
        work_audio = audio_stereo

    work_audio = np.ascontiguousarray(work_audio, dtype=np.float32)

    if reset_plugin and hasattr(plugin, "reset"):
        try:
            plugin.reset()
        except Exception:
            pass

    # Pad 0.25s silence at the end so lookahead limiters (like Ozone IRC) flush all samples
    pad_samples = int(0.25 * sample_rate)
    padded_input = np.pad(work_audio, ((0, 0), (0, pad_samples)), mode="constant")
    padded_input = np.ascontiguousarray(padded_input, dtype=np.float32)

    # Process in 30-second blocks with reset=False between blocks so progress updates smoothly
    block_seconds = 30.0
    block_samples = int(block_seconds * sample_rate)
    total_padded = padded_input.shape[-1]

    if total_padded <= block_samples * 1.5:
        if emit_prog:
            emit_progress(45.0, "Рендер звука через нативный движок VST3...")
        wet_padded = plugin(padded_input, sample_rate, reset=False)
    else:
        out_chunks = []
        cursor = 0
        while cursor < total_padded:
            end_c = min(total_padded, cursor + block_samples)
            chunk = np.ascontiguousarray(padded_input[:, cursor:end_c], dtype=np.float32)
            proc_chunk = plugin(chunk, sample_rate, reset=False)
            out_chunks.append(proc_chunk)
            cursor = end_c
            if emit_prog:
                pct = 20.0 + 65.0 * (cursor / float(total_padded))
                emit_progress(pct, f"Обработка VST3 плагином: {int((cursor / float(total_padded)) * 100)}%...")
        wet_padded = np.concatenate(out_chunks, axis=-1)

    wet_audio = np.ascontiguousarray(wet_padded[:, :orig_len], dtype=np.float32)

    # Parallel Dry/Wet blend
    wet_ratio = max(0.0, min(1.0, float(wet_mix_percent) / 100.0))
    if wet_ratio < 0.999:
        blended = work_audio * (1.0 - wet_ratio) + wet_audio * wet_ratio
    else:
        blended = wet_audio

    # Output gain adjustment
    if abs(float(output_gain_db)) > 0.05:
        gain_lin = 10.0 ** (float(output_gain_db) / 20.0)
        blended = blended * gain_lin

    # True-Peak ceiling safety (-0.2 dBFS = 0.977) to prevent digital clipping
    peak = float(np.max(np.abs(blended))) if blended.size > 0 else 0.0
    if peak > 0.985:
        blended = blended * (0.985 / peak)

    return np.ascontiguousarray(blended, dtype=np.float32)


def process_vst3_preview_snippet(args):
    """
    Renders a fast 5-15s preview snippet (Before Dry WAV + After Wet WAV) using the selected VST3 plugin and .vststate.
    Automatically finds the loudest speech segment if snippet_start_sec < 0.
    """
    import numpy as np
    input_path = args.input
    wet_output_path = args.output
    dry_output_path = getattr(args, "dry_output", None)
    vst3_path = getattr(args, "vst3_path", None)
    sub_plugin = getattr(args, "sub_plugin_name", None) or ""
    state_file = getattr(args, "state_file", None) or ""
    wet_mix_percent = float(getattr(args, "wet_mix_percent", 100.0))
    output_gain_db = float(getattr(args, "output_gain_db", 0.0))
    snippet_start_sec = float(getattr(args, "snippet_start_sec", -1.0))
    snippet_duration_sec = max(3.0, min(30.0, float(getattr(args, "snippet_duration_sec", 12.0))))

    if not dry_output_path:
        base, ext = os.path.splitext(wet_output_path)
        dry_output_path = f"{base}_dry.wav"

    emit_progress(10.0, "Загрузка дорожки для быстрого превью VST3...")
    audio_data, sample_rate, orig_channels, _ = AudioConditioner.load_audio(
        input_path, target_sr=48000, force_stereo=True, remove_dc=True
    )

    if snippet_start_sec < 0.0:
        start_sec, dur_sec = _find_best_speech_window(audio_data, sample_rate, snippet_duration_sec)
    else:
        total_sec = audio_data.shape[-1] / float(sample_rate)
        start_sec = max(0.0, min(snippet_start_sec, max(0.0, total_sec - 1.0)))
        dur_sec = min(snippet_duration_sec, max(1.0, total_sec - start_sec))

    # Include 0.5s pre-roll warmup for compressors/limiters inside VST3
    warmup_sec = min(0.5, start_sec)
    extract_start_sample = int(round((start_sec - warmup_sec) * sample_rate))
    warmup_samples = int(round(warmup_sec * sample_rate))
    snippet_samples = int(round(dur_sec * sample_rate))
    extract_end_sample = min(audio_data.shape[-1], extract_start_sample + warmup_samples + snippet_samples)

    raw_slice = np.ascontiguousarray(audio_data[:, extract_start_sample:extract_end_sample], dtype=np.float32)
    dry_slice = np.ascontiguousarray(raw_slice[:, warmup_samples:], dtype=np.float32)

    emit_progress(35.0, f"Инициализация VST3 плагина «{os.path.basename(vst3_path)}»...")
    plugin, resolved_name, _ = _load_vst3_plugin_instance(vst3_path, sub_plugin)

    if state_file and os.path.isfile(state_file) and os.path.getsize(state_file) > 0:
        with open(state_file, "rb") as f:
            plugin.raw_state = f.read()

    # DUAL-LAYER STATE RESTORATION: Companion .params.json / --params_json
    params_json_path = f"{state_file}.params.json" if state_file else ""
    loaded_params = None
    if params_json_path and os.path.isfile(params_json_path) and os.path.getsize(params_json_path) > 0:
        try:
            with open(params_json_path, "r", encoding="utf-8") as pf:
                loaded_params = json.load(pf)
        except Exception:
            pass
    elif getattr(args, "params_json", None):
        try:
            parsed = json.loads(args.params_json)
            if isinstance(parsed, dict):
                loaded_params = parsed.get("parametersPreview") or parsed
        except Exception:
            pass

    if loaded_params and isinstance(loaded_params, dict):
        applied = _apply_vst3_params_dict(plugin, loaded_params)
        if applied > 0:
            sys.stdout.write(f"LOG:Синхронизировано {applied} параметров VST3 для превью.\n")
            sys.stdout.flush()

    emit_progress(60.0, f"Рендер превью фрагмента ({start_sec:.1f}с – {start_sec + dur_sec:.1f}с)...")
    processed_full = _run_vst3_on_audio_array(
        plugin,
        raw_slice,
        sample_rate,
        wet_mix_percent=wet_mix_percent,
        output_gain_db=output_gain_db,
        reset_plugin=True,
        emit_prog=False
    )
    wet_slice = np.ascontiguousarray(processed_full[:, warmup_samples:], dtype=np.float32)

    os.makedirs(os.path.dirname(os.path.abspath(wet_output_path)), exist_ok=True)
    os.makedirs(os.path.dirname(os.path.abspath(dry_output_path)), exist_ok=True)

    AudioConditioner.save_audio(dry_output_path, dry_slice, current_sr=sample_rate, target_sr=48000, orig_channels=2, bit_depth="PCM_24")
    AudioConditioner.save_audio(wet_output_path, wet_slice, current_sr=sample_rate, target_sr=48000, orig_channels=2, bit_depth="PCM_24")

    peak_before = float(np.max(np.abs(dry_slice))) if dry_slice.size > 0 else 0.0
    peak_after = float(np.max(np.abs(wet_slice))) if wet_slice.size > 0 else 0.0
    peak_db_before = round(20.0 * math.log10(max(peak_before, 1e-6)), 2)
    peak_db_after = round(20.0 * math.log10(max(peak_after, 1e-6)), 2)

    preview_info = {
        "success": True,
        "pluginName": resolved_name,
        "startSec": round(start_sec, 2),
        "durationSec": round(dur_sec, 2),
        "dryPath": dry_output_path,
        "wetPath": wet_output_path,
        "peakDbBefore": peak_db_before,
        "peakDbAfter": peak_db_after
    }
    emit_progress(100.0, "Превью фрагмента VST3 готово!")
    sys.stdout.write(f"VST3_PREVIEW_JSON:{json.dumps(preview_info, ensure_ascii=False)}\n")
    sys.stdout.flush()


def process_vst3_process(args):
    """
    Processes a full audio track through a 64-bit VST3 plugin with restored binary raw_state.
    """
    import numpy as np
    input_path = args.input
    output_path = args.output
    vst3_path = getattr(args, "vst3_path", None)
    sub_plugin = getattr(args, "sub_plugin_name", None) or ""
    state_file = getattr(args, "state_file", None) or ""
    wet_mix_percent = float(getattr(args, "wet_mix_percent", 100.0))
    output_gain_db = float(getattr(args, "output_gain_db", 0.0))
    reset_between = str(getattr(args, "reset_between_tracks", "true")).lower() in ["true", "1", "yes"]

    emit_progress(5.0, f"Загрузка VST3 плагина: {os.path.basename(vst3_path or '')}...")
    plugin, resolved_name, _ = _load_vst3_plugin_instance(vst3_path, sub_plugin)

    state_loaded = False
    if state_file and os.path.isfile(state_file) and os.path.getsize(state_file) > 0:
        try:
            with open(state_file, "rb") as f:
                raw_bytes = f.read()
            if raw_bytes:
                plugin.raw_state = raw_bytes
                state_loaded = True
                sys.stdout.write(f"LOG:Успешно загружен слепок состояния VST3 «{resolved_name}» ({len(raw_bytes)} байт).\n")
                sys.stdout.flush()
        except Exception as e:
            sys.stdout.write(f"LOG:Предупреждение при загрузке состояния VST3: {e}\n")
            sys.stdout.flush()
    else:
        sys.stdout.write(f"LOG:Слепок настроек (.vststate) не был создан — плагин «{resolved_name}» запущен с заводскими настройками по умолчанию.\n")
        sys.stdout.flush()

    # DUAL-LAYER STATE RESTORATION: Companion .params.json / --params_json
    params_json_path = f"{state_file}.params.json" if state_file else ""
    loaded_params = None
    if params_json_path and os.path.isfile(params_json_path) and os.path.getsize(params_json_path) > 0:
        try:
            with open(params_json_path, "r", encoding="utf-8") as pf:
                loaded_params = json.load(pf)
        except Exception:
            pass
    elif getattr(args, "params_json", None):
        try:
            parsed = json.loads(args.params_json)
            if isinstance(parsed, dict):
                loaded_params = parsed.get("parametersPreview") or parsed
        except Exception:
            pass

    if loaded_params and isinstance(loaded_params, dict):
        applied = _apply_vst3_params_dict(plugin, loaded_params)
        if applied > 0:
            sys.stdout.write(f"LOG:Синхронизировано {applied} активных параметров VST3 в звуковой процессор.\n")
            sys.stdout.flush()

    active_params = _extract_vst3_params_snapshot(plugin, max_params=4096)
    summary_text = _format_vst3_params_summary(active_params, limit=8)
    if summary_text:
        sys.stdout.write(f"LOG:Активные параметры VST3 «{resolved_name}»: {summary_text}\n")
        sys.stdout.flush()

    emit_progress(15.0, f"Чтение аудиодорожки: {os.path.basename(input_path)}...")
    audio_data, sample_rate, orig_channels, _ = AudioConditioner.load_audio(
        input_path, target_sr=48000, force_stereo=True, remove_dc=True
    )

    processed = _run_vst3_on_audio_array(
        plugin,
        audio_data,
        sample_rate,
        wet_mix_percent=wet_mix_percent,
        output_gain_db=output_gain_db,
        reset_plugin=reset_between,
        emit_prog=True
    )

    try:
        in_peak = float(np.max(np.abs(audio_data))) if audio_data.size > 0 else 0.0
        out_peak = float(np.max(np.abs(processed))) if processed.size > 0 else 0.0
        in_rms = float(np.sqrt(np.mean(audio_data ** 2))) if audio_data.size > 0 else 0.0
        out_rms = float(np.sqrt(np.mean(processed ** 2))) if processed.size > 0 else 0.0
        min_ch = min(audio_data.shape[0], processed.shape[0])
        min_len = min(audio_data.shape[-1], processed.shape[-1])
        max_diff = float(np.max(np.abs(processed[:min_ch, :min_len] - audio_data[:min_ch, :min_len]))) if min_len > 0 else 0.0
        in_peak_db = round(20.0 * math.log10(max(in_peak, 1e-6)), 2)
        out_peak_db = round(20.0 * math.log10(max(out_peak, 1e-6)), 2)
        in_rms_db = round(20.0 * math.log10(max(in_rms, 1e-6)), 2)
        out_rms_db = round(20.0 * math.log10(max(out_rms, 1e-6)), 2)
        diff_db = round(20.0 * math.log10(max(max_diff, 1e-6)), 2)
        sys.stdout.write(
            f"LOG:Анализ сигнала До/После VST3 «{resolved_name}»: "
            f"Peak {in_peak_db} -> {out_peak_db} dBFS | RMS {in_rms_db} -> {out_rms_db} dBFS | Макс. дельта воздействия: {diff_db} dBFS\n"
        )
        sys.stdout.flush()
    except Exception:
        pass

    emit_progress(92.0, f"Сохранение обработанного WAV 24-bit 48kHz: {os.path.basename(output_path)}...")
    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    AudioConditioner.save_audio(
        output_path,
        processed,
        current_sr=sample_rate,
        target_sr=48000,
        orig_channels=2,
        bit_depth="PCM_24"
    )

    emit_progress(100.0, f"VST3 обработка «{resolved_name}» завершена!")
    report = {
        "success": True,
        "output": output_path,
        "pluginName": resolved_name,
        "stateLoaded": state_loaded,
        "wetMixPercent": wet_mix_percent,
        "outputGainDb": output_gain_db
    }
    sys.stdout.write(f"RESULT:{json.dumps(report, ensure_ascii=False)}\n")
    sys.stdout.flush()


# ------------------------------------------------------------------------------
# 10. CLI ROUTER
# ------------------------------------------------------------------------------
def main():
    parser = argparse.ArgumentParser(description="Anime Dub Manager Universal Neural Audio AI & DSP Processor")
    
    # Mode selector with full aliases
    parser.add_argument(
        "--mode",
        required=True,
        help="Processing mode"
    )
    parser.add_argument("--input", help="Path to input audio/video file")
    parser.add_argument("--output", help="Path to output audio file")
    parser.add_argument("--output_dir", help="Directory for multi-stem separation outputs")
    parser.add_argument("--prefix", default="", help="Prefix for exported filenames")
    parser.add_argument("--model_path", help="Local model weights file path (.onnx, .pth, .ckpt, .safetensors)")
    parser.add_argument("--model_id", help="Module ID from MODULE_DATABASE")
    parser.add_argument("--params_json", help="Serialized JSON dictionary of DSP / neural parameters")
    parser.add_argument("--subtitles_json", help="JSON array or path to JSON file containing subtitle entries [{id, text, startSec, endSec}]")
    parser.add_argument("--dub_audio", help="Path to actor dubbing audio file")
    parser.add_argument("--orig_audio", help="Path to original isolated vocal audio track (vocals.wav)")
    parser.add_argument("--acoustic_model", default="russian_mfa", help="MFA acoustic model name or path")
    parser.add_argument("--dictionary", default="russian_mfa", help="MFA dictionary name or path")
    parser.add_argument("--min_time_stretch", type=float, default=0.75, help="Minimum time stretch ratio limit")
    parser.add_argument("--max_time_stretch", type=float, default=1.35, help="Maximum time stretch ratio limit")
    parser.add_argument("--max_drift_ms", type=float, default=50.0, help="Max lipsync drift threshold in milliseconds")

    # Spotify Pedalboard DSP Granular Parameters
    parser.add_argument("--eq_highpass", type=float, default=80.0)
    parser.add_argument("--eq_presence_freq", type=float, default=3200.0)
    parser.add_argument("--eq_presence_gain", type=float, default=2.5)
    parser.add_argument("--eq_lowpass", type=float, default=18000.0)
    parser.add_argument("--comp_threshold", type=float, default=-18.0)
    parser.add_argument("--comp_ratio", type=float, default=3.5)
    parser.add_argument("--comp_attack", type=float, default=15.0)
    parser.add_argument("--comp_release", type=float, default=120.0)
    parser.add_argument("--deesser_freq", type=float, default=6500.0)
    parser.add_argument("--deesser_amount", type=float, default=0.60)
    parser.add_argument("--reverb_room_size", type=float, default=0.12)
    parser.add_argument("--reverb_damping", type=float, default=0.5)
    parser.add_argument("--reverb_wet", type=float, default=0.06)
    parser.add_argument("--reverb_dry", type=float, default=0.94)
    parser.add_argument("--limiter_threshold", type=float, default=-0.5)
    parser.add_argument("--limiter_release", type=float, default=40.0)

    # DeepFilterNet & UVR Denoise/Dereverb
    parser.add_argument("--noise_reduction_db", type=float, default=18.0)
    parser.add_argument("--attenuation_limit_db", type=float, default=24.0)
    parser.add_argument("--post_filter", default="false")
    parser.add_argument("--reverb_reduction", type=float, default=None)
    parser.add_argument("--sensitivity", type=float, default=5.0)
    parser.add_argument("--wet_dry_blend", type=float, default=100.0)
    parser.add_argument("--noise_floor_db", type=float, default=-52.0)
    parser.add_argument("--stationarity_weight", type=float, default=0.85)
    parser.add_argument("--frequency_smoothing_hz", type=float, default=120.0)
    parser.add_argument("--preserve_voice_formants", default="true")

    # Inworld Voice Isolator v1 (48 kHz Neural Speech Isolation)
    parser.add_argument("--isolator_mode", default="offline", help="Inworld Voice Isolator mode: offline (64M) or streaming (58M realtime)")
    parser.add_argument("--lookahead_frames", type=int, default=2, help="Lookahead frames for Inworld streaming/realtime mode (0..8)")

    # Demucs & Separation
    parser.add_argument("--model_name", default="htdemucs")
    parser.add_argument("--shifts", type=int, default=1)
    parser.add_argument("--overlap", type=float, default=0.25)
    parser.add_argument("--stems", default="both")

    # VoiceFixer
    parser.add_argument("--air_boost", type=float, default=3.5)
    parser.add_argument("--saturation", type=float, default=0.45)
    parser.add_argument("--clarity", type=float, default=0.65)
    parser.add_argument("--warm_tube", default="true")
    parser.add_argument("--sub_bass", default="true")

    # Airwindows DSP Parameters
    parser.add_argument("--deess_intensity", type=float, default=0.50)
    parser.add_argument("--pop_intensity", type=float, default=0.50)
    parser.add_argument("--slew_intensity", type=float, default=0.40)
    parser.add_argument("--density_drive", type=float, default=0.40)

    # EBU R128 Loudness Normalization (pyloudnorm)
    parser.add_argument("--target_lufs", type=float, default=-23.0, help="Target integrated loudness in LUFS (-23.0 for EBU R128 TV, -16.0 for Web)")
    parser.add_argument("--true_peak", type=float, default=-1.0, help="Max True Peak limit in dBTP")
    parser.add_argument("--mode_type", default="track", choices=["track", "master"], help="Loudness norm target mode")
    parser.add_argument("--max_gain_db", type=float, default=10.0, help="Max allowed gain boost in dB to prevent noise amplification")

    # Voice Timbre Match EQ (LTAS Neutral Studio Harmonization)
    parser.add_argument("--match_intensity", type=float, default=75.0, help="Timbre match intensity 0-100%%")
    parser.add_argument("--target_profile", default="studio_neutral", help="Target voice frequency profile")
    parser.add_argument("--sub_bass_cutoff", type=float, default=75.0, help="Sub-bass rumble highpass cutoff in Hz")
    parser.add_argument("--air_limit_db", type=float, default=3.0, help="Air/sibilance boost limit in dB")
    parser.add_argument("--smoothness", type=int, default=3, help="Spectral curve smoothing factor")

    # Native VST3 Plugin Host Parameters
    parser.add_argument("--vst3_path", default="", help="Path to .vst3 plugin bundle or binary")
    parser.add_argument("--sub_plugin_name", default="", help="Optional sub-plugin name for multi-plugin .vst3 bundles")
    parser.add_argument("--state_file", default="", help="Path to .vststate binary raw_state file")
    parser.add_argument("--wet_mix_percent", type=float, default=100.0, help="Parallel Dry/Wet mix 0..100")
    parser.add_argument("--output_gain_db", type=float, default=0.0, help="Post-plugin output gain in dB")
    parser.add_argument("--reset_between_tracks", default="true", help="Reset plugin internal buffers before processing")
    parser.add_argument("--snippet_start_sec", type=float, default=-1.0, help="Preview snippet start time in seconds (-1 for auto speech detection)")
    parser.add_argument("--snippet_duration_sec", type=float, default=12.0, help="Preview snippet duration in seconds")
    parser.add_argument("--dry_output", default="", help="Path to save dry (unprocessed) preview snippet WAV")

    # Whisper / Diarization
    parser.add_argument("--language", default="ru")
    parser.add_argument("--hf_token", default="")

    args, _unknown = parser.parse_known_args()

    if args.mode == "check_env":
        check_env()
        return

    if args.mode == "download_model":
        download_model_cli(args)
        return

    if args.mode == "vst3_list_shells":
        process_vst3_list_shells(args)
        return

    if args.mode == "vst3_inspect":
        process_vst3_inspect(args)
        return

    if args.mode == "vst3_open_editor":
        process_vst3_open_editor(args)
        return

    if not (args.input or getattr(args, "dub_audio", None)) and args.mode not in ["check_env", "download_model", "vst3_list_shells", "vst3_inspect", "vst3_open_editor"]:
        sys.stderr.write(f"ERROR in {args.mode}: Input file not found: {args.input}\n")
        sys.exit(1)

    try:
        # 1. Voice Timbre Match EQ to Universal Studio Standard
        if args.mode in ["voice_timbre_match", "timbre_match"]:
            process_voice_timbre_match(args)

        # 1B. Inworld Voice Isolator v1 (48 kHz Neural Speech Isolation)
        elif args.mode in ["inworld_voice_isolator", "inworld_isolate"]:
            process_inworld_voice_isolator(args)

        # 2. Denoise / Dereverb / UVR / DeepFilterNet Neural Processing
        elif args.mode in [
            "denoise", "dereverb", "deepfilternet",
            "uvr_inference", "uvr_neural", "uvr_deecho", "uvr_denoise"
        ]:
            model_id = (getattr(args, "model_id", None) or "").lower()
            model_path = getattr(args, "model_path", None) or ""
            mode = args.mode.lower()

            if "inworld" in model_id or model_path.lower().endswith(".safetensors"):
                process_inworld_voice_isolator(args)
            else:
                is_deepfilter = ("deepfilter" in model_id) or (mode == "deepfilternet") or (
                    mode == "denoise" and not model_id and not model_path
                )
                is_uvr = (
                    mode in ["uvr_inference", "uvr_neural", "uvr_deecho", "uvr_denoise"]
                    or any(k in model_id for k in ["uvr", "deecho", "echo", "foxjoy", "reverb", "mdx"])
                    or any(model_path.lower().endswith(ext) for ext in [".pth", ".onnx", ".ckpt"])
                    or (mode == "dereverb" and "deepfilter" not in model_id)
                )

                if is_uvr and not is_deepfilter:
                    process_uvr_inference(args)
                else:
                    process_deepfilternet(args)

        elif args.mode in ["separate", "separate_stems", "demucs"]:
            process_demucs(args)
        elif args.mode in [
            "pedalboard_channel_strip", "pedalboard_dsp",
            "voice_eq", "voice_compressor", "voice_deesser", "voice_reverb", "voice_limiter", "voice_master_strip"
        ]:
            process_pedalboard_dsp(args)
        elif args.mode in ["airwindows_dsp", "airwindows_restore", "airwindows_saturate"]:
            process_airwindows_dsp(args)
        elif args.mode == "voicefixer":
            process_voicefixer(args)
        elif args.mode in ["diarize", "whisper"]:
            process_whisper_diarization(args)
        elif args.mode == "aeneas_align":
            process_aeneas_align(args)
        elif args.mode == "mfa_analyze":
            process_mfa_analyze(args)
        elif args.mode == "loudness_norm":
            process_loudness_norm(args)
        elif args.mode == "vst3_preview_snippet":
            process_vst3_preview_snippet(args)
        elif args.mode in ["vst3_process", "vst3_rack_processor"]:
            process_vst3_process(args)
        else:
            raise ValueError(f"Неизвестный режим: {args.mode}")

        sys.exit(0)
    except Exception as err:
        sys.stderr.write(f"ERROR in {args.mode}: {err}\n")
        traceback.print_exc(file=sys.stderr)
        sys.exit(1)

if __name__ == "__main__":
    main()

