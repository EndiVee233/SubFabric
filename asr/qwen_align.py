#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Qwen3-ForcedAligner batch worker for Python 3.10+ / CUDA.

The caller supplies a manifest:
  {
    "audio": "D:/path/audio.wav",
    "language": "English",
    "items": [{"id": 0, "start": 12.3, "end": 15.8, "text": "known transcript"}]
  }

Output:
  {"items": [{"id": 0, "words": [{"word": "...", "start": 12.4, "end": 12.8}]}]}

The audio is read a block at a time and the aligner is loaded once per job.
"""
import argparse
import json
import math
import os
import shutil
import tempfile
import sys
import time
from pathlib import Path

try:
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

# 嵌入式 Python（asr/runtime-python）的 ._pth 不会把脚本目录加入 sys.path，
# 直接运行 qwen_align.py 时 `from common import ...` 会 ModuleNotFoundError。
# 显式补上脚本目录，保证源码运行和安装版都可用。
sys.path.insert(0, str(Path(__file__).resolve().parent))

from common import watch_parent

def progress(pct, msg):
    try:
        sys.stderr.write(json.dumps(
            {"type": "progress", "pct": max(0, min(100, int(pct))), "msg": str(msg)},
            ensure_ascii=False) + "\n")
        sys.stderr.flush()
    except Exception:
        pass


def _shard_checkpoint(source, output, target_bytes=128 * 1024**2):
    """Copy a safetensors checkpoint without mapping or reading the entire file."""
    with source.open("rb") as weights:
        header_size = int.from_bytes(weights.read(8), "little")
        if not 0 < header_size <= 100_000_000:
            raise ValueError("Invalid safetensors header size")
        header = json.loads(weights.read(header_size))
        metadata = header.pop("__metadata__", {"format": "pt"})
        data_start = weights.tell()
        data_size = os.fstat(weights.fileno()).st_size - data_start
        ordered = sorted(header.items(), key=lambda entry: entry[1]["data_offsets"])
        groups, group, offset = [], [], 0
        for name, tensor in ordered:
            begin, end = tensor["data_offsets"]
            if begin != offset or end < begin or end > data_size:
                raise ValueError("Invalid safetensors tensor offsets")
            if group and end - group[0][1]["data_offsets"][0] > target_bytes:
                groups.append(group)
                group = []
            group.append((name, tensor))
            offset = end
        if offset != data_size or not group:
            raise ValueError("Incomplete safetensors data")
        groups.append(group)

        mapping = {}
        for idx, group in enumerate(groups, 1):
            filename = f"model-{idx:05d}-of-{len(groups):05d}.safetensors"
            base = group[0][1]["data_offsets"][0]
            shard_header = {"__metadata__": metadata}
            for name, tensor in group:
                begin, end = tensor["data_offsets"]
                shard_header[name] = {**tensor, "data_offsets": [begin - base, end - base]}
                mapping[name] = filename
            header_bytes = json.dumps(shard_header, separators=(",", ":")).encode("utf-8")
            header_bytes += b" " * (-len(header_bytes) % 8)
            remaining = group[-1][1]["data_offsets"][1] - base
            weights.seek(data_start + base)
            with (output / filename).open("wb") as shard:
                shard.write(len(header_bytes).to_bytes(8, "little"))
                shard.write(header_bytes)
                while remaining:
                    block = weights.read(min(4 * 1024**2, remaining))
                    if not block:
                        raise ValueError("Truncated safetensors data")
                    shard.write(block)
                    remaining -= len(block)

    (output / "model.safetensors.index.json").write_text(
        json.dumps({"metadata": {"total_size": data_size}, "weight_map": mapping}),
        encoding="utf-8",
    )


def load_aligner(model_class, model_dir, dtype, report, scratch=None):
    """Use standard small checkpoint shards to avoid the Windows whole-file mapping."""
    options = {"dtype": dtype, "device_map": "cuda", "local_files_only": True}
    model_dir = Path(model_dir)
    checkpoint = model_dir / "model.safetensors"
    try:
        if os.name != "nt" or not checkpoint.is_file():
            return model_class.from_pretrained(model_dir, **options)
        report(2, "Windows 低内存模式：分片读取对齐模型权重…")
        with tempfile.TemporaryDirectory(prefix="qwen-align-weights-", dir=scratch) as tmp:
            staging = Path(tmp)
            shutil.copyfile(model_dir / "config.json", staging / "config.json")
            _shard_checkpoint(checkpoint, staging)
            return model_class.from_pretrained(staging, **options)
    except OSError as exc:
        if (getattr(exc, "winerror", None) == 1455
                or "os error 1455" in str(exc).lower() or "winerror 1455" in str(exc).lower()):
            raise SystemExit("Windows 提交内存不足（1455）。已使用分片加载模式。请释放内存或增大系统页面文件后重试。") from None
        raise

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True, help="Qwen3-ForcedAligner model directory")
    ap.add_argument("--manifest", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    watch_parent()

    # 重导入（torch/transformers 约 5s）放到 watch_parent 之后：父进程在加载模型期间
    # 退出时，看护线程也能尽早发现，不留下长时间孤儿。
    import numpy as np
    try:
        import soundfile as sf
    except ModuleNotFoundError:
        # 安装流程漏装过 soundfile（2026-11-04）：给出可执行的提示，别只甩 traceback。
        raise SystemExit(
            "缺少 soundfile：Qwen 对齐要用它读取音频。"
            "到「设置 → 模型与配置」的 Qwen 卡片重新点「安装运行时」即可补上。")
    import torch
    from transformers import AutoModelForTokenClassification, AutoProcessor

    if not torch.cuda.is_available():
        raise SystemExit("CUDA is not available; Qwen aligner is CUDA-only here")

    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    audio_path = manifest["audio"]
    language = manifest.get("language") or "English"
    items = manifest.get("items") or []
    t0 = time.time()
    processor = AutoProcessor.from_pretrained(args.model, local_files_only=True)
    model = load_aligner(AutoModelForTokenClassification, args.model, torch.bfloat16, progress, Path(args.manifest).parent)
    model.eval()
    load_sec = round(time.time() - t0, 3)
    print(f"loaded in {load_sec}s", file=sys.stderr, flush=True)
    progress(3, f"模型已加载，开始对齐 {len(items)} 段…")

    out = {"loadSec": load_sec, "items": []}
    total = max(1, len(items))
    with sf.SoundFile(audio_path) as audio:
        sr = audio.samplerate
        for idx, item in enumerate(items):
            ident = item.get("id")
            try:
                raw_start = float(item.get("start") or 0.0)
                raw_end = float(item.get("end") or 0.0)
                if not (math.isfinite(raw_start) and math.isfinite(raw_end)):
                    raise ValueError("non-finite audio range")
                start = max(0.0, raw_start)
                end = min(audio.frames / sr, raw_end)
                if not (end > start):
                    raise ValueError("invalid audio range")
                text = str(item.get("text") or "").strip()
                if not text:
                    raise ValueError("empty transcript")
                a = int(round(start * sr))
                b = int(round(end * sr))
                audio.seek(a)
                chunk = audio.read(b - a, dtype="float32", always_2d=False)
                if chunk.ndim > 1:
                    chunk = chunk.mean(axis=1)
                chunk = np.ascontiguousarray(chunk)
                if chunk.size < int(sr * 0.05):
                    raise ValueError("audio slice too short")
                inputs, word_lists = processor.prepare_forced_aligner_inputs(
                    audio=chunk, transcript=text, language=language,
                )
                inputs = inputs.to("cuda", torch.bfloat16)
                with torch.inference_mode():
                    logits = model(**inputs).logits
                stamps = processor.decode_forced_alignment(
                    logits=logits, input_ids=inputs["input_ids"], word_lists=word_lists,
                    timestamp_token_id=model.config.timestamp_token_id,
                )[0]
                words = []
                for w in stamps:
                    word = str(w.get("text") or w.get("word") or "").strip()
                    if not word:
                        continue
                    words.append({
                        "word": word,
                        "start": round(start + float(w.get("start_time") or 0.0), 3),
                        "end": round(start + float(w.get("end_time") or 0.0), 3),
                    })
                out["items"].append({"id": ident, "words": words})
            except Exception as exc:  # one bad block must not kill the batch
                out["items"].append({"id": ident, "words": [], "error": str(exc)[:300]})
            progress(3 + int((idx + 1) / total * 96), f"对齐 {idx + 1}/{len(items)} 段…")

    out_path = Path(args.out)
    tmp_path = out_path.with_name(out_path.name + f".{os.getpid()}.tmp")
    try:
        tmp_path.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp_path, out_path)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
    progress(100, "对齐完成")


if __name__ == "__main__":
    main()
