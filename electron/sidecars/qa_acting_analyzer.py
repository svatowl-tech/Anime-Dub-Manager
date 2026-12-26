#!/usr/bin/env python3
"""
Local Acting, Diction, Stress & Persona QA Analyzer Sidecar for Anime Dub Manager.
100% offline/local inference inside AI_env (Zero cloud APIs).

Modes:
  --mode check_models --profile fast_diction|full_acting
  --mode download_models --profile fast_diction|full_acting
  --mode analyze --manifest <path_to_manifest.json>
"""

import os
import sys
import re
import gc
import json
import math
import time
import struct
import shutil
import hashlib
import tarfile
import tempfile
import inspect
import threading
import contextlib
import argparse
import traceback
import urllib.request
import urllib.error
from pathlib import Path

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace', line_buffering=True)
        sys.stderr.reconfigure(encoding='utf-8', errors='replace', line_buffering=True)
    except Exception:
        pass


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


MODEL_SPECS = [
    {
        "id": "whisper_small",
        "repo": "openai/whisper-small",
        "title": "Whisper Small (сбивки и тайминги слов)",
        "profile": "fast_diction",
        "sizeMb": 960,
        "kind": "hf_snapshot",
    },
    {
        "id": "wav2vec2_ru_gop",
        "repo": "jonatasgrosman/wav2vec2-large-xlsr-53-russian",
        "title": "Wav2Vec2 XLSR-53 Russian (чёткость дикции и фонемы)",
        "profile": "fast_diction",
        "sizeMb": 1200,
        "kind": "hf_snapshot",
    },
    {
        "id": "ruaccent",
        "repo": "ruaccent/accentuator",
        "title": "RUAccent ONNX (ударения в русском языке)",
        "profile": "fast_diction",
        "sizeMb": 210,
        "kind": "ruaccent",
    },
    {
        "id": "ast_audioset",
        "repo": "MIT/ast-finetuned-audioset-10-10-0.4593",
        "title": "AST AudioSet (кашель, вздохи, клики, оговорки)",
        "profile": "full_acting",
        "sizeMb": 345,
        "kind": "hf_snapshot",
    },
    {
        "id": "emotion_msp_dim",
        "repo": "audeering/wav2vec2-large-robust-12-ft-emotion-msp-dim",
        "title": "MSP-Dim Emotion (энергетика, доминантность, валентность JP↔RU)",
        "profile": "full_acting",
        "sizeMb": 660,
        "kind": "hf_snapshot",
    },
    {
        "id": "emotion_ru",
        "repo": "Aniemore/wav2vec2-xlsr-53-russian-emotion-recognition",
        "title": "Aniemore Russian Emotion (эмоции в русской речи)",
        "profile": "full_acting",
        "sizeMb": 1200,
        "kind": "hf_snapshot",
    },
    {
        "id": "age_gender",
        "repo": "audeering/wav2vec2-large-robust-24-ft-age-gender",
        "title": "Wav2Vec2 Age & Gender (возраст и тембр персонажа)",
        "profile": "full_acting",
        "sizeMb": 1250,
        "kind": "hf_snapshot",
    },
    {
        "id": "ecapa_speaker",
        "repo": "speechbrain/spkrec-ecapa-voxceleb",
        "title": "SpeechBrain ECAPA-TDNN (сходство голоса с базой ролей)",
        "profile": "full_acting",
        "sizeMb": 95,
        "kind": "speechbrain",
    },
]

RU_VOWELS = set("аеёиоуыэюяАЕЁИОУЫЭЮЯ")
DISFLUENCY_FILLERS = {
    "ээ", "эээ", "мм", "ммм", "аа", "ааа", "нуу", "типа", "короче", "блин", "ой", "эм", "гм", "хм"
}


def emit_progress(percent: float, message: str):
    pct = max(0.0, min(100.0, float(percent)))
    print(f"PROGRESS:{pct:.1f}:{message}", flush=True)


def emit_log(message: str):
    clean = str(message or "").replace("\r", " ").replace("\n", " ").strip()
    if clean:
        print(f"LOG:{clean}", flush=True)


def emit_result(payload: dict, result_out_path: str = ""):
    encoded = json.dumps(payload, ensure_ascii=False)
    if result_out_path:
        try:
            out_dir = os.path.dirname(os.path.abspath(result_out_path))
            os.makedirs(out_dir, exist_ok=True)
            tmp_path = f"{result_out_path}.tmp"
            with open(tmp_path, "w", encoding="utf-8") as f:
                f.write(encoded)
            os.replace(tmp_path, result_out_path)
        except Exception as write_err:
            emit_log(f"Ошибка записи --result-out ({result_out_path}): {write_err}")
    print("RESULT:" + encoded, flush=True)


DEFAULT_MIRROR_REPOSITORY = "svatowl-tech/Anime-Dub-Manager"
DEFAULT_MIRROR_RELEASE_TAG = "ai-models-mirror"
DEFAULT_MIRROR_MANIFEST_URL = f"https://github.com/{DEFAULT_MIRROR_REPOSITORY}/releases/download/{DEFAULT_MIRROR_RELEASE_TAG}/ai_models_manifest.json"
DEFAULT_MIRROR_ASSET_BASE = f"https://github.com/{DEFAULT_MIRROR_REPOSITORY}/releases/download/{DEFAULT_MIRROR_RELEASE_TAG}"

_MIRROR_SESSION_STATE = {
    "manifest_attempted": False,
    "manifest": None,
    "unreachable": False,
}


def get_mirror_manifest_url() -> str:
    return os.environ.get("ADM_AI_MODELS_MANIFEST_URL") or DEFAULT_MIRROR_MANIFEST_URL


def get_mirror_asset_base_url() -> str:
    return os.environ.get("ADM_AI_MODELS_ASSET_BASE_URL") or DEFAULT_MIRROR_ASSET_BASE


def load_models_registry() -> dict:
    candidates = []
    env_reg = os.environ.get("ADM_AI_MODELS_REGISTRY_PATH")
    if env_reg:
        candidates.append(Path(env_reg))
    here = Path(__file__).resolve().parent
    candidates.extend([
        here.parent / "config" / "models-registry.json",
        Path.cwd() / "electron" / "config" / "models-registry.json",
    ])
    for cand in candidates:
        try:
            if cand and cand.is_file():
                with open(cand, "r", encoding="utf-8") as f:
                    data = json.load(f)
                if isinstance(data, dict) and isinstance(data.get("models"), list):
                    return data
        except Exception:
            pass
    return {"models": []}


def find_registry_spec(model_id: str, repo_id: str) -> dict:
    reg = load_models_registry()
    for m in reg.get("models", []):
        if m.get("id") == model_id or (m.get("target") or {}).get("repo") == repo_id:
            return m
    return {}


def _is_error_payload_file(file_path: Path) -> bool:
    try:
        if not file_path.is_file():
            return True
        size = file_path.stat().st_size
        if size == 0:
            return True
        with open(file_path, "rb") as f:
            raw = f.read(512)
        snippet = raw.decode("utf-8", errors="ignore").lstrip().lower()
        error_prefixes = (
            "<!doctype",
            "<html",
            "<head",
            "<body",
            "<?xml",
            "version https://git-lfs.github.com/spec/v1",
            "entry not found",
            "404: not found",
            "repository not found",
            "invalid username or password",
        )
        if any(snippet.startswith(p) for p in error_prefixes):
            return True
        if not file_path.name.lower().endswith(".json") and snippet.startswith("{"):
            try:
                obj = json.loads(snippet)
                if isinstance(obj, dict) and ("error" in obj or "message" in obj):
                    return True
            except Exception:
                if '"error"' in snippet or '"message"' in snippet:
                    return True
        return False
    except Exception:
        return True


def _compute_file_sha256(file_path: Path) -> str:
    h = hashlib.sha256()
    with open(file_path, "rb") as f:
        while True:
            chunk = f.read(4 * 1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _validate_binary_file(
    file_path: Path,
    fmt: str = "binary",
    min_bytes: int = 1,
    expected_sha256: str = None,
    expected_size: int = None,
) -> tuple:
    if not file_path.is_file():
        return False, f"File does not exist: {file_path}"
    size = file_path.stat().st_size
    if size < max(1, int(min_bytes or 1)):
        return False, f"File size {size} is below minimum {min_bytes}"
    if expected_size and int(expected_size) > 0 and size != int(expected_size):
        return False, f"File size mismatch: expected {expected_size}, got {size}"
    if _is_error_payload_file(file_path):
        return False, f"Error/HTML/Git-LFS payload detected in {file_path.name}"

    with open(file_path, "rb") as f:
        header = f.read(64)

    if fmt == "tar_gz":
        if len(header) < 2 or header[0:2] != b"\x1f\x8b":
            return False, "Not a valid gzip archive"
    elif fmt == "onnx":
        if len(header) < 8:
            return False, "ONNX file too small"
        tag = header[0]
        if (tag & 0x07) > 5 or (tag >> 3) == 0:
            return False, f"Invalid ONNX protobuf header byte: 0x{tag:02x}"
    elif fmt == "safetensors":
        if size < 16:
            return False, "Safetensors too small"
        header_len = struct.unpack("<Q", header[:8])[0]
        if header_len < 2 or header_len > 100_000_000 or 8 + header_len > size:
            return False, f"Invalid safetensors header length {header_len}"
        with open(file_path, "rb") as f:
            f.seek(8)
            hdr_obj = json.loads(f.read(header_len).decode("utf-8"))
        max_end = 0
        tensor_count = 0
        for k, v in hdr_obj.items():
            if k == "__metadata__":
                continue
            if isinstance(v, dict) and isinstance(v.get("data_offsets"), list) and len(v["data_offsets"]) == 2:
                tensor_count += 1
                max_end = max(max_end, int(v["data_offsets"][1]))
        if tensor_count == 0 or max_end > (size - 8 - header_len):
            return False, f"Truncated safetensors weights (expected {max_end}, have {size - 8 - header_len})"
    elif fmt in ("pth", "pt", "ckpt", "torch_zip_or_pickle"):
        is_zip = len(header) >= 4 and header[0:2] == b"PK" and header[2] in (3, 5)
        is_pickle = len(header) >= 2 and header[0] == 0x80 and 2 <= header[1] <= 6
        if not is_zip and not is_pickle:
            return False, "Invalid PyTorch checkpoint magic bytes"

    if expected_sha256:
        actual = _compute_file_sha256(file_path)
        if actual.lower() != str(expected_sha256).strip().lower():
            return False, f"SHA-256 mismatch: expected {expected_sha256}, got {actual}"

    return True, "ok"


def _validate_extracted_model_dir(dir_path: Path, val_spec: dict) -> tuple:
    if not dir_path.is_dir():
        return False, "Extracted directory missing"
    files = [p for p in dir_path.rglob("*") if p.is_file()]
    if not files:
        return False, "Extracted directory is empty"

    for req_rel in (val_spec.get("requiredFiles") or []):
        matched = [
            f for f in files
            if f.relative_to(dir_path).as_posix() == req_rel
            or f.relative_to(dir_path).as_posix().endswith("/" + req_rel)
        ]
        if not matched or _is_error_payload_file(matched[0]):
            return False, f"Missing or invalid required file: {req_rel}"
        if req_rel.endswith(".json"):
            try:
                with open(matched[0], "r", encoding="utf-8") as jf:
                    json.load(jf)
            except Exception as j_err:
                return False, f"Corrupt JSON {req_rel}: {j_err}"

    weight_exts = tuple(e.lower() for e in (val_spec.get("requiredWeightExts") or []))
    if weight_exts:
        weight_files = [
            f for f in files
            if f.name.lower().endswith(weight_exts) and f.stat().st_size > 10000
        ]
        if not weight_files:
            return False, f"No weight files found matching {weight_exts}"
        for wf in weight_files:
            low = wf.name.lower()
            fmt = "binary"
            if low.endswith(".onnx"):
                fmt = "onnx"
            elif low.endswith(".safetensors"):
                fmt = "safetensors"
            elif low.endswith((".ckpt", ".pt", ".pth")):
                fmt = "torch_zip_or_pickle"
            ok, reason = _validate_binary_file(wf, fmt=fmt, min_bytes=10000)
            if not ok:
                return False, f"Corrupt weight {wf.name}: {reason}"

    return True, "ok"


def _safe_extract_tar_gz(archive_path: Path, dest_dir: Path):
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest_resolved = dest_dir.resolve()
    with tarfile.open(archive_path, "r:gz") as tf:
        for member in tf.getmembers():
            if not member.name or member.issym() or member.islnk():
                continue
            clean_parts = [p for p in Path(member.name).parts if p not in ("", ".")]
            if not clean_parts or any(p == ".." for p in clean_parts) or member.name.startswith("/"):
                raise ValueError(f"Unsafe path in tar archive: {member.name}")
            target_path = (dest_resolved.joinpath(*clean_parts)).resolve()
            if dest_resolved not in target_path.parents and target_path != dest_resolved:
                raise ValueError(f"Tar path escapes destination directory: {member.name}")
            if member.isdir():
                target_path.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                target_path.parent.mkdir(parents=True, exist_ok=True)
                src_f = tf.extractfile(member)
                if src_f is None:
                    continue
                with src_f, open(target_path, "wb") as out_f:
                    shutil.copyfileobj(src_f, out_f, length=256 * 1024)


def _fetch_mirror_manifest() -> dict:
    if os.environ.get("ADM_AI_MODELS_DISABLE_MIRROR") == "1":
        return {}
    if _MIRROR_SESSION_STATE["unreachable"]:
        return {}
    if _MIRROR_SESSION_STATE["manifest_attempted"]:
        return _MIRROR_SESSION_STATE["manifest"] or {}

    _MIRROR_SESSION_STATE["manifest_attempted"] = True
    url = get_mirror_manifest_url()
    timeout_sec = float(os.environ.get("ADM_MIRROR_TIMEOUT_SEC", "4"))

    try:
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": "AnimeDubManager-QASidecar/1.0",
                "Accept": "application/json",
            },
        )
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            if resp.status != 200:
                return {}
            parsed = json.loads(resp.read().decode("utf-8"))
            if isinstance(parsed, dict) and isinstance(parsed.get("models"), dict):
                _MIRROR_SESSION_STATE["manifest"] = parsed
                return parsed
    except urllib.error.HTTPError:
        # 404 or server error for manifest — caller may still try direct URL probe unless unreachable
        return {}
    except Exception:
        # DNS / connection / timeout failure -> mark GitHub Mirror unreachable for this run
        _MIRROR_SESSION_STATE["unreachable"] = True
        return {}
    return {}


def get_hf_cache_dir() -> Path:
    hf_home = os.environ.get("HF_HOME")
    if hf_home:
        return Path(hf_home) / "hub"
    return Path.home() / ".cache" / "huggingface" / "hub"


def get_ruaccent_cache_dir() -> Path:
    hf_home = os.environ.get("HF_HOME")
    if hf_home:
        return Path(hf_home).parent / "ruaccent"
    return Path.home() / ".cache" / "ruaccent"


def _resolve_local_snapshot_dir(repo_id: str):
    if not repo_id:
        return None
    cache_hub = get_hf_cache_dir()
    slug = "models--" + repo_id.replace("/", "--")
    repo_dir = cache_hub / slug
    if not repo_dir.exists():
        return None

    snapshots_dir = repo_dir / "snapshots"
    if not snapshots_dir.exists():
        return None

    candidates = []
    ref_main = repo_dir / "refs" / "main"
    if ref_main.is_file():
        try:
            rev = ref_main.read_text(encoding="utf-8").strip()
            if rev and (snapshots_dir / rev).is_dir():
                candidates.append(snapshots_dir / rev)
        except Exception:
            pass
    for snap in snapshots_dir.iterdir():
        if snap.is_dir() and snap not in candidates:
            candidates.append(snap)

    for snap in candidates:
        weight_files = []
        for pat in ("*.safetensors", "*.bin", "*.onnx", "*.ckpt", "model.bin"):
            weight_files.extend(snap.rglob(pat))
        valid_weights = [wf for wf in weight_files if not _is_error_payload_file(wf)]
        has_cfg = any(
            not _is_error_payload_file(cf)
            for cf in (list(snap.glob("config.json")) + list(snap.glob("hyperparams.yaml")))
        )
        if valid_weights and (has_cfg or any(snap.rglob("*.onnx"))):
            return str(snap)
    return None


def _hf_repo_cached(repo_id: str) -> bool:
    return _resolve_local_snapshot_dir(repo_id) is not None


def _speechbrain_cached(repo_id: str) -> bool:
    if _hf_repo_cached(repo_id):
        return True
    sb_dir = get_hf_cache_dir().parent / "speechbrain_ecapa"
    if not sb_dir.exists():
        return False
    ckpts = [p for p in sb_dir.glob("*.ckpt") if not _is_error_payload_file(p)]
    return len(ckpts) > 0


def _ruaccent_cached() -> bool:
    try:
        hub = get_hf_cache_dir()
        if hub.exists():
            for d in hub.glob("models--*ruaccent*"):
                snaps = d / "snapshots"
                if snaps.exists():
                    for pat in ("*.onnx", "*.bin", "*.json"):
                        for item in snaps.rglob(pat):
                            if not _is_error_payload_file(item):
                                return True
    except Exception:
        pass

    try:
        import ruaccent
        pkg_dir = Path(ruaccent.__file__).resolve().parent
        for cand in [
            pkg_dir / "nn",
            pkg_dir / "dictionary",
            get_ruaccent_cache_dir(),
            Path.home() / ".cache" / "ruaccent",
        ]:
            if cand.exists():
                for pat in ("*.onnx", "*.json"):
                    for item in cand.rglob(pat):
                        if not _is_error_payload_file(item):
                            return True
    except Exception:
        pass
    return False


def is_model_downloaded(spec: dict) -> bool:
    kind = spec.get("kind")
    repo = spec.get("repo", "")
    if kind == "ruaccent":
        return _ruaccent_cached()
    if kind == "speechbrain":
        return _speechbrain_cached(repo)
    return _hf_repo_cached(repo)


def filter_specs_for_profile(profile: str) -> list:
    if profile == "fast_diction":
        return [m for m in MODEL_SPECS if m["profile"] == "fast_diction"]
    return list(MODEL_SPECS)


def cmd_check_models(profile: str):
    specs = filter_specs_for_profile(profile)
    models_out = []
    for spec in MODEL_SPECS:
        downloaded = is_model_downloaded(spec)
        required_for_profile = spec in specs
        models_out.append({
            "id": spec["id"],
            "repo": spec["repo"],
            "title": spec["title"],
            "profile": spec["profile"],
            "sizeMb": spec["sizeMb"],
            "downloaded": downloaded,
            "required": required_for_profile,
        })
    missing_required = [m for m in models_out if m["required"] and not m["downloaded"]]
    total_missing_mb = sum(m["sizeMb"] for m in missing_required)
    emit_result({
        "profile": profile,
        "ready": len(missing_required) == 0,
        "missingCount": len(missing_required),
        "totalMissingMb": total_missing_mb,
        "models": models_out,
    })


def _dir_total_bytes(root: Path, recursive: bool = True) -> int:
    total = 0
    if not root or not root.exists():
        return 0
    try:
        iterator = root.rglob("*") if recursive else root.iterdir()
        for entry in iterator:
            try:
                if entry.is_file() and not entry.is_symlink():
                    total += entry.stat().st_size
            except Exception:
                pass
    except Exception:
        pass
    return total


def _measure_model_download_bytes(spec: dict) -> tuple:
    """
    Returns (downloaded_bytes, active_file_name) for a model currently being downloaded.
    Polls HuggingFace blobs (including .incomplete temp files), SpeechBrain local_dir, and RUAccent dirs.
    """
    kind = spec.get("kind")
    repo = spec.get("repo", "")
    dirs_to_scan = []

    if kind == "speechbrain":
        sb_dir = get_hf_cache_dir().parent / "speechbrain_ecapa"
        dirs_to_scan.append(sb_dir)
    elif kind == "ruaccent":
        dirs_to_scan.append(get_ruaccent_cache_dir())
        dirs_to_scan.append(Path.home() / ".cache" / "ruaccent")
        try:
            import ruaccent
            pkg_dir = Path(ruaccent.__file__).resolve().parent
            dirs_to_scan.append(pkg_dir / "nn")
            dirs_to_scan.append(pkg_dir / "dictionary")
        except Exception:
            pass
        hub = get_hf_cache_dir()
        if hub.exists():
            for d in hub.glob("models--*ruaccent*"):
                dirs_to_scan.append(d / "blobs")
    else:
        slug = "models--" + repo.replace("/", "--")
        repo_dir = get_hf_cache_dir() / slug
        blobs_dir = repo_dir / "blobs"
        if blobs_dir.exists():
            dirs_to_scan.append(blobs_dir)
        else:
            dirs_to_scan.append(repo_dir)

    total_bytes = 0
    newest_incomplete = ""
    newest_mtime = 0.0
    for d in dirs_to_scan:
        if not d or not d.exists():
            continue
        try:
            for entry in d.rglob("*"):
                try:
                    if entry.is_file() and not entry.is_symlink():
                        st = entry.stat()
                        total_bytes += st.st_size
                        if entry.name.endswith(".incomplete") or st.st_mtime > newest_mtime:
                            if entry.name.endswith(".incomplete") or newest_mtime == 0.0:
                                newest_mtime = st.st_mtime
                                newest_incomplete = entry.name
                except Exception:
                    pass
        except Exception:
            pass
    return total_bytes, newest_incomplete


def _stream_http_download(url: str, dest_path: Path, expected_total: int = 0, offset_bytes: int = 0, progress_cb=None, timeout_sec: float = 60.0):
    req = urllib.request.Request(url, headers={"User-Agent": "AnimeDubManager-QASidecar/1.0", "Accept": "*/*"})
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
        if resp.status != 200:
            raise RuntimeError(f"HTTP {resp.status} for {url}")
        hdr_len = int(resp.headers.get("Content-Length") or 0)
        total_len = expected_total or hdr_len
        dl = 0
        last_emit = 0.0
        t0 = time.time()
        with open(dest_path, "wb") as out_f:
            while True:
                buf = resp.read(256 * 1024)
                if not buf:
                    break
                out_f.write(buf)
                dl += len(buf)
                now = time.time()
                if progress_cb and (now - last_emit >= 0.4):
                    last_emit = now
                    elapsed = max(0.1, now - t0)
                    speed_mb_s = (dl / (1024.0 * 1024.0)) / elapsed
                    progress_cb(offset_bytes + dl, total_len, speed_mb_s)
        return dl


def _download_from_github_mirror_qa(spec: dict, idx: int, total: int, start_pct: float, span_pct: float) -> bool:
    if os.environ.get("ADM_AI_MODELS_DISABLE_MIRROR") == "1" or _MIRROR_SESSION_STATE["unreachable"]:
        return False

    repo = spec["repo"]
    model_id = spec["id"]
    kind = spec["kind"]
    reg_spec = find_registry_spec(model_id, repo)
    manifest = _fetch_mirror_manifest()
    if _MIRROR_SESSION_STATE["unreachable"]:
        return False

    manifest_models = manifest.get("models") or {}
    manifest_entry = manifest_models.get(model_id)
    if not manifest_entry:
        for entry in manifest_models.values():
            if isinstance(entry, dict) and (entry.get("target") or {}).get("repo") == repo:
                manifest_entry = entry
                break

    asset_name = (manifest_entry or {}).get("assetName") or reg_spec.get("assetName")
    if not asset_name:
        return False

    val_spec = reg_spec.get("validation") or {"requiredFiles": ["config.json"], "minBytes": 10240}
    tmp_dir = Path(tempfile.mkdtemp(prefix=f"adm_qa_mirror_{model_id}_"))
    archive_path = tmp_dir / asset_name
    stage_dir = tmp_dir / "extracted"

    def report_bytes(cur_bytes: int, total_bytes: int, speed_mb_s: float):
        denom = float(total_bytes or (spec.get("sizeMb", 100) * 1024 * 1024))
        frac = min(0.95, cur_bytes / max(1.0, denom))
        pct = min(98.9, start_pct + span_pct * frac)
        cur_mb = cur_bytes / (1024.0 * 1024.0)
        tot_mb = denom / (1024.0 * 1024.0)
        spd_str = f" · {speed_mb_s:.1f} МБ/с" if speed_mb_s >= 0.05 else ""
        emit_progress(pct, f"[{idx + 1}/{total}] [GitHub Mirror] {model_id}: {int(round(cur_mb))} / {int(round(tot_mb))} МБ{spd_str}")

    try:
        dl_timeout = float(os.environ.get("ADM_MIRROR_DOWNLOAD_TIMEOUT_SEC", "60"))
        probe_timeout = float(os.environ.get("ADM_MIRROR_TIMEOUT_SEC", "4"))

        if manifest_entry and manifest_entry.get("multipart") and manifest_entry.get("parts"):
            parts = manifest_entry["parts"]
            total_bytes = int(manifest_entry.get("size") or sum(int(p.get("size") or 0) for p in parts))
            emit_log(f"[{idx + 1}/{total}] [GitHub Mirror] Загрузка архива ({len(parts)} частей): {asset_name}")
            part_paths = []
            offset = 0
            for p_idx, part in enumerate(parts):
                p_path = tmp_dir / f"part_{p_idx + 1}"
                emit_log(f"[{idx + 1}/{total}] [GitHub Mirror] Часть {p_idx + 1}/{len(parts)}: {part.get('name')}")
                dl_len = _stream_http_download(
                    part["url"],
                    p_path,
                    expected_total=total_bytes,
                    offset_bytes=offset,
                    progress_cb=report_bytes,
                    timeout_sec=dl_timeout,
                )
                ok_part, reason_part = _validate_binary_file(
                    p_path,
                    fmt="binary",
                    min_bytes=1,
                    expected_sha256=part.get("sha256"),
                    expected_size=part.get("size"),
                )
                if not ok_part:
                    raise RuntimeError(f"Ошибка проверки части {part.get('name')}: {reason_part}")
                part_paths.append(p_path)
                offset += dl_len

            with open(archive_path, "wb") as merged_f:
                for p_path in part_paths:
                    with open(p_path, "rb") as pf:
                        shutil.copyfileobj(pf, merged_f, length=1024 * 1024)
                    p_path.unlink(missing_ok=True)
        else:
            candidate_urls = []
            if manifest_entry and manifest_entry.get("url"):
                candidate_urls.append(manifest_entry["url"])
            direct_url = f"{get_mirror_asset_base_url().rstrip('/')}/{asset_name}"
            if direct_url not in candidate_urls:
                candidate_urls.append(direct_url)

            last_dl_err = None
            for url in candidate_urls:
                try:
                    emit_log(f"[{idx + 1}/{total}] [GitHub Mirror] Подключение к зеркалу: {url}")
                    req_timeout = dl_timeout if manifest_entry else min(probe_timeout, dl_timeout)
                    _stream_http_download(
                        url,
                        archive_path,
                        expected_total=int((manifest_entry or {}).get("size") or 0),
                        offset_bytes=0,
                        progress_cb=report_bytes,
                        timeout_sec=req_timeout,
                    )
                    last_dl_err = None
                    break
                except urllib.error.HTTPError as http_err:
                    last_dl_err = http_err
                    if archive_path.exists():
                        archive_path.unlink(missing_ok=True)
                except Exception as net_err:
                    last_dl_err = net_err
                    if archive_path.exists():
                        archive_path.unlink(missing_ok=True)
                    _MIRROR_SESSION_STATE["unreachable"] = True
                    break

            if last_dl_err is not None:
                if isinstance(last_dl_err, urllib.error.HTTPError) and last_dl_err.code == 404 and not manifest:
                    _MIRROR_SESSION_STATE["unreachable"] = True
                raise last_dl_err

        expected_sha = (manifest_entry or {}).get("sha256")
        ok_arc, reason_arc = _validate_binary_file(
            archive_path,
            fmt="tar_gz",
            min_bytes=int(val_spec.get("minBytes") or 10240),
            expected_sha256=expected_sha,
        )
        if not ok_arc:
            raise RuntimeError(f"Повреждённый архив {asset_name}: {reason_arc}")

        emit_progress(min(98.9, start_pct + span_pct * 0.96), f"[{idx + 1}/{total}] Распаковка и проверка {model_id}...")
        _safe_extract_tar_gz(archive_path, stage_dir)

        ok_dir, reason_dir = _validate_extracted_model_dir(stage_dir, val_spec)
        if not ok_dir:
            raise RuntimeError(f"Распакованные файлы {repo} не прошли проверку: {reason_dir}")

        slug = "models--" + repo.replace("/", "--")
        repo_dir = get_hf_cache_dir() / slug
        snap_main = repo_dir / "snapshots" / "main"
        refs_dir = repo_dir / "refs"
        if snap_main.exists():
            shutil.rmtree(snap_main, ignore_errors=True)
        snap_main.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(stage_dir, snap_main, dirs_exist_ok=True)
        refs_dir.mkdir(parents=True, exist_ok=True)
        (refs_dir / "main").write_text("main", encoding="utf-8")

        if kind == "speechbrain":
            sb_savedir = get_hf_cache_dir().parent / "speechbrain_ecapa"
            if sb_savedir.exists():
                shutil.rmtree(sb_savedir, ignore_errors=True)
            shutil.copytree(snap_main, sb_savedir, dirs_exist_ok=True)

        emit_log(f"[{idx + 1}/{total}] ✓ Модель {repo} развёрнута из GitHub Mirror и прошла проверку целостности.")
        return True
    except Exception as err:
        emit_log(f"[{idx + 1}/{total}] GitHub Mirror недоступен для {model_id} ({err}). Переход на оригинальный HuggingFace...")
        return False
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _format_size_mb(size_mb: float) -> str:
    if size_mb >= 1024:
        return f"{size_mb / 1024.0:.2f} ГБ"
    return f"{int(round(size_mb))} МБ"


def cmd_download_models(profile: str):
    os.environ["HF_HUB_DISABLE_PROGRESS_BARS"] = "0"
    os.environ.setdefault("HF_HUB_ENABLE_HF_TRANSFER", "0")

    emit_progress(0.5, "Проверка локального кэша моделей AI_env...")
    emit_log(f"Запуск проверки и скачивания стека моделей (профиль: {profile})")

    specs = filter_specs_for_profile(profile)
    missing = [s for s in specs if not is_model_downloaded(s)]
    if not missing:
        emit_log("Все необходимые локальные модели уже найдены на диске.")
        emit_progress(100.0, "Все локальные модели уже установлены.")
        cmd_check_models(profile)
        return

    total = len(missing)
    total_missing_mb = sum(max(1, int(s.get("sizeMb", 100))) for s in missing)
    emit_log(
        f"Необходимо скачать {total} моделей (суммарно ~{_format_size_mb(total_missing_mb)}). Приоритетный источник: GitHub Releases (ai-models-mirror)..."
    )
    emit_progress(1.0, f"Подготовка загрузки {total} моделей (~{_format_size_mb(total_missing_mb)})...")

    from huggingface_hub import snapshot_download

    supports_tqdm_class = False
    try:
        supports_tqdm_class = "tqdm_class" in inspect.signature(snapshot_download).parameters
    except Exception:
        supports_tqdm_class = False

    completed_mb = 0.0

    for idx, spec in enumerate(missing):
        kind = spec["kind"]
        repo = spec["repo"]
        model_mb = float(max(1, int(spec.get("sizeMb", 100))))
        model_bytes_expected = model_mb * 1024.0 * 1024.0
        start_pct = 1.0 + (completed_mb / total_missing_mb) * 97.0
        span_pct = (model_mb / total_missing_mb) * 97.0
        t_start = time.time()

        emit_progress(
            start_pct,
            f"[{idx + 1}/{total}] Проверка GitHub Mirror для {repo} (~{_format_size_mb(model_mb)})...",
        )
        emit_log(f"[{idx + 1}/{total}] Начинаем загрузку: {spec['title']} [{repo}, ~{_format_size_mb(model_mb)}]")

        if _download_from_github_mirror_qa(spec, idx, total, start_pct, span_pct):
            if kind == "ruaccent":
                try:
                    from ruaccent import RUAccent
                    accentizer = RUAccent()
                    accentizer.load(omograph_model_size="turbo3.1", use_dictionary=True)
                    del accentizer
                    emit_log("Веса RUAccent turbo3.1 успешно проверены.")
                except Exception as acc_err:
                    emit_log(f"Замечание при тесте RUAccent: {acc_err} (некритично, веса из GitHub Mirror сохранены)")
            completed_mb += model_mb
            done_pct = min(99.0, 1.0 + (completed_mb / total_missing_mb) * 97.0)
            took_sec = time.time() - t_start
            emit_log(f"[{idx + 1}/{total}] Модель «{spec['title']}» готова ({took_sec:.1f} сек).")
            emit_progress(done_pct, f"[{idx + 1}/{total}] Готово: {spec['id']} ({int(round(done_pct))}%)")
            gc.collect()
            continue

        emit_progress(
            start_pct,
            f"[{idx + 1}/{total}] Подключение к HuggingFace {repo} (~{_format_size_mb(model_mb)})...",
        )

        base_disk_bytes, _ = _measure_model_download_bytes(spec)
        state_lock = threading.Lock()
        shared_state = {
            "files_done": 0,
            "files_total": 0,
            "byte_bars": {},
            "last_bytes": base_disk_bytes,
            "last_time": time.time(),
            "speed_mb_s": 0.0,
            "started_at": time.time(),
            "last_log_at": 0.0,
            "last_pct": start_pct,
        }
        stop_event = threading.Event()

        class BridgeTqdm:
            _lock = threading.RLock()

            @classmethod
            def get_lock(cls):
                return cls._lock

            @classmethod
            def set_lock(cls, lock):
                cls._lock = lock

            @classmethod
            def write(cls, s, file=None, end="\n", nolock=False):
                pass

            @classmethod
            def external_write_mode(cls, file=None, nolock=False):
                return contextlib.nullcontext()

            @staticmethod
            def format_sizeof(num, suffix="", divisor=1000):
                for unit in ["", "k", "M", "G", "T", "P", "E", "Z"]:
                    if abs(num) < 999.5:
                        if abs(num) < 99.95:
                            if abs(num) < 9.995:
                                return f"{num:1.2f}{unit}{suffix}"
                            return f"{num:2.1f}{unit}{suffix}"
                        return f"{num:3.0f}{unit}{suffix}"
                    num /= divisor
                return f"{num:3.1f}Y{suffix}"

            @staticmethod
            def format_interval(t):
                mins, s = divmod(int(t), 60)
                h, m = divmod(mins, 60)
                if h:
                    return f"{h:d}:{m:02d}:{s:02d}"
                return f"{m:02d}:{s:02d}"

            @staticmethod
            def format_num(n):
                return str(n)

            @staticmethod
            def format_meter(n, total, elapsed, **kwargs):
                return ""

            @staticmethod
            def status_printer(file):
                def print_status(s):
                    pass
                return print_status

            @classmethod
            def pandas(cls, **kwargs):
                pass

            def __init__(self, iterable=None, *args, **kwargs):
                self._iterable = iterable
                total_arg = kwargs.get("total")
                if total_arg is None and iterable is not None:
                    try:
                        total_arg = len(iterable)
                    except Exception:
                        total_arg = 0
                self.total = total_arg or 0
                self.n = kwargs.get("initial") or 0
                self.initial = self.n
                self.desc = str(kwargs.get("desc") or "")
                self.disable = bool(kwargs.get("disable", False))
                self.unit = str(kwargs.get("unit") or "it")
                self.unit_scale = kwargs.get("unit_scale", False)
                self.unit_divisor = kwargs.get("unit_divisor", 1000)
                self.pos = kwargs.get("position") or 0
                self.leave = kwargs.get("leave", True)
                self.miniters = kwargs.get("miniters") or 1
                self.mininterval = kwargs.get("mininterval", 0.1)
                self.maxinterval = kwargs.get("maxinterval", 10.0)
                self.dynamic_miniters = kwargs.get("dynamic_miniters", False)
                self.ascii = kwargs.get("ascii", None)
                self.ncols = kwargs.get("ncols", None)
                self.nrows = kwargs.get("nrows", None)
                self.smoothing = kwargs.get("smoothing", 0.3)
                self.bar_format = kwargs.get("bar_format", None)
                self.colour = kwargs.get("colour", None)
                self.delay = kwargs.get("delay", 0)
                self.gui = kwargs.get("gui", False)
                self.postfix = kwargs.get("postfix") or ""
                now = time.time()
                self.start_t = now
                self.last_print_t = now
                self.last_print_n = self.n
                self._last_rate_t = now
                self._last_rate_n = self.n
                self._rate = None
                self._bar_id = id(self)

                if "Fetching" in self.desc and self.total:
                    with state_lock:
                        shared_state["files_total"] = int(self.total)
                        shared_state["files_done"] = int(self.n)
                    emit_log(f"[{idx + 1}/{total}] {repo}: найдено {int(self.total)} файлов для скачивания")

            @property
            def format_dict(self):
                now = time.time()
                elapsed = max(0.0, now - self.start_t)
                rate = self._rate
                if rate is None and elapsed > 0 and self.n > 0:
                    rate = self.n / elapsed
                return {
                    "n": self.n,
                    "total": self.total,
                    "elapsed": elapsed,
                    "ncols": self.ncols,
                    "nrows": self.nrows,
                    "prefix": self.desc,
                    "ascii": self.ascii,
                    "unit": self.unit,
                    "unit_scale": self.unit_scale,
                    "rate": rate,
                    "bar_format": self.bar_format,
                    "postfix": self.postfix,
                    "unit_divisor": self.unit_divisor,
                    "initial": self.initial,
                    "colour": self.colour,
                }

            def _sync_shared_state(self):
                if "Fetching" in self.desc and self.total:
                    with state_lock:
                        shared_state["files_total"] = int(self.total)
                        shared_state["files_done"] = int(self.n)
                elif (self.unit == "B" or self.unit_scale) and self.n > 0:
                    desc_l = self.desc.lower()
                    is_agg = desc_l.startswith("download")
                    with state_lock:
                        shared_state["byte_bars"][self._bar_id] = {
                            "n": float(self.n),
                            "total": float(self.total or 0),
                            "is_agg": is_agg,
                        }

            def update(self, n=1):
                if n is None:
                    return True
                self.n += n
                now = time.time()
                dt = now - self._last_rate_t
                if dt >= 0.25:
                    dn = self.n - self._last_rate_n
                    inst_rate = max(0.0, dn / dt)
                    self._rate = inst_rate if self._rate is None else (self._rate * 0.7 + inst_rate * 0.3)
                    self._last_rate_t = now
                    self._last_rate_n = self.n
                self.last_print_t = now
                self.last_print_n = self.n
                self._sync_shared_state()
                return True

            def close(self):
                self._sync_shared_state()

            def refresh(self, nolock=False, lock_args=None):
                return True

            def reset(self, total=None):
                self.n = 0
                self.initial = 0
                self.last_print_n = 0
                now = time.time()
                self.start_t = now
                self.last_print_t = now
                self._last_rate_t = now
                self._last_rate_n = 0
                self._rate = None
                if total is not None:
                    self.total = total

            def clear(self, nolock=False):
                pass

            def display(self, msg=None, pos=None):
                return True

            def moveto(self, n):
                pass

            def unpause(self):
                now = time.time()
                self.start_t = now
                self.last_print_t = now
                self._last_rate_t = now

            def set_description(self, desc=None, refresh=True):
                self.desc = str(desc) if desc else ""
                if "Fetching" in self.desc and self.total:
                    with state_lock:
                        shared_state["files_total"] = int(self.total)
                        shared_state["files_done"] = int(self.n)

            def set_description_str(self, desc=None, refresh=True):
                self.set_description(desc, refresh=refresh)

            def set_postfix(self, ordered_dict=None, refresh=True, **kwargs):
                parts = []
                if ordered_dict:
                    if hasattr(ordered_dict, "items"):
                        for k, v in ordered_dict.items():
                            parts.append(f"{k}={v}")
                    else:
                        parts.append(str(ordered_dict))
                for k, v in kwargs.items():
                    parts.append(f"{k}={v}")
                self.postfix = ", ".join(parts)

            def set_postfix_str(self, s="", refresh=True):
                self.postfix = str(s) if s is not None else ""

            def fp_write(self, s):
                pass

            def __iter__(self):
                if self._iterable is None:
                    return iter(())
                try:
                    for obj in self._iterable:
                        yield obj
                        self.update(1)
                finally:
                    self.close()

            def __len__(self):
                if self.total:
                    try:
                        return int(self.total)
                    except Exception:
                        pass
                if self._iterable is not None and hasattr(self._iterable, "__len__"):
                    return len(self._iterable)
                return 0

            def __bool__(self):
                return True

            def __enter__(self):
                return self

            def __exit__(self, *args):
                self.close()

        def watch_progress():
            while not stop_event.wait(0.6):
                now = time.time()
                cur_bytes, _ = _measure_model_download_bytes(spec)
                with state_lock:
                    agg_bytes = 0.0
                    file_bytes = 0.0
                    agg_total = 0.0
                    file_total = 0.0
                    for b in shared_state["byte_bars"].values():
                        if b["is_agg"]:
                            agg_bytes = max(agg_bytes, b["n"])
                            agg_total = max(agg_total, b["total"])
                        else:
                            file_bytes += b["n"]
                            file_total += b["total"]
                    tqdm_bytes = max(agg_bytes, file_bytes)
                    tqdm_total_bytes = max(agg_total, file_total)
                    effective_bytes = max(float(cur_bytes), tqdm_bytes)

                    dt = max(0.1, now - shared_state["last_time"])
                    delta = max(0.0, effective_bytes - shared_state["last_bytes"])
                    inst_mb_s = (delta / (1024.0 * 1024.0)) / dt
                    if delta > 0:
                        shared_state["speed_mb_s"] = (
                            inst_mb_s
                            if shared_state["speed_mb_s"] <= 0
                            else shared_state["speed_mb_s"] * 0.65 + inst_mb_s * 0.35
                        )
                    elif now - shared_state["last_time"] > 3.0:
                        shared_state["speed_mb_s"] *= 0.5
                    shared_state["last_bytes"] = effective_bytes
                    shared_state["last_time"] = now

                    dl_mb = effective_bytes / (1024.0 * 1024.0)
                    denom_bytes = max(model_bytes_expected, tqdm_total_bytes)
                    effective_model_mb = denom_bytes / (1024.0 * 1024.0)
                    byte_frac = min(0.98, effective_bytes / denom_bytes) if denom_bytes > 0 else 0.0
                    ftot = shared_state["files_total"]
                    fdone = shared_state["files_done"]
                    file_frac = (fdone / ftot) * 0.95 if ftot > 0 else 0.0
                    frac = max(byte_frac, file_frac * 0.5)
                    pct = min(98.9, max(shared_state["last_pct"], start_pct + span_pct * frac))
                    shared_state["last_pct"] = pct

                    spd = shared_state["speed_mb_s"]
                    elapsed = int(now - shared_state["started_at"])
                    if dl_mb >= 1.0:
                        spd_str = f" · {spd:.1f} МБ/с" if spd >= 0.1 else ""
                        files_str = f" · файл {min(fdone + 1, ftot)}/{ftot}" if ftot > 0 else ""
                        msg = f"[{idx + 1}/{total}] {spec['id']}: {int(round(dl_mb))} / {int(round(effective_model_mb))} МБ{spd_str}{files_str}"
                    else:
                        msg = f"[{idx + 1}/{total}] {spec['id']}: получение файлов с HuggingFace ({elapsed}с)..."

                    emit_progress(pct, msg)

                    if now - shared_state["last_log_at"] >= 4.0:
                        shared_state["last_log_at"] = now
                        emit_log(msg)

        watcher = threading.Thread(target=watch_progress, daemon=True)
        watcher.start()
        t_start = time.time()

        try:
            if kind == "ruaccent":
                emit_log(f"[{idx + 1}/{total}] Загрузка файлов и ONNX-моделей RUAccent ({repo})...")
                dl_kwargs = {"repo_id": repo}
                if supports_tqdm_class:
                    dl_kwargs["tqdm_class"] = BridgeTqdm
                try:
                    snapshot_download(**dl_kwargs)
                    emit_log(f"[{idx + 1}/{total}] Файлы RUAccent ({repo}) успешно сохранены в кэш HuggingFace.")
                except Exception as hf_err:
                    emit_log(f"Предупреждение при скачивании репозитория {repo}: {hf_err}")

                ruaccent_ready = False
                try:
                    from ruaccent import RUAccent
                    ruaccent_ready = True
                except ImportError:
                    emit_log("Пакет 'ruaccent' не найден в Python окружении. Попытка автоматической установки...")
                    try:
                        import subprocess
                        res = subprocess.run(
                            [sys.executable, "-m", "pip", "install", "ruaccent>=1.5.7,<1.7.0", "--no-cache-dir"],
                            capture_output=True,
                            text=True,
                            timeout=120
                        )
                        if res.returncode == 0:
                            emit_log("Пакет 'ruaccent' успешно установлен через pip.")
                            ruaccent_ready = True
                        else:
                            emit_log(f"Установка пакета 'ruaccent' через pip пропущена ({res.returncode}). Модели загружены, используется встроенный словарь.")
                    except Exception as pip_err:
                        emit_log(f"Авто-установка ruaccent пропущена ({pip_err}). Веса загружены, используется словарь ударений проекта.")

                if ruaccent_ready:
                    try:
                        from ruaccent import RUAccent
                        accentizer = RUAccent()
                        accentizer.load(omograph_model_size="turbo3", use_dictionary=True)
                        del accentizer
                        emit_log("Веса RUAccent turbo3 успешно проверены.")
                    except Exception as acc_err:
                        emit_log(f"Замечание при тесте RUAccent: {acc_err} (некритично, веса сохранены)")
            elif kind == "speechbrain":
                sb_savedir = get_hf_cache_dir().parent / "speechbrain_ecapa"
                sb_savedir.mkdir(parents=True, exist_ok=True)
                dl_kwargs = {"repo_id": repo, "local_dir": str(sb_savedir)}
                if supports_tqdm_class:
                    dl_kwargs["tqdm_class"] = BridgeTqdm
                snapshot_download(**dl_kwargs)
            else:
                dl_kwargs = {"repo_id": repo}
                if supports_tqdm_class:
                    dl_kwargs["tqdm_class"] = BridgeTqdm
                snapshot_download(**dl_kwargs)
        except Exception as dl_err:
            emit_log(f"Ошибка скачивания {repo}: {dl_err}")
            raise
        finally:
            stop_event.set()
            watcher.join(timeout=1.5)

        if not is_model_downloaded(spec):
            raise RuntimeError(
                f"Загруженные файлы модели {repo} отсутствуют или содержат повреждённую HTML/LFS-страницу вместо весов"
            )

        completed_mb += model_mb
        done_pct = min(99.0, 1.0 + (completed_mb / total_missing_mb) * 97.0)
        took_sec = time.time() - t_start
        emit_log(f"[{idx + 1}/{total}] Модель «{spec['title']}» готова ({took_sec:.1f} сек).")
        emit_progress(done_pct, f"[{idx + 1}/{total}] Готово: {spec['id']} ({int(round(done_pct))}%)")
        gc.collect()

    emit_log("Все выбранные локальные модели AI QA успешно скачаны и проверены.")
    emit_progress(100.0, "Локальные модели для AI QA успешно загружены.")
    cmd_check_models(profile)


def _load_hf_pretrained(cls, repo_id: str, **kwargs):
    local_dir = _resolve_local_snapshot_dir(repo_id)
    if local_dir:
        try:
            return cls.from_pretrained(local_dir, local_files_only=True, **kwargs)
        except Exception as local_err:
            emit_log(f"Локальный снимок {repo_id} недоступен ({local_err}), обращение к HuggingFace...")
    return cls.from_pretrained(repo_id, **kwargs)


def load_wav_16k(path_str: str):
    import numpy as np
    import soundfile as sf

    if not path_str or not os.path.exists(path_str):
        return np.zeros(0, dtype=np.float32), 16000
    data, sr = sf.read(path_str, dtype="float32", always_2d=False)
    if getattr(data, "ndim", 1) > 1:
        data = np.mean(data, axis=1)
    data = np.asarray(data, dtype=np.float32)
    if sr != 16000 and len(data) > 0:
        import librosa
        data = librosa.resample(data, orig_sr=sr, target_sr=16000).astype(np.float32)
        sr = 16000
    return data, sr


def compute_rms_db(arr) -> float:
    import numpy as np
    if len(arr) == 0:
        return -90.0
    rms = float(np.sqrt(np.mean(np.square(arr)) + 1e-12))
    return float(20.0 * math.log10(max(rms, 1e-9)))


def compute_f0_stats(audio, sr=16000):
    import numpy as np
    import librosa
    if len(audio) < int(0.15 * sr):
        return {"f0MedianHz": 0.0, "f0StdHz": 0.0, "f0IqrHz": 0.0}
    try:
        f0 = librosa.yin(audio, fmin=65.0, fmax=520.0, sr=sr, frame_length=1024, hop_length=256)
        rms = librosa.feature.rms(y=audio, frame_length=1024, hop_length=256)[0]
        min_len = min(len(f0), len(rms))
        f0 = f0[:min_len]
        rms = rms[:min_len]
        voiced = f0[(rms > 0.012) & (f0 > 70.0) & (f0 < 500.0)]
        if len(voiced) < 4:
            return {"f0MedianHz": 0.0, "f0StdHz": 0.0, "f0IqrHz": 0.0}
        q25, q50, q75 = np.percentile(voiced, [25, 50, 75])
        return {
            "f0MedianHz": float(q50),
            "f0StdHz": float(np.std(voiced)),
            "f0IqrHz": float(q75 - q25),
        }
    except Exception:
        return {"f0MedianHz": 0.0, "f0StdHz": 0.0, "f0IqrHz": 0.0}


def estimate_syllables_from_audio(audio, sr=16000) -> float:
    import numpy as np
    if len(audio) < int(0.25 * sr):
        return 0.0
    hop = 160  # 10ms
    win = 400  # 25ms
    frames = []
    for i in range(0, max(1, len(audio) - win), hop):
        seg = audio[i:i + win]
        frames.append(float(np.sqrt(np.mean(seg * seg) + 1e-12)))
    if len(frames) < 5:
        return 0.0
    env = np.array(frames, dtype=np.float32)
    # Smooth envelope ~50ms
    kernel = np.ones(5, dtype=np.float32) / 5.0
    env = np.convolve(env, kernel, mode="same")
    thresh = max(0.012, float(np.percentile(env, 65)) * 0.35)
    peaks = 0
    last_peak_idx = -12
    for idx in range(1, len(env) - 1):
        if env[idx] > thresh and env[idx] >= env[idx - 1] and env[idx] >= env[idx + 1]:
            if idx - last_peak_idx >= 10:  # >= 100ms apart
                peaks += 1
                last_peak_idx = idx
    dur = len(audio) / float(sr)
    return peaks / max(dur, 0.25)


def compute_high_freq_clarity_ratio(audio, sr=16000) -> float:
    import numpy as np
    if len(audio) < 512:
        return 1.0
    spec = np.abs(np.fft.rfft(audio * np.hanning(len(audio))))
    freqs = np.fft.rfftfreq(len(audio), 1.0 / sr)
    low_band = spec[(freqs >= 200.0) & (freqs <= 800.0)]
    high_band = spec[(freqs >= 2000.0) & (freqs <= 7500.0)]
    low_e = float(np.mean(low_band)) if len(low_band) else 1e-6
    high_e = float(np.mean(high_band)) if len(high_band) else 0.0
    return high_e / max(low_e, 1e-6)


def normalize_ru_text(text: str) -> str:
    return re.sub(r"[^а-яёa-z0-9\s\-+]", "", (text or "").lower()).strip()


def count_russian_syllables(text: str) -> int:
    return sum(1 for ch in (text or "") if ch in RU_VOWELS)


def find_vowel_positions(word: str):
    return [i for i, ch in enumerate(word) if ch in RU_VOWELS]


def format_word_with_upper_stress(word: str, vowel_char_idx: int) -> str:
    if vowel_char_idx < 0 or vowel_char_idx >= len(word):
        return word
    chars = list(word.lower())
    chars[vowel_char_idx] = chars[vowel_char_idx].upper()
    return "".join(chars)


def parse_plus_marked_word(marked_word: str):
    """
    Converts RUAccent '+слово' or dictionary 'САсуке' into (clean_word, stressed_vowel_ordinal, char_index).
    """
    if "+" in marked_word:
        plus_idx = marked_word.index("+")
        clean = marked_word.replace("+", "")
        vowels = find_vowel_positions(clean)
        # Find vowel right at or after plus_idx
        target_char_idx = plus_idx if plus_idx < len(clean) and clean[plus_idx] in RU_VOWELS else -1
        if target_char_idx == -1:
            for v_idx in vowels:
                if v_idx >= plus_idx - 1:
                    target_char_idx = v_idx
                    break
        if target_char_idx in vowels:
            return clean, vowels.index(target_char_idx), target_char_idx
    # Fallback uppercase vowel detection (excluding first char unless only uppercase vowel)
    vowels = find_vowel_positions(marked_word)
    upper_vowels = [v for v in vowels if marked_word[v].isupper()]
    if len(upper_vowels) == 1:
        v_char = upper_vowels[0]
        return marked_word, vowels.index(v_char), v_char
    return marked_word, -1, -1


def check_stutter_or_repeat(words: list):
    """
    Detects repeated adjacent words, syllable prefixes, or hesitation fillers in ASR output.
    """
    cleaned = [re.sub(r"[^а-яёa-z0-9]", "", w.get("word", "").lower()) for w in words]
    for i in range(len(cleaned)):
        w = cleaned[i]
        if not w:
            continue
        if w in DISFLUENCY_FILLERS:
            return "filler", f"слово-паразит «{w}»", float(words[i].get("start", 0.0)), float(words[i].get("end", 0.0))
        if i > 0 and w == cleaned[i - 1] and len(w) >= 2:
            return "repeat", f"повтор слова «{w}»", float(words[i - 1].get("start", 0.0)), float(words[i].get("end", 0.0))
        if i > 0 and len(cleaned[i - 1]) >= 1 and len(w) >= len(cleaned[i - 1]) + 2:
            prev = cleaned[i - 1]
            if len(prev) <= 4 and w.startswith(prev) and prev not in {"не", "на", "по", "за", "из", "от", "до", "в", "к", "с", "о", "и", "а", "у"}:
                return "stutter", f"запинка / недоговорённый слог «{prev}- {w}»", float(words[i - 1].get("start", 0.0)), float(words[i].get("end", 0.0))
    return None


def compute_cosine(vec_a, vec_b) -> float:
    import numpy as np
    a = np.asarray(vec_a, dtype=np.float32).flatten()
    b = np.asarray(vec_b, dtype=np.float32).flatten()
    if len(a) == 0 or len(b) == 0 or len(a) != len(b):
        return 0.0
    na = float(np.linalg.norm(a))
    nb = float(np.linalg.norm(b))
    if na < 1e-8 or nb < 1e-8:
        return 0.0
    return float(np.dot(a, b) / (na * nb))


def get_compute_device():
    import torch
    if torch.cuda.is_available():
        try:
            major, _minor = torch.cuda.get_device_capability(0)
            # Pascal (sm_60/61, e.g. P104-100) and Maxwell lack Tensor Cores; FP16 runs at 1/64 throughput or errors.
            if major < 7:
                return torch.device("cuda"), torch.float32
        except Exception:
            return torch.device("cuda"), torch.float32
        return torch.device("cuda"), torch.float16
    return torch.device("cpu"), torch.float32


def release_torch_model(*objs):
    for obj in objs:
        try:
            del obj
        except Exception:
            pass
    gc.collect()
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def load_line_audio_arrays(lines: list):
    """
    Loads dubber and original audio segments with O(1) file reads when consolidated
    merged WAVs are supplied, falling back cleanly to per-line WAV paths.
    """
    import numpy as np

    wav_cache = {}

    def _get_wav(p: str):
        if not p:
            return None
        if p not in wav_cache:
            arr, _sr = load_wav_16k(p)
            wav_cache[p] = arr
        return wav_cache[p]

    audio_map = {}
    for line in lines:
        lid = line["id"]
        dub_audio = None
        orig_audio = None

        merged_dub = line.get("mergedDubberWav")
        if merged_dub:
            full_dub = _get_wav(merged_dub)
            if full_dub is not None and len(full_dub) > 0:
                s_idx = max(0, int(round(float(line.get("mergedDubStartSec", 0.0)) * 16000)))
                e_idx = min(len(full_dub), int(round(float(line.get("mergedDubEndSec", 0.0)) * 16000)))
                if e_idx > s_idx:
                    dub_audio = full_dub[s_idx:e_idx]
        if dub_audio is None:
            dub_audio, _ = load_wav_16k(line.get("dubberWavPath"))

        merged_orig = line.get("mergedOrigWav")
        if merged_orig:
            full_orig = _get_wav(merged_orig)
            if full_orig is not None and len(full_orig) > 0:
                s_idx = max(0, int(round(float(line.get("mergedOrigStartSec") or 0.0) * 16000)))
                e_idx = min(len(full_orig), int(round(float(line.get("mergedOrigEndSec") or 0.0) * 16000)))
                if e_idx > s_idx:
                    orig_audio = full_orig[s_idx:e_idx]
        if orig_audio is None:
            orig_audio, _ = load_wav_16k(line.get("origWavPath"))

        audio_map[lid] = (
            np.asarray(dub_audio, dtype=np.float32),
            np.asarray(orig_audio if orig_audio is not None else np.zeros(0, dtype=np.float32), dtype=np.float32),
        )

    wav_cache.clear()
    return audio_map


def _normalize_whisper_language(language: str) -> str:
    code = str(language or "russian").strip().lower()
    mapping = {
        "ru": "russian",
        "rus": "russian",
        "russian": "russian",
        "ja": "japanese",
        "jp": "japanese",
        "jpn": "japanese",
        "japanese": "japanese",
        "en": "english",
        "eng": "english",
        "english": "english",
        "zh": "chinese",
        "ko": "korean",
    }
    return mapping.get(code, code or "russian")


def _extract_words_from_asr_res(asr_res, audio_dur: float) -> tuple[str, list]:
    words = []
    if not isinstance(asr_res, dict):
        return "", words

    raw_text = str(asr_res.get("text") or "").strip()
    chunks = asr_res.get("chunks")
    if chunks:
        for ch in chunks:
            w_txt = str(ch.get("text") or "").strip()
            ts = ch.get("timestamp") or (0.0, 0.0)
            s_t = float(ts[0] if ts and ts[0] is not None else 0.0)
            e_t = float(ts[1] if ts and len(ts) > 1 and ts[1] is not None else s_t)
            if w_txt:
                words.append({
                    "word": w_txt,
                    "start": s_t,
                    "end": max(s_t, e_t),
                    "prob": 1.0,
                })
        if not raw_text and words:
            raw_text = " ".join(w["word"] for w in words).strip()
    elif raw_text:
        raw_toks = [t.strip() for t in raw_text.split() if t.strip()]
        step = audio_dur / max(1, len(raw_toks))
        for idx_t, tok in enumerate(raw_toks):
            words.append({
                "word": tok,
                "start": idx_t * step,
                "end": (idx_t + 1) * step,
                "prob": 1.0,
            })

    return raw_text, words


def run_whisper_batch_inference(
    lines: list,
    audio_map: dict,
    whisper_size: str = "small",
    language: str = "ru",
    progress_start: float = 10.0,
    progress_end: float = 24.0,
):
    """
    Loads local HuggingFace Whisper ONCE on CUDA (FP16) or CPU (FP32) and runs
    batched ASR with word timestamps across all lines.
    Returns dict: lineId -> { "text": str, "words": list }
    """
    import torch

    device, dtype = get_compute_device()
    lang_name = _normalize_whisper_language(language)

    size_clean = str(whisper_size or "small").strip().lower()
    if size_clean not in ("tiny", "base", "small", "medium", "large-v3-turbo", "large-v3"):
        size_clean = "small"
    if size_clean == "large-v3-turbo":
        whisper_repo = "openai/whisper-large-v3-turbo"
    elif size_clean == "large-v3":
        whisper_repo = "openai/whisper-large-v3"
    else:
        whisper_repo = f"openai/whisper-{size_clean}"

    eligible = []
    for line in lines:
        lid = line["id"]
        dub_audio = audio_map.get(lid, (None, None))[0]
        if dub_audio is not None and len(dub_audio) >= int(0.18 * 16000):
            eligible.append((line, dub_audio))

    results = {}
    if not eligible:
        return results, device.type

    whisper_pipe = None
    try:
        from transformers import pipeline as hf_pipeline
        local_whisper = _resolve_local_snapshot_dir(whisper_repo)
        pipe_kwargs = {
            "task": "automatic-speech-recognition",
            "device": 0 if device.type == "cuda" else "cpu",
            "torch_dtype": dtype,
        }
        if local_whisper:
            try:
                whisper_pipe = hf_pipeline(
                    **pipe_kwargs,
                    model=local_whisper,
                    model_kwargs={"local_files_only": True},
                )
            except Exception:
                whisper_pipe = None
        if whisper_pipe is None:
            whisper_pipe = hf_pipeline(**pipe_kwargs, model=whisper_repo)
    except Exception as e:
        emit_log(f"Whisper ({whisper_repo}) недоступен: {e}")
        return results, device.type

    emit_progress(
        progress_start,
        f"Whisper ASR ({size_clean}, {device.type.upper()}{' FP16' if dtype == torch.float16 else ''}): обработка {len(eligible)} реплик...",
    )

    batch_size = 12 if device.type == "cuda" else 4
    total_items = len(eligible)
    gen_kwargs = {"language": lang_name, "task": "transcribe"}

    try:
        with torch.inference_mode():
            for b_start in range(0, total_items, batch_size):
                batch_chunk = eligible[b_start:b_start + batch_size]
                short_items = []
                long_items = []
                for line, arr in batch_chunk:
                    if len(arr) > int(28.5 * 16000):
                        long_items.append((line, arr))
                    else:
                        short_items.append((line, arr))

                if short_items:
                    batch_inputs = [{"array": arr, "sampling_rate": 16000} for _, arr in short_items]
                    batch_outs = None
                    try:
                        batch_outs = whisper_pipe(
                            batch_inputs,
                            batch_size=len(batch_inputs),
                            return_timestamps="word",
                            generate_kwargs=gen_kwargs,
                        )
                    except Exception:
                        batch_outs = None

                    if isinstance(batch_outs, list) and len(batch_outs) == len(short_items):
                        for (line, arr), out in zip(short_items, batch_outs):
                            txt, wds = _extract_words_from_asr_res(out, len(arr) / 16000.0)
                            results[line["id"]] = {"text": txt, "words": wds}
                    else:
                        # Safe per-item fallback only for this failing mini-batch
                        for line, arr in short_items:
                            inp = {"array": arr, "sampling_rate": 16000}
                            out = None
                            try:
                                out = whisper_pipe(inp, return_timestamps="word", generate_kwargs=gen_kwargs)
                            except Exception:
                                try:
                                    out = whisper_pipe(inp, generate_kwargs=gen_kwargs)
                                except Exception:
                                    out = None
                            txt, wds = _extract_words_from_asr_res(out, len(arr) / 16000.0)
                            results[line["id"]] = {"text": txt, "words": wds}

                for line, arr in long_items:
                    inp = {"array": arr, "sampling_rate": 16000}
                    out = None
                    try:
                        out = whisper_pipe(
                            inp,
                            chunk_length_s=30,
                            stride_length_s=5,
                            return_timestamps="word",
                            generate_kwargs=gen_kwargs,
                        )
                    except Exception:
                        try:
                            out = whisper_pipe(
                                inp,
                                chunk_length_s=30,
                                stride_length_s=5,
                                generate_kwargs=gen_kwargs,
                            )
                        except Exception:
                            out = None
                    txt, wds = _extract_words_from_asr_res(out, len(arr) / 16000.0)
                    results[line["id"]] = {"text": txt, "words": wds}

                done_cnt = min(total_items, b_start + len(batch_chunk))
                pct = progress_start + (done_cnt / max(1, total_items)) * (progress_end - progress_start)
                emit_progress(pct, f"Whisper ASR ({size_clean}, {device.type.upper()}): {done_cnt}/{total_items} реплик")
    finally:
        release_torch_model(whisper_pipe)

    return results, device.type


def run_stage1_asr_and_diction(lines: list, settings: dict, profile: str, issues: list, per_line_cache: dict):
    import numpy as np
    import torch

    device, dtype = get_compute_device()
    scan_disfluency = bool(settings.get("scanSpeechDisfluencies", True))
    scan_diction = bool(settings.get("scanDictionClarity", True))
    scan_stress = bool(settings.get("scanStressErrors", True))
    max_pause = float(settings.get("disfluencyMaxPauseSec", 0.45))
    min_gop = float(settings.get("dictionMinGopScore", 0.55))
    max_rate_delta = float(settings.get("dictionMaxRateDeltaPercent", 35.0))

    emit_progress(8.0, f"Этап 1/4: Подготовка аудио и F0 ({device.type.upper()})...")
    audio_map = load_line_audio_arrays(lines)

    for line in lines:
        lid = line["id"]
        dub_audio, orig_audio = audio_map.get(lid, (np.zeros(0, dtype=np.float32), np.zeros(0, dtype=np.float32)))
        per_line_cache[lid] = {
            "dub_audio": dub_audio,
            "orig_audio": orig_audio,
            "f0": compute_f0_stats(dub_audio, 16000),
            "orig_f0": compute_f0_stats(orig_audio, 16000) if len(orig_audio) > 0 else None,
            "words": list(line.get("precomputedWords") or []),
            "ctc_chars": [],
        }

    # 1A. Whisper word-level ASR for disfluencies & pauses (reuses precomputed words from Step 6 when provided!)
    if scan_disfluency:
        lines_missing_words = [
            line for line in lines
            if not line.get("precomputedWords") and len(per_line_cache[line["id"]]["dub_audio"]) >= int(0.18 * 16000)
        ]
        asr_by_id = {}
        if lines_missing_words:
            whisper_size = str(settings.get("whisperModel", "small") or "small")
            asr_by_id, _dev = run_whisper_batch_inference(
                lines_missing_words,
                audio_map,
                whisper_size=whisper_size,
                language="ru",
                progress_start=10.0,
                progress_end=24.0,
            )
        else:
            emit_progress(24.0, "Этап 1/4: Переиспользуем пословные таймкоды Whisper ASR (без повторного прогона)...")

        for line in lines:
            lid = line["id"]
            dub_audio = per_line_cache[lid]["dub_audio"]
            orig_audio = per_line_cache[lid]["orig_audio"]
            if len(dub_audio) < int(0.18 * 16000):
                continue

            words = per_line_cache[lid]["words"]
            if not words and lid in asr_by_id:
                words = asr_by_id[lid].get("words") or []
                per_line_cache[lid]["words"] = words

            if not words:
                continue

            # Check stutter / repeat
            stutter_hit = check_stutter_or_repeat(words)
            if stutter_hit:
                subtype, desc, rel_s, _rel_e = stutter_hit
                issues.append({
                    "lineId": lid,
                    "type": "speech_disfluency",
                    "severity": "warning",
                    "title": "Оговорка или запинка в речи",
                    "description": f"Обнаружена {desc}.",
                    "disfluencySubtype": subtype,
                    "disfluencyDetails": desc,
                    "eventOffsetSec": rel_s,
                })

            # Check mid-line hesitation pauses
            if len(words) >= 2:
                longest_gap = 0.0
                gap_at = 0.0
                for idx in range(1, len(words)):
                    gap = float(words[idx].get("start", 0.0)) - float(words[idx - 1].get("end", 0.0))
                    if gap > longest_gap:
                        longest_gap = gap
                        gap_at = float(words[idx - 1].get("end", 0.0))
                if longest_gap > max_pause:
                    orig_also_paused = False
                    if len(orig_audio) > int(0.3 * 16000):
                        s_idx = max(0, int((gap_at + 0.05) * 16000))
                        e_idx = min(len(orig_audio), int((gap_at + longest_gap - 0.05) * 16000))
                        if e_idx > s_idx + 400:
                            orig_gap_db = compute_rms_db(orig_audio[s_idx:e_idx])
                            if orig_gap_db < -42.0:
                                orig_also_paused = True
                    if not orig_also_paused:
                        issues.append({
                            "lineId": lid,
                            "type": "speech_disfluency",
                            "severity": "info",
                            "title": f"Неестественная пауза посреди реплики ({longest_gap:.2f}с)",
                            "description": f"Длинная запинка/пауза внутри реплики (порог {max_pause:.2f}с), отсутствующая в оригинале.",
                            "disfluencySubtype": "hesitation_pause",
                            "disfluencyDetails": f"Пауза {longest_gap:.2f}с на {gap_at:.1f}с от начала фразы",
                            "eventOffsetSec": gap_at,
                        })

            low_prob_words = [w for w in words if len(str(w.get("word", ""))) >= 4 and float(w.get("prob", 1.0)) < 0.35]
            if len(words) >= 2 and (len(low_prob_words) / len(words)) >= 0.45:
                per_line_cache[lid]["low_asr_conf"] = True

    emit_progress(25.0, f"Этап 1/4: Пакетная проверка артикуляции и темпа ({device.type.upper()} Wav2Vec2 Russian)...")

    # 1B. Wav2Vec2 CTC GOP + char timing (batched on CUDA FP16 / CPU)
    if scan_diction or scan_stress:
        w2v_model = None
        w2v_processor = None
        vocab_inv = {}
        blank_id = 0
        try:
            from transformers import Wav2Vec2ForCTC, Wav2Vec2Processor
            repo_id = "jonatasgrosman/wav2vec2-large-xlsr-53-russian"
            w2v_processor = _load_hf_pretrained(Wav2Vec2Processor, repo_id)
            w2v_model = _load_hf_pretrained(Wav2Vec2ForCTC, repo_id)
            w2v_model.to(device=device, dtype=dtype)
            w2v_model.eval()
            vocab = w2v_processor.tokenizer.get_vocab()
            vocab_inv = {v: k for k, v in vocab.items()}
            blank_id = w2v_processor.tokenizer.pad_token_id or 0
        except Exception as e:
            emit_log(f"Wav2Vec2 RU CTC недоступен: {e}")
            w2v_model = None

        if w2v_model is not None:
            eligible_w2v = [
                line for line in lines
                if len(per_line_cache[line["id"]]["dub_audio"]) >= 3200
            ]
            # Sort by length descending to minimize padding waste in batches
            eligible_w2v.sort(key=lambda l: len(per_line_cache[l["id"]]["dub_audio"]), reverse=True)
            batch_size = 16 if device.type == "cuda" else 4

            try:
                with torch.inference_mode():
                    for b_start in range(0, len(eligible_w2v), batch_size):
                        batch_lines = eligible_w2v[b_start:b_start + batch_size]
                        batch_arrays = [per_line_cache[l["id"]]["dub_audio"] for l in batch_lines]
                        try:
                            inputs = w2v_processor(
                                batch_arrays,
                                sampling_rate=16000,
                                return_tensors="pt",
                                padding=True,
                                return_attention_mask=True,
                            )
                            input_values = inputs.input_values.to(device=device, dtype=dtype)
                            attn_mask = inputs.attention_mask.to(device=device) if hasattr(inputs, "attention_mask") and inputs.attention_mask is not None else None

                            outputs = w2v_model(input_values, attention_mask=attn_mask)
                            logits = outputs.logits.float()  # [B, T, V]

                            if attn_mask is not None and hasattr(w2v_model, "_get_feat_extract_output_lengths"):
                                valid_lengths = w2v_model._get_feat_extract_output_lengths(attn_mask.sum(-1)).tolist()
                            else:
                                max_samples = max(len(a) for a in batch_arrays)
                                valid_lengths = [
                                    max(1, int(round(logits.shape[1] * (len(a) / max(1, max_samples)))))
                                    for a in batch_arrays
                                ]

                            for b_idx, line in enumerate(batch_lines):
                                lid = line["id"]
                                dub_audio = per_line_cache[lid]["dub_audio"]
                                orig_audio = per_line_cache[lid]["orig_audio"]
                                text = line.get("text", "")
                                valid_t = max(1, min(logits.shape[1], int(valid_lengths[b_idx])))
                                item_logits = logits[b_idx, :valid_t, :]
                                probs = torch.softmax(item_logits, dim=-1)
                                max_probs, pred_ids = torch.max(probs, dim=-1)

                                non_blank_mask = pred_ids != blank_id
                                if torch.any(non_blank_mask):
                                    gop_score = float(torch.mean(max_probs[non_blank_mask]).item())
                                else:
                                    gop_score = 0.0

                                frame_sec = (len(dub_audio) / 16000.0) / max(1, valid_t)
                                runs = []
                                prev_id = -1
                                cur_start = 0
                                pred_list = pred_ids.tolist()
                                for t_idx, tok_id in enumerate(pred_list):
                                    if tok_id != prev_id:
                                        if prev_id != -1 and prev_id != blank_id:
                                            ch = vocab_inv.get(prev_id, "")
                                            if ch:
                                                runs.append({
                                                    "char": ch,
                                                    "startSec": cur_start * frame_sec,
                                                    "endSec": t_idx * frame_sec,
                                                })
                                        prev_id = tok_id
                                        cur_start = t_idx
                                if prev_id != -1 and prev_id != blank_id:
                                    ch = vocab_inv.get(prev_id, "")
                                    if ch:
                                        runs.append({
                                            "char": ch,
                                            "startSec": cur_start * frame_sec,
                                            "endSec": len(pred_list) * frame_sec,
                                        })
                                per_line_cache[lid]["ctc_runs"] = runs
                                per_line_cache[lid]["gop_score"] = gop_score

                                if scan_diction:
                                    hf_ratio = compute_high_freq_clarity_ratio(dub_audio, 16000)
                                    dur_sec = max(len(dub_audio) / 16000.0, 0.25)
                                    text_syllables = count_russian_syllables(text)
                                    dub_rate = (text_syllables / dur_sec) if text_syllables >= 3 else estimate_syllables_from_audio(dub_audio, 16000)
                                    orig_rate = estimate_syllables_from_audio(orig_audio, 16000) if len(orig_audio) > 4000 else 0.0

                                    rate_delta_pct = 0.0
                                    if orig_rate > 1.0 and dub_rate > 1.0:
                                        rate_delta_pct = abs(dub_rate - orig_rate) / orig_rate * 100.0

                                    clarity_bad = gop_score < min_gop
                                    muffled_bad = gop_score < (min_gop + 0.08) and hf_ratio < 0.14
                                    tempo_bad = orig_rate > 1.2 and rate_delta_pct > max_rate_delta and (text_syllables >= 5 or dur_sec >= 1.2)

                                    if clarity_bad or muffled_bad:
                                        issues.append({
                                            "lineId": lid,
                                            "type": "diction_clarity",
                                            "severity": "warning" if gop_score < (min_gop - 0.1) else "info",
                                            "title": "Нечёткая дикция / «комканье» речи",
                                            "description": (
                                                f"Чёткость артикуляции (CTC GOP): {gop_score * 100:.0f}% (порог {min_gop * 100:.0f}%), "
                                                f"ВЧ-разборчивость: {hf_ratio:.2f}."
                                            ),
                                            "gopScore": round(gop_score, 3),
                                            "speechRateSyllablesPerSec": round(dub_rate, 2),
                                            "originalSpeechRateSyllablesPerSec": round(orig_rate, 2) if orig_rate > 0 else None,
                                        })
                                    elif tempo_bad:
                                        direction = "быстрее" if dub_rate > orig_rate else "медленнее"
                                        issues.append({
                                            "lineId": lid,
                                            "type": "diction_clarity",
                                            "severity": "info",
                                            "title": f"Сильное расхождение темпа речи ({direction} на {rate_delta_pct:.0f}%)",
                                            "description": (
                                                f"Темп даббера: {dub_rate:.1f} слог/с, оригинал: {orig_rate:.1f} слог/с "
                                                f"(допустимое отклонение {max_rate_delta:.0f}%)."
                                            ),
                                            "gopScore": round(gop_score, 3),
                                            "speechRateSyllablesPerSec": round(dub_rate, 2),
                                            "originalSpeechRateSyllablesPerSec": round(orig_rate, 2),
                                        })
                        except Exception as ctc_err:
                            emit_log(f"Wav2Vec2 CTC batch warning: {ctc_err}")
            finally:
                release_torch_model(w2v_model, w2v_processor)
                lid = line["id"]
        # Legacy loop removed: handled batched above inside run_stage1_asr_and_diction


def run_stage2_stress(lines: list, stress_dict: list, settings: dict, issues: list, per_line_cache: dict):
    if not bool(settings.get("scanStressErrors", True)):
        return

    emit_progress(42.0, "Этап 2/4: Проверка ударений по словарю и тексту (RUAccent + энергетический анализ слогов)...")
    mode = str(settings.get("stressCheckMode", "dictionary_and_text") or "dictionary_and_text")
    contrast_thresh_db = float(settings.get("stressContrastThresholdDb", 2.5))

    # Build normalized dictionary lookup
    dict_map = {}
    for entry in (stress_dict or []):
        w = (entry.get("word") or "").strip().lower()
        marked = (entry.get("stressedForm") or "").strip()
        if not w or not marked:
            continue
        clean, vow_ord, char_idx = parse_plus_marked_word(marked)
        if vow_ord >= 0:
            dict_map[w] = {
                "word": clean,
                "vowelOrd": vow_ord,
                "charIdx": char_idx,
                "marked": format_word_with_upper_stress(clean, char_idx),
                "source": "dictionary",
            }

    accentizer = None
    if mode == "dictionary_and_text":
        try:
            from ruaccent import RUAccent
            accentizer = RUAccent()
            accentizer.load(omograph_model_size="turbo3.1", use_dictionary=True)
        except Exception as acc_err:
            print(f"LOG: RUAccent unavailable: {acc_err}", flush=True)

    for line in lines:
        lid = line["id"]
        dub_audio = per_line_cache[lid]["dub_audio"]
        ctc_runs = per_line_cache[lid].get("ctc_runs") or []
        text = line.get("text", "")
        if len(dub_audio) < 4000 or not ctc_runs or not text:
            continue

        # Extract multi-syllable Cyrillic words in the text
        raw_words = re.findall(r"[А-Яа-яЁё]{3,}", text)
        if not raw_words:
            continue

        # Build accented map from RUAccent once per line if needed
        ruaccent_words = []
        if accentizer is not None:
            try:
                accented_sentence = accentizer.process_all(text)
                ruaccent_words = re.findall(r"[А-Яа-яЁё+]{3,}", accented_sentence)
            except Exception:
                ruaccent_words = []

        # Reconstruct vowel CTC frames sequence
        ctc_vowel_runs = [r for r in ctc_runs if r["char"].lower() in RU_VOWELS]
        if not ctc_vowel_runs:
            continue

        # Align approximate word order across line vowels
        cursor = 0
        for w_idx, raw_w in enumerate(raw_words):
            low_w = raw_w.lower()
            v_positions = find_vowel_positions(low_w)
            if len(v_positions) < 2:
                cursor += len(v_positions)
                continue

            # Ignore words where text already has ё (unambiguous in Russian unless overridden)
            expected_info = dict_map.get(low_w)
            if not expected_info and mode == "dictionary_only":
                cursor += len(v_positions)
                continue

            if not expected_info and w_idx < len(ruaccent_words):
                _, ord_idx, char_idx = parse_plus_marked_word(ruaccent_words[w_idx])
                if ord_idx >= 0 and ord_idx < len(v_positions):
                    expected_info = {
                        "word": low_w,
                        "vowelOrd": ord_idx,
                        "charIdx": char_idx,
                        "marked": format_word_with_upper_stress(low_w, char_idx),
                        "source": "ruaccent",
                    }

            if not expected_info:
                cursor += len(v_positions)
                continue

            # Match CTC vowel slice if alignment stays consistent
            if cursor + len(v_positions) > len(ctc_vowel_runs):
                break
            word_v_runs = ctc_vowel_runs[cursor:cursor + len(v_positions)]
            cursor += len(v_positions)

            # Verify characters look close enough to avoid shifted-window false positives
            matches_chars = sum(
                1 for k, ch_pos in enumerate(v_positions)
                if word_v_runs[k]["char"].lower() == low_w[ch_pos].replace("ё", "е") or
                   word_v_runs[k]["char"].lower() == low_w[ch_pos]
            )
            if matches_chars < max(1, len(v_positions) - 1):
                continue

            # Measure vowel prominence (RMS dB + log duration bonus)
            prominences = []
            for r in word_v_runs:
                s_i = max(0, int(r["startSec"] * 16000))
                e_i = min(len(dub_audio), int((r["endSec"] + 0.03) * 16000))
                seg = dub_audio[s_i:e_i]
                rms_db = compute_rms_db(seg)
                dur_ms = max(15.0, (r["endSec"] - r["startSec"]) * 1000.0)
                prominences.append(rms_db + 1.8 * math.log10(dur_ms / 40.0))

            exp_ord = expected_info["vowelOrd"]
            if exp_ord >= len(prominences):
                continue

            actual_ord = max(range(len(prominences)), key=lambda idx: prominences[idx])
            if actual_ord != exp_ord:
                diff_db = prominences[actual_ord] - prominences[exp_ord]
                if diff_db >= contrast_thresh_db:
                    actual_char_idx = v_positions[actual_ord]
                    actual_marked = format_word_with_upper_stress(low_w, actual_char_idx)
                    expected_marked = expected_info["marked"]
                    issues.append({
                        "lineId": lid,
                        "type": "stress_error",
                        "severity": "warning" if expected_info["source"] == "dictionary" or diff_db >= (contrast_thresh_db + 2.0) else "info",
                        "title": f"Возможно неверное ударение: «{actual_marked}» вместо «{expected_marked}»",
                        "description": (
                            f"Слог в слове «{raw_w}» выделен сильнее на {diff_db:.1f} дБ "
                            f"(правило: {'Словарь ударений' if expected_info['source'] == 'dictionary' else 'RUAccent'})."
                        ),
                        "stressWord": low_w,
                        "stressExpectedIndex": exp_ord,
                        "stressActualIndex": actual_ord,
                        "stressExpectedMarked": expected_marked,
                        "stressActualMarked": actual_marked,
                        "stressRuleSource": expected_info["source"],
                        "eventOffsetSec": word_v_runs[actual_ord]["startSec"],
                    })
                    break

    if accentizer is not None:
        del accentizer
        gc.collect()


def run_stage3_events_and_emotion(lines: list, settings: dict, profile: str, issues: list, per_line_cache: dict):
    import numpy as np
    import torch

    scan_disfluency = bool(settings.get("scanSpeechDisfluencies", True))
    scan_emotion = bool(settings.get("scanEmotionMismatch", True))
    cross_check_orig = bool(settings.get("disfluencyCrossCheckOriginal", True))
    event_thresh = float(settings.get("disfluencyEventsThreshold", 0.45))
    max_arousal_delta = float(settings.get("emotionMaxArousalDelta", 0.32))
    max_monotony = float(settings.get("emotionMaxPitchMonotonyRatio", 0.55))

    if profile == "fast_diction":
        # Lightweight F0 monotony check only in fast mode
        if scan_emotion:
            for line in lines:
                lid = line["id"]
                f0 = per_line_cache[lid]["f0"]
                orig_f0 = per_line_cache[lid].get("orig_f0")
                if orig_f0 and orig_f0["f0StdHz"] > 20.0 and f0["f0StdHz"] > 1.0:
                    ratio = f0["f0StdHz"] / orig_f0["f0StdHz"]
                    if ratio < max_monotony:
                        issues.append({
                            "lineId": lid,
                            "type": "emotion_mismatch",
                            "severity": "info",
                            "title": "Монотонная интонация по сравнению с оригиналом",
                            "description": (
                                f"Разброс высоты тона (F0 std) даббера: {f0['f0StdHz']:.0f} Гц, "
                                f"оригинал: {orig_f0['f0StdHz']:.0f} Гц."
                            ),
                            "f0StdHz": round(f0["f0StdHz"], 1),
                        })
        return

    device, dtype = get_compute_device()

    # 3A. AST AudioSet (batched on CUDA FP16 / CPU)
    if scan_disfluency:
        emit_progress(58.0, f"Этап 3/4: Пакетный поиск кашля, вздохов и смеха ({device.type.upper()} AST AudioSet)...")
        ast_model = None
        ast_feat = None
        try:
            from transformers import ASTForAudioClassification, ASTFeatureExtractor
            repo_id = "MIT/ast-finetuned-audioset-10-10-0.4593"
            ast_feat = _load_hf_pretrained(ASTFeatureExtractor, repo_id)
            ast_model = _load_hf_pretrained(ASTForAudioClassification, repo_id)
            ast_model.to(device=device, dtype=dtype)
            ast_model.eval()
        except Exception as e:
            emit_log(f"AST AudioSet недоступен: {e}")

        if ast_model is not None:
            BAD_EVENT_MAP = {
                "cough": "Кашель / покашливание",
                "throat clearing": "Прочистка горла",
                "sneeze": "Чихание",
                "snort": "Шмыганье / хмыканье",
                "sigh": "Лишний вздох",
                "gasp": "Резкий вдох",
                "laughter": "Лишний смешок",
                "giggle": "Лишний смешок",
                "chuckle": "Лишний смешок",
            }
            eligible_ast = [
                line for line in lines
                if len(per_line_cache[line["id"]]["dub_audio"]) >= 4000
            ]
            batch_size = 16 if device.type == "cuda" else 4
            candidate_hits = []

            try:
                with torch.inference_mode():
                    for b_start in range(0, len(eligible_ast), batch_size):
                        batch_lines = eligible_ast[b_start:b_start + batch_size]
                        batch_arrays = [per_line_cache[l["id"]]["dub_audio"] for l in batch_lines]
                        try:
                            inputs = ast_feat(batch_arrays, sampling_rate=16000, return_tensors="pt")
                            iv = inputs.input_values.to(device=device, dtype=dtype)
                            probs = torch.softmax(ast_model(iv).logits.float(), dim=-1)
                            top_p, top_i = torch.topk(probs, k=5, dim=-1)
                            top_p_list = top_p.tolist()
                            top_i_list = top_i.tolist()

                            for idx_b, line in enumerate(batch_lines):
                                matched_event = None
                                matched_score = 0.0
                                for score_t, idx_t in zip(top_p_list[idx_b], top_i_list[idx_b]):
                                    label = str(ast_model.config.id2label.get(idx_t, "")).lower()
                                    for key, ru_label in BAD_EVENT_MAP.items():
                                        if key in label and score_t >= event_thresh:
                                            matched_event = (key, ru_label)
                                            matched_score = score_t
                                            break
                                    if matched_event:
                                        break
                                if matched_event:
                                    candidate_hits.append((line, matched_event, matched_score))
                        except Exception as ast_err:
                            emit_log(f"AST batch warning: {ast_err}")

                    # Cross-check flagged emotion events against original vocals in a single mini-batch
                    orig_checks = [
                        (line, ev, sc)
                        for (line, ev, sc) in candidate_hits
                        if cross_check_orig
                        and ev[0] in ("sigh", "gasp", "laughter", "giggle", "chuckle")
                        and len(per_line_cache[line["id"]]["orig_audio"]) > 4000
                    ]
                    orig_skip_ids = set()
                    if orig_checks:
                        for b_start in range(0, len(orig_checks), batch_size):
                            sub = orig_checks[b_start:b_start + batch_size]
                            o_arrays = [per_line_cache[it[0]["id"]]["orig_audio"] for it in sub]
                            try:
                                o_inputs = ast_feat(o_arrays, sampling_rate=16000, return_tensors="pt")
                                o_iv = o_inputs.input_values.to(device=device, dtype=dtype)
                                o_probs = torch.softmax(ast_model(o_iv).logits.float(), dim=-1)
                                o_top_p, o_top_i = torch.topk(o_probs, k=5, dim=-1)
                                for idx_b, (line, _ev, _sc) in enumerate(sub):
                                    orig_has_event = any(
                                        any(k in str(ast_model.config.id2label.get(oi, "")).lower() for k in ("sigh", "gasp", "laugh", "giggle", "chuckle", "cry", "sob"))
                                        and op >= (event_thresh * 0.65)
                                        for op, oi in zip(o_top_p[idx_b].tolist(), o_top_i[idx_b].tolist())
                                    )
                                    if orig_has_event:
                                        orig_skip_ids.add(line["id"])
                            except Exception:
                                pass

                for line, matched_event, matched_score in candidate_hits:
                    lid = line["id"]
                    if lid in orig_skip_ids:
                        continue
                    issues.append({
                        "lineId": lid,
                        "type": "speech_disfluency",
                        "severity": "warning",
                        "title": matched_event[1],
                        "description": f"Детектор посторонних речевых звуков зафиксировал «{matched_event[1]}» (уверенность {matched_score * 100:.0f}%).",
                        "disfluencySubtype": matched_event[0],
                        "disfluencyDetails": f"{matched_event[1]} ({matched_score * 100:.0f}%)",
                    })
            finally:
                release_torch_model(ast_model, ast_feat)

    # 3B. Cross-lingual Emotion & Energy matching (MSP-Dim Arousal/Dominance/Valence, batched)
    if scan_emotion:
        emit_progress(72.0, f"Этап 3/4: Пакетное сравнение эмоций оригинал ↔ даббер ({device.type.upper()} MSP-Dim + F0)...")
        emo_model = None
        emo_proc = None
        try:
            from transformers import Wav2Vec2PreTrainedModel, Wav2Vec2Model, Wav2Vec2Processor
            import torch.nn as nn

            class RegressionHead(nn.Module):
                def __init__(self, config):
                    super().__init__()
                    self.dense = nn.Linear(config.hidden_size, config.hidden_size)
                    self.dropout = nn.Dropout(config.final_dropout)
                    self.out_proj = nn.Linear(config.hidden_size, config.num_labels)

                def forward(self, features, **kwargs):
                    x = self.dropout(features)
                    x = self.dense(x)
                    x = torch.tanh(x)
                    x = self.dropout(x)
                    return self.out_proj(x)

            class EmotionModel(Wav2Vec2PreTrainedModel):
                def __init__(self, config):
                    super().__init__(config)
                    self.config = config
                    self.wav2vec2 = Wav2Vec2Model(config)
                    self.classifier = RegressionHead(config)
                    self.init_weights()

                def forward(self, input_values, attention_mask=None):
                    outputs = self.wav2vec2(input_values, attention_mask=attention_mask)
                    seq = outputs[0]
                    if attention_mask is not None and hasattr(self, "_get_feat_extract_output_lengths"):
                        out_lens = self._get_feat_extract_output_lengths(attention_mask.sum(-1))
                        t_max = seq.shape[1]
                        idx_grid = torch.arange(t_max, device=seq.device).unsqueeze(0)
                        mask = (idx_grid < out_lens.unsqueeze(1)).unsqueeze(-1).to(seq.dtype)
                        denom = mask.sum(dim=1).clamp(min=1.0)
                        hidden = (seq * mask).sum(dim=1) / denom
                    else:
                        hidden = torch.mean(seq, dim=1)
                    logits = self.classifier(hidden)
                    return hidden, logits

            repo_id = "audeering/wav2vec2-large-robust-12-ft-emotion-msp-dim"
            emo_proc = _load_hf_pretrained(Wav2Vec2Processor, repo_id)
            emo_model = _load_hf_pretrained(EmotionModel, repo_id)
            emo_model.to(device=device, dtype=dtype)
            emo_model.eval()
        except Exception as e:
            emit_log(f"MSP-Dim emotion модель недоступна: {e}")
            emo_model = None

        if emo_model is not None:
            def _run_emo_batch(items_with_audio: list):
                scores_out = {}
                if not items_with_audio:
                    return scores_out
                items_sorted = sorted(items_with_audio, key=lambda x: len(x[1]), reverse=True)
                b_size = 12 if device.type == "cuda" else 4
                for b_start in range(0, len(items_sorted), b_size):
                    sub = items_sorted[b_start:b_start + b_size]
                    arrs = [x[1] for x in sub]
                    try:
                        inp = emo_proc(arrs, sampling_rate=16000, return_tensors="pt", padding=True, return_attention_mask=True)
                        iv = inp.input_values.to(device=device, dtype=dtype)
                        am = inp.attention_mask.to(device=device) if hasattr(inp, "attention_mask") and inp.attention_mask is not None else None
                        _, logits = emo_model(iv, attention_mask=am)
                        vals = logits.float().cpu().tolist()
                        for (item_key, _), row in zip(sub, vals):
                            scores_out[item_key] = (float(row[0]), float(row[1]), float(row[2]))
                    except Exception as emo_err:
                        emit_log(f"Emotion batch warning: {emo_err}")
                return scores_out

            try:
                with torch.inference_mode():
                    dub_items = [(l["id"], per_line_cache[l["id"]]["dub_audio"]) for l in lines if len(per_line_cache[l["id"]]["dub_audio"]) >= 4000]
                    orig_items = [(l["id"], per_line_cache[l["id"]]["orig_audio"]) for l in lines if len(per_line_cache[l["id"]]["orig_audio"]) > 4000 and len(per_line_cache[l["id"]]["dub_audio"]) >= 4000]
                    dub_emo = _run_emo_batch(dub_items)
                    orig_emo = _run_emo_batch(orig_items)
            finally:
                release_torch_model(emo_model, emo_proc)

            for line in lines:
                lid = line["id"]
                if lid not in dub_emo:
                    continue
                d_arousal, d_dom, d_val = dub_emo[lid]
                f0 = per_line_cache[lid]["f0"]
                orig_f0 = per_line_cache[lid].get("orig_f0")

                if lid in orig_emo:
                    o_arousal, o_dom, o_val = orig_emo[lid]
                    arousal_delta = abs(d_arousal - o_arousal)
                    dom_delta = abs(d_dom - o_dom)
                    if arousal_delta >= max_arousal_delta or dom_delta >= (max_arousal_delta + 0.08):
                        if d_arousal < o_arousal:
                            desc_hint = "Недоигрывание: энергетика/экспрессия ниже оригинала."
                        else:
                            desc_hint = "Переигрывание / излишний напор по сравнению с оригиналом."
                        issues.append({
                            "lineId": lid,
                            "type": "emotion_mismatch",
                            "severity": "warning" if arousal_delta >= (max_arousal_delta + 0.12) else "info",
                            "title": "Расхождение энергетики/эмоций с оригиналом",
                            "description": (
                                f"{desc_hint} Энергетика (Arousal): даббер {d_arousal:.2f} vs оригинал {o_arousal:.2f} "
                                f"(порог разницы {max_arousal_delta:.2f})."
                            ),
                            "emotionDubberArousal": round(d_arousal, 2),
                            "emotionOrigArousal": round(o_arousal, 2),
                            "emotionDubberValence": round(d_val, 2),
                            "emotionOrigValence": round(o_val, 2),
                            "f0StdHz": round(f0["f0StdHz"], 1),
                        })
                        continue

                if orig_f0 and orig_f0["f0StdHz"] > 22.0 and f0["f0StdHz"] > 1.0:
                    ratio = f0["f0StdHz"] / orig_f0["f0StdHz"]
                    if ratio < max_monotony:
                        issues.append({
                            "lineId": lid,
                            "type": "emotion_mismatch",
                            "severity": "info",
                            "title": "Сухое / монотонное интонирование",
                            "description": (
                                f"Интонационный диапазон F0 в {ratio:.2f}x от оригинала "
                                f"(даббер {f0['f0StdHz']:.0f} Гц, оригинал {orig_f0['f0StdHz']:.0f} Гц)."
                            ),
                            "emotionDubberArousal": round(d_arousal, 2),
                            "f0StdHz": round(f0["f0StdHz"], 1),
                        })


def run_stage4_persona_and_voice_base(lines: list, profiles: list, voice_base_dir: str, settings: dict, profile: str, issues: list, per_line_cache: dict):
    import numpy as np
    import torch

    if profile == "fast_diction" or not bool(settings.get("scanPersonaMismatch", True)):
        return

    device, dtype = get_compute_device()
    emit_progress(86.0, f"Этап 4/4: Проверка возраста, тембра и стабильности голоса ({device.type.upper()} Age/Gender + ECAPA)...")
    min_voice_sim = float(settings.get("personaMinVoiceSimilarity", 0.68))
    max_age_delta = float(settings.get("personaMaxAgeDeltaYears", 14.0))

    profile_map = {}
    for p in (profiles or []):
        cname = (p.get("characterName") or "").strip().lower()
        if cname:
            profile_map[cname] = p

    AGE_GROUP_CENTERS = {
        "child": 9.0,
        "teen": 16.0,
        "young_adult": 25.0,
        "adult": 36.0,
        "mature": 58.0,
    }

    # Load saved ECAPA embeddings from Voice Base v2 profiles
    saved_ecapa = {}
    if voice_base_dir and os.path.isdir(voice_base_dir):
        for fname in os.listdir(voice_base_dir):
            if fname.endswith(".voice.json") or fname.endswith(".json"):
                cname = fname.replace(".voice.json", "").replace(".json", "").strip().lower()
                try:
                    with open(os.path.join(voice_base_dir, fname), "r", encoding="utf-8") as f:
                        data = json.load(f)
                    if isinstance(data, dict) and isinstance(data.get("ecapaEmbedding"), list):
                        saved_ecapa[cname] = data["ecapaEmbedding"]
                except Exception:
                    pass

    # 4A. Age & Gender classification (batched on CUDA FP16 / CPU)
    ag_model = None
    ag_proc = None
    try:
        from transformers import Wav2Vec2PreTrainedModel, Wav2Vec2Model, Wav2Vec2Processor
        import torch.nn as nn

        class AgeGenderHead(nn.Module):
            def __init__(self, config):
                super().__init__()
                self.dense = nn.Linear(config.hidden_size, config.hidden_size)
                self.dropout = nn.Dropout(config.final_dropout)
                self.out_proj = nn.Linear(config.hidden_size, config.num_labels)

            def forward(self, features, **kwargs):
                x = self.dropout(features)
                x = self.dense(x)
                x = torch.tanh(x)
                x = self.dropout(x)
                return self.out_proj(x)

        class AgeGenderModel(Wav2Vec2PreTrainedModel):
            def __init__(self, config):
                super().__init__(config)
                self.config = config
                self.wav2vec2 = Wav2Vec2Model(config)
                self.age = AgeGenderHead(config)
                self.gender = AgeGenderHead(config)
                self.init_weights()

            def forward(self, input_values, attention_mask=None):
                outputs = self.wav2vec2(input_values, attention_mask=attention_mask)
                seq = outputs[0]
                if attention_mask is not None and hasattr(self, "_get_feat_extract_output_lengths"):
                    out_lens = self._get_feat_extract_output_lengths(attention_mask.sum(-1))
                    t_max = seq.shape[1]
                    idx_grid = torch.arange(t_max, device=seq.device).unsqueeze(0)
                    mask = (idx_grid < out_lens.unsqueeze(1)).unsqueeze(-1).to(seq.dtype)
                    denom = mask.sum(dim=1).clamp(min=1.0)
                    hidden = (seq * mask).sum(dim=1) / denom
                else:
                    hidden = torch.mean(seq, dim=1)
                logits_age = self.age(hidden)
                logits_gender = torch.softmax(self.gender(hidden).float(), dim=1)
                return hidden, logits_age, logits_gender

        repo_id = "audeering/wav2vec2-large-robust-24-ft-age-gender"
        ag_proc = _load_hf_pretrained(Wav2Vec2Processor, repo_id)
        ag_model = _load_hf_pretrained(AgeGenderModel, repo_id)
        ag_model.to(device=device, dtype=dtype)
        ag_model.eval()
    except Exception as e:
        emit_log(f"Age/Gender модель недоступна: {e}")
        ag_model = None

    if ag_model is not None:
        eligible_ag = [
            line for line in lines
            if profile_map.get((line.get("character") or "").strip().lower())
            and len(per_line_cache[line["id"]]["dub_audio"]) >= 8000
        ]
        eligible_ag.sort(key=lambda l: len(per_line_cache[l["id"]]["dub_audio"]), reverse=True)
        b_size = 12 if device.type == "cuda" else 4
        ag_results = {}

        try:
            with torch.inference_mode():
                for b_start in range(0, len(eligible_ag), b_size):
                    sub = eligible_ag[b_start:b_start + b_size]
                    arrs = [per_line_cache[l["id"]]["dub_audio"] for l in sub]
                    try:
                        inp = ag_proc(arrs, sampling_rate=16000, return_tensors="pt", padding=True, return_attention_mask=True)
                        iv = inp.input_values.to(device=device, dtype=dtype)
                        am = inp.attention_mask.to(device=device) if hasattr(inp, "attention_mask") and inp.attention_mask is not None else None
                        _, age_logits, gender_probs = ag_model(iv, attention_mask=am)
                        age_vals = age_logits.float().cpu().tolist()
                        gender_vals = gender_probs.float().cpu().tolist()
                        for l_item, a_row, g_row in zip(sub, age_vals, gender_vals):
                            ag_results[l_item["id"]] = (float(a_row[0]), g_row)
                    except Exception as ag_err:
                        emit_log(f"Age/gender batch warning: {ag_err}")
        finally:
            release_torch_model(ag_model, ag_proc)

        g_labels = ["female", "male", "child"]
        for line in eligible_ag:
            lid = line["id"]
            if lid not in ag_results:
                continue
            char_name = (line.get("character") or "").strip().lower()
            p_cfg = profile_map.get(char_name)
            if not p_cfg:
                continue
            f0 = per_line_cache[lid]["f0"]
            raw_age, g_row = ag_results[lid]
            detected_age = max(5.0, min(95.0, raw_age * 100.0))
            g_idx = max(range(len(g_row)), key=lambda idx: g_row[idx]) if g_row else 0
            detected_gender = g_labels[g_idx] if g_idx < len(g_labels) else "unknown"
            detected_gender_conf = float(g_row[g_idx]) if g_row else 0.0

            expected_age_group = p_cfg.get("ageGroup", "any")
            expected_gender = p_cfg.get("expectedGender", "any")
            f0_min = float(p_cfg.get("targetF0MinHz") or 0)
            f0_max = float(p_cfg.get("targetF0MaxHz") or 0)

            persona_reasons = []
            if expected_age_group in AGE_GROUP_CENTERS:
                target_age = AGE_GROUP_CENTERS[expected_age_group]
                if abs(detected_age - target_age) > max_age_delta:
                    persona_reasons.append(f"оценка возраста ~{detected_age:.0f} лет (ожидался профиль {expected_age_group}, ~{target_age:.0f})")

            if expected_gender in ("male", "female") and detected_gender in ("male", "female"):
                if detected_gender != expected_gender and detected_gender_conf >= 0.72:
                    ru_exp = "мужской" if expected_gender == "male" else "женский"
                    ru_det = "мужской" if detected_gender == "male" else "женский"
                    persona_reasons.append(f"тембр ближе к «{ru_det}» вместо «{ru_exp}» ({detected_gender_conf * 100:.0f}%)")

            if f0_min > 0 and f0["f0MedianHz"] > 0 and f0["f0MedianHz"] < f0_min:
                persona_reasons.append(f"F0 слишком низкий ({f0['f0MedianHz']:.0f} Гц < {f0_min:.0f} Гц)")
            elif f0_max > 0 and f0["f0MedianHz"] > 0 and f0["f0MedianHz"] > f0_max:
                persona_reasons.append(f"F0 слишком высокий ({f0['f0MedianHz']:.0f} Гц > {f0_max:.0f} Гц)")

            if persona_reasons:
                issues.append({
                    "lineId": lid,
                    "type": "persona_mismatch",
                    "severity": "info",
                    "title": "Непопадание в возраст / тембр образа персонажа",
                    "description": "; ".join(persona_reasons).capitalize() + ".",
                    "personaExpectedAgeGroup": expected_age_group,
                    "personaDetectedAgeYears": round(detected_age, 1),
                    "personaDetectedGender": detected_gender,
                })

    # 4B. ECAPA Speaker Consistency across episode & vs Voice Base (batched on CUDA/CPU FP32)
    ecapa_cls = None
    try:
        from speechbrain.inference.speaker import EncoderClassifier
        sb_savedir = get_hf_cache_dir().parent / "speechbrain_ecapa"
        run_opts = {"device": str(device)}
        if sb_savedir.exists() and any(sb_savedir.glob("*.ckpt")):
            ecapa_cls = EncoderClassifier.from_hparams(source=str(sb_savedir), savedir=str(sb_savedir), run_opts=run_opts)
        else:
            local_sb_snap = _resolve_local_snapshot_dir("speechbrain/spkrec-ecapa-voxceleb")
            if local_sb_snap:
                sb_savedir.mkdir(parents=True, exist_ok=True)
                shutil.copytree(local_sb_snap, sb_savedir, dirs_exist_ok=True)
                ecapa_cls = EncoderClassifier.from_hparams(source=str(sb_savedir), savedir=str(sb_savedir), run_opts=run_opts)
            else:
                sb_savedir.mkdir(parents=True, exist_ok=True)
                ecapa_cls = EncoderClassifier.from_hparams(
                    source="speechbrain/spkrec-ecapa-voxceleb",
                    savedir=str(sb_savedir),
                    run_opts=run_opts,
                )
    except Exception as e:
        emit_log(f"SpeechBrain ECAPA недоступен: {e}")
        ecapa_cls = None

    if ecapa_cls is not None:
        char_embeddings = {}
        line_embeddings = {}
        eligible_ecapa = [
            line for line in lines
            if len(per_line_cache[line["id"]]["dub_audio"]) >= 8000
            and (line.get("character") or "").strip()
        ]
        eligible_ecapa.sort(key=lambda l: len(per_line_cache[l["id"]]["dub_audio"]), reverse=True)
        ecapa_batch = 16 if device.type == "cuda" else 4

        try:
            with torch.inference_mode():
                for b_start in range(0, len(eligible_ecapa), ecapa_batch):
                    sub = eligible_ecapa[b_start:b_start + ecapa_batch]
                    arrs = [per_line_cache[l["id"]]["dub_audio"] for l in sub]
                    max_len = max(len(a) for a in arrs)
                    batch_tensor = torch.zeros((len(arrs), max_len), dtype=torch.float32, device=device)
                    wav_lens = torch.tensor([len(a) / float(max_len) for a in arrs], dtype=torch.float32, device=device)
                    for row_i, arr in enumerate(arrs):
                        batch_tensor[row_i, :len(arr)] = torch.from_numpy(arr).to(device=device)
                    try:
                        embs = ecapa_cls.encode_batch(batch_tensor, wav_lens).squeeze(1).detach().cpu().numpy()
                        for idx_b, line in enumerate(sub):
                            lid = line["id"]
                            cname = (line.get("character") or "").strip().lower()
                            vec = embs[idx_b].tolist() if embs.ndim > 1 else embs.tolist()
                            line_embeddings[lid] = (cname, vec)
                            char_embeddings.setdefault(cname, []).append(vec)
                    except Exception:
                        # Single-item fallback for this mini-batch
                        for line in sub:
                            lid = line["id"]
                            cname = (line.get("character") or "").strip().lower()
                            dub_audio = per_line_cache[lid]["dub_audio"]
                            try:
                                wt = torch.from_numpy(dub_audio).unsqueeze(0).to(device=device)
                                emb = ecapa_cls.encode_batch(wt).squeeze().detach().cpu().numpy().tolist()
                                line_embeddings[lid] = (cname, emb)
                                char_embeddings.setdefault(cname, []).append(emb)
                            except Exception:
                                pass
        finally:
            release_torch_model(ecapa_cls)

        centroids = {}
        for cname, embs in char_embeddings.items():
            if len(embs) >= 2:
                arr = np.mean(np.array(embs, dtype=np.float32), axis=0)
                centroids[cname] = arr.tolist()

        for line in lines:
            lid = line["id"]
            if lid not in line_embeddings:
                continue
            cname, emb = line_embeddings[lid]
            ref_emb = saved_ecapa.get(cname) or centroids.get(cname)
            if not ref_emb:
                continue
            sim = compute_cosine(emb, ref_emb)
            if sim < min_voice_sim:
                src_label = "базой голосов проекта" if cname in saved_ecapa else "другими репликами роли в серии"
                issues.append({
                    "lineId": lid,
                    "type": "persona_mismatch",
                    "severity": "warning" if cname in saved_ecapa else "info",
                    "title": f"Голос «выпал» из образа ({sim * 100:.0f}%)",
                    "description": f"Сходство тембра с {src_label} составило {sim * 100:.0f}% (минимум {min_voice_sim * 100:.0f}%).",
                    "personaVoiceSimilarity": round(sim, 3),
                })


def cmd_whisper_check(manifest_path: str, result_out_path: str = ""):
    with open(manifest_path, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    lines = manifest.get("lines") or []
    model_size = str(manifest.get("model") or "small")
    language = str(manifest.get("language") or "ru")

    if not lines:
        emit_progress(100.0, "Нет реплик для проверки Whisper.")
        emit_result({"results": [], "device": "none", "model": model_size, "analyzedLines": 0}, result_out_path)
        return

    emit_progress(5.0, "Чтение консолидированных аудиодорожек для Whisper ASR...")
    audio_map = load_line_audio_arrays(lines)
    asr_by_id, device_type = run_whisper_batch_inference(
        lines,
        audio_map,
        whisper_size=model_size,
        language=language,
        progress_start=10.0,
        progress_end=96.0,
    )

    results = []
    for line in lines:
        lid = line["id"]
        expected_text = line.get("text", "")
        asr_item = asr_by_id.get(lid) or {}
        recognized_text = (asr_item.get("text") or "").strip() or expected_text
        results.append({
            "id": lid,
            "lineIndex": line.get("lineIndex"),
            "trackId": line.get("trackId") or line.get("dubberId"),
            "expectedText": expected_text,
            "recognizedText": recognized_text,
            "words": asr_item.get("words") or [],
        })

    emit_progress(100.0, f"Whisper ASR завершён ({len(results)} реплик, устройство: {device_type.upper()}).")
    emit_result(
        {
            "results": results,
            "device": device_type,
            "model": model_size,
            "analyzedLines": len(lines),
        },
        result_out_path,
    )


def cmd_analyze(manifest_path: str, result_out_path: str = ""):
    with open(manifest_path, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    lines = manifest.get("lines") or []
    settings = manifest.get("settings") or {}
    stress_dict = manifest.get("stressDictionary") or []
    profiles = manifest.get("characterProfiles") or []
    voice_base_dir = manifest.get("voiceBaseDir") or ""
    profile = str(settings.get("actingResourceProfile", "full_acting") or "full_acting")

    issues = []
    per_line_cache = {}

    if not lines:
        emit_progress(100.0, "Нет реплик для локального актёрского анализа.")
        emit_result({"issues": [], "analyzedLines": 0}, result_out_path)
        return

    run_stage1_asr_and_diction(lines, settings, profile, issues, per_line_cache)
    run_stage2_stress(lines, stress_dict, settings, issues, per_line_cache)
    run_stage3_events_and_emotion(lines, settings, profile, issues, per_line_cache)
    run_stage4_persona_and_voice_base(lines, profiles, voice_base_dir, settings, profile, issues, per_line_cache)

    emit_progress(100.0, f"Локальный актёрский анализ завершён ({len(issues)} замечаний).")
    emit_result({"issues": issues, "analyzedLines": len(lines)}, result_out_path)


def main():
    parser = argparse.ArgumentParser(description="ADM Local Acting & Diction QA Sidecar")
    parser.add_argument("--mode", required=True, choices=["check_models", "download_models", "analyze", "whisper_check"])
    parser.add_argument("--profile", default="full_acting", choices=["fast_diction", "full_acting"])
    parser.add_argument("--manifest", default="")
    parser.add_argument("--result-out", default="", dest="result_out")
    args, _ = parser.parse_known_args()

    try:
        if args.mode == "check_models":
            cmd_check_models(args.profile)
        elif args.mode == "download_models":
            cmd_download_models(args.profile)
        elif args.mode == "analyze":
            if not args.manifest or not os.path.exists(args.manifest):
                raise FileNotFoundError(f"Manifest file not found: {args.manifest}")
            cmd_analyze(args.manifest, args.result_out)
        elif args.mode == "whisper_check":
            if not args.manifest or not os.path.exists(args.manifest):
                raise FileNotFoundError(f"Manifest file not found: {args.manifest}")
            cmd_whisper_check(args.manifest, args.result_out)
    except Exception as exc:
        traceback.print_exc(file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
