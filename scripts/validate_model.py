#!/usr/bin/env python3
"""
CI helper for downloading HuggingFace snapshot repositories cleanly and running
deep structural / format validation on AI model weights before publishing to the
GitHub ai-models-mirror release.
"""

import argparse
import hashlib
import json
import os
import shutil
import struct
import sys
import tarfile
import zipfile
from pathlib import Path


ERROR_PREFIXES = (
    b"<!doctype",
    b"<html",
    b"<head",
    b"<body",
    b"<?xml",
    b"version https://git-lfs.github.com/spec/v1",
    b"entry not found",
    b"404: not found",
    b"repository not found",
    b"invalid username or password",
)


def check_no_error_payload(path: Path, allow_text: bool = False):
    with open(path, "rb") as f:
        head = f.read(512)
    trimmed = head.lstrip().lower()
    for prefix in ERROR_PREFIXES:
        if trimmed.startswith(prefix):
            raise ValueError(f"{path.name}: error/pointer text payload detected ({prefix.decode('ascii', 'ignore')})")
    if not allow_text and trimmed.startswith(b"{"):
        try:
            obj = json.loads(head.decode("utf-8", errors="ignore"))
            if isinstance(obj, dict) and ("error" in obj or "message" in obj):
                raise ValueError(f"{path.name}: JSON error payload detected: {obj.get('error') or obj.get('message')}")
        except ValueError:
            raise
        except Exception:
            if b'"error"' in trimmed or b'"message"' in trimmed:
                raise ValueError(f"{path.name}: probable JSON error response")


def validate_safetensors(path: Path):
    size = path.stat().st_size
    if size < 16:
        raise ValueError(f"{path.name}: safetensors file too small ({size} bytes)")
    with open(path, "rb") as f:
        header_len = struct.unpack("<Q", f.read(8))[0]
        if header_len < 2 or header_len > 100_000_000 or 8 + header_len > size:
            raise ValueError(f"{path.name}: invalid safetensors header length {header_len} (size={size})")
        header = json.loads(f.read(header_len).decode("utf-8"))
    if not isinstance(header, dict):
        raise ValueError(f"{path.name}: safetensors header is not JSON object")
    payload_size = size - 8 - header_len
    tensor_count = 0
    max_end = 0
    for k, meta in header.items():
        if k == "__metadata__":
            continue
        if isinstance(meta, dict) and isinstance(meta.get("data_offsets"), list) and len(meta["data_offsets"]) == 2:
            tensor_count += 1
            max_end = max(max_end, int(meta["data_offsets"][1]))
    if tensor_count == 0:
        raise ValueError(f"{path.name}: safetensors contains 0 tensors")
    if max_end > payload_size:
        raise ValueError(f"{path.name}: truncated safetensors ({payload_size} < {max_end})")


def validate_torch_checkpoint(path: Path):
    with open(path, "rb") as f:
        magic = f.read(4)
    if len(magic) < 4:
        raise ValueError(f"{path.name}: checkpoint too small")
    if magic[:2] == b"PK":
        with zipfile.ZipFile(path, "r") as zf:
            bad = zf.testzip()
            if bad is not None:
                raise ValueError(f"{path.name}: corrupted ZIP entry inside PyTorch archive: {bad}")
            names = zf.namelist()
            if not names:
                raise ValueError(f"{path.name}: empty PyTorch ZIP archive")
        return
    if magic[0] == 0x80 and 2 <= magic[1] <= 6:
        return
    raise ValueError(f"{path.name}: unrecognized PyTorch checkpoint header {magic.hex()}")


def validate_onnx(path: Path):
    with open(path, "rb") as f:
        head = f.read(8)
    if len(head) < 8:
        raise ValueError(f"{path.name}: ONNX file too small")
    tag = head[0]
    if (tag & 0x07) > 5 or (tag >> 3) == 0:
        raise ValueError(f"{path.name}: invalid ONNX protobuf header 0x{tag:02x}")
    try:
        import onnx
        onnx.load_model(str(path), load_external_data=False)
    except ImportError:
        pass


def validate_ggml(path: Path):
    with open(path, "rb") as f:
        magic = f.read(4)
    valid = {b"lmgg", b"fmgg", b"tjgg", b"algg", b"ggml", b"ggmf", b"ggjt", b"ggla", b"GGUF", b"FUGG"}
    if magic not in valid:
        raise ValueError(f"{path.name}: invalid GGML/GGUF header {magic!r}")


def validate_file(path: Path, fmt: str, min_bytes: int):
    if not path.is_file():
        raise ValueError(f"Missing file: {path}")
    size = path.stat().st_size
    if size < min_bytes:
        raise ValueError(f"{path.name}: size {size} < minBytes {min_bytes}")
    allow_text = fmt in ("yaml", "yml", "json")
    check_no_error_payload(path, allow_text=allow_text)

    if fmt == "safetensors":
        validate_safetensors(path)
    elif fmt in ("pth", "pt", "ckpt", "torch_zip_or_pickle"):
        validate_torch_checkpoint(path)
    elif fmt == "onnx":
        validate_onnx(path)
    elif fmt == "onnx_or_torch":
        try:
            validate_onnx(path)
        except Exception:
            validate_torch_checkpoint(path)
    elif fmt == "ggml":
        validate_ggml(path)
    elif fmt in ("yaml", "yml"):
        text = path.read_text(encoding="utf-8")
        if ":" not in text:
            raise ValueError(f"{path.name}: invalid YAML")
    elif fmt == "json":
        json.loads(path.read_text(encoding="utf-8"))
    elif fmt == "tar_gz":
        with tarfile.open(path, "r:gz") as tf:
            members = tf.getmembers()
            if not members:
                raise ValueError(f"{path.name}: empty tar.gz archive")
            for m in members:
                if m.name.startswith("/") or ".." in Path(m.name).parts:
                    raise ValueError(f"{path.name}: unsafe member path {m.name}")
    elif fmt == "gzip":
        import gzip
        with open(path, "rb") as f:
            h = f.read(2)
        if len(h) < 2 or h != b"\x1f\x8b":
            raise ValueError(f"{path.name}: not a valid gzip file (missing 1f 8b magic bytes)")
        with gzip.open(path, "rb") as gz:
            gz.read(65536)


def validate_dir(dir_path: Path, required_files: list, weight_exts: list):
    if not dir_path.is_dir():
        raise ValueError(f"Directory does not exist: {dir_path}")
    all_files = [p for p in dir_path.rglob("*") if p.is_file()]
    if not all_files:
        raise ValueError(f"Directory is empty: {dir_path}")

    rel_map = {str(p.relative_to(dir_path)).replace("\\", "/"): p for p in all_files}
    for req in required_files:
        matched = rel_map.get(req) or next((p for rel, p in rel_map.items() if rel.endswith("/" + req)), None)
        if not matched or matched.stat().st_size < 2:
            raise ValueError(f"Missing required file in snapshot: {req}")
        if req.endswith(".json"):
            json.loads(matched.read_text(encoding="utf-8"))

    if weight_exts:
        weight_files = [
            p for p in all_files
            if any(p.name.lower().endswith(ext.lower()) for ext in weight_exts) and p.stat().st_size > 10_000
        ]
        if not weight_files:
            raise ValueError(f"No valid weight files found matching extensions {weight_exts}")
        for wf in weight_files:
            lower = wf.name.lower()
            if lower.endswith(".safetensors"):
                validate_safetensors(wf)
            elif lower.endswith(".onnx"):
                validate_onnx(wf)
            elif lower.endswith((".ckpt", ".pt", ".pth")):
                validate_torch_checkpoint(wf)
            elif lower.endswith(".nemo"):
                if tarfile.is_tarfile(wf):
                    with tarfile.open(wf, "r:*") as tf:
                        if not tf.getmembers():
                            raise ValueError(f"{wf.name}: empty NeMo archive")
                elif zipfile.is_zipfile(wf):
                    with zipfile.ZipFile(wf, "r") as zf:
                        if not zf.namelist():
                            raise ValueError(f"{wf.name}: empty NeMo zip archive")
                else:
                    raise ValueError(f"{wf.name}: unrecognized NeMo archive format")
            elif lower.endswith(".bin"):
                check_no_error_payload(wf, allow_text=False)
            else:
                check_no_error_payload(wf, allow_text=False)


def fetch_hf_repo(repo_id: str, dest_dir: Path, allow_patterns: list, ignore_patterns: list):
    from huggingface_hub import snapshot_download

    dest_dir.mkdir(parents=True, exist_ok=True)
    kwargs = {
        "repo_id": repo_id,
        "local_dir": str(dest_dir),
    }
    if allow_patterns:
        kwargs["allow_patterns"] = allow_patterns
    if ignore_patterns:
        kwargs["ignore_patterns"] = ignore_patterns

    hf_token = os.environ.get("HF_TOKEN") or None
    if hf_token:
        kwargs["token"] = hf_token

    snapshot_download(**kwargs)

    # Remove internal huggingface_hub download metadata directory so archive stays clean and deterministic
    meta_cache = dest_dir / ".cache"
    if meta_cache.exists():
        shutil.rmtree(meta_cache, ignore_errors=True)
    for p in list(dest_dir.rglob(".gitattributes")) + list(dest_dir.rglob(".gitignore")):
        if p.is_file():
            try:
                p.unlink()
            except Exception:
                pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--fetch-hf", help="HuggingFace repo_id to snapshot_download")
    parser.add_argument("--dest-dir", help="Destination directory for HF fetch or dir validation")
    parser.add_argument("--allow-patterns-json", default="[]")
    parser.add_argument("--ignore-patterns-json", default="[]")
    parser.add_argument("--validate-file", help="Path to single file or tar.gz archive to validate")
    parser.add_argument("--validate-dir", help="Path to extracted/fetched directory to validate")
    parser.add_argument("--format", default="binary")
    parser.add_argument("--min-bytes", type=int, default=1024)
    parser.add_argument("--required-files-json", default="[]")
    parser.add_argument("--weight-exts-json", default="[]")
    args = parser.parse_args()

    if args.fetch_hf:
        if not args.dest_dir:
            raise ValueError("--dest-dir required with --fetch-hf")
        allow_p = json.loads(args.allow_patterns_json)
        ignore_p = json.loads(args.ignore_patterns_json)
        fetch_hf_repo(args.fetch_hf, Path(args.dest_dir), allow_p, ignore_p)

    if args.validate_dir:
        req_files = json.loads(args.required_files_json)
        w_exts = json.loads(args.weight_exts_json)
        validate_dir(Path(args.validate_dir), req_files, w_exts)
        print(f"[VALIDATE DIR OK] {args.validate_dir}")

    if args.validate_file:
        validate_file(Path(args.validate_file), args.format, args.min_bytes)
        print(f"[VALIDATE FILE OK] {args.validate_file} ({Path(args.validate_file).stat().st_size} bytes)")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"[VALIDATION ERROR] {exc}", file=sys.stderr)
        sys.exit(1)
