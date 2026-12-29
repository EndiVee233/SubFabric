#!/usr/bin/env python3
"""Whisper large-v2 speech recognition with OpenVINO GenAI on Intel NPU."""

import argparse
import json
import math
import os
import sys
import threading
import time
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import watch_parent

try:
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def emit(kind, message, **fields):
    try:
        print(json.dumps({"type": kind, "msg": message, **fields}, ensure_ascii=False),
              file=sys.stderr, flush=True)
    except Exception:
        pass


def read_audio(path, np):
    with wave.open(str(path), "rb") as audio:
        if (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) != (16000, 1, 2):
            raise ValueError("Whisper NPU 需要 16 kHz 单声道 PCM16 WAV")
        pcm = audio.readframes(audio.getnframes())
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
    samples *= 1 / 32768
    return samples


def timed_segments(chunks, duration):
    non_empty = []
    for chunk in chunks:
        text = str(getattr(chunk, "text", "") or "").strip()
        if text:
            non_empty.append((chunk, text))
    segments = []
    prev_end = 0.0
    last_idx = len(non_empty) - 1
    for idx, (chunk, text) in enumerate(non_empty):
        start, end = float(chunk.start_ts), float(chunk.end_ts)
        if not math.isfinite(start) or start < 0:
            raise ValueError("Whisper NPU 返回无效的字幕起始时间")
        if start >= duration:
            if start <= duration + 0.05:
                continue
            raise ValueError("Whisper NPU 返回无效的字幕起始时间")
        if end == -1:
            if idx != last_idx:
                raise ValueError("Whisper NPU 非末尾分片缺少结束时间")
            end = duration  # The final phrase may have no closing timestamp.
        if not math.isfinite(end) or end <= start:
            raise ValueError("Whisper NPU 返回无效的字幕结束时间")
        start = max(prev_end, round(start, 3))
        end = round(min(end, duration), 3)
        if end > start:
            segments.append({"id": len(segments), "start": start, "end": end, "text": text, "words": []})
            prev_end = end
    return segments


def run(args):
    import numpy as np
    import openvino as ov
    import openvino_genai as genai

    core = ov.Core()
    if not any(name == "NPU" or name.startswith("NPU.") for name in core.available_devices):
        raise RuntimeError("OpenVINO 未检测到 Intel NPU，请检查 Intel AI Boost 驱动")
    device_name = core.get_property("NPU", "FULL_DEVICE_NAME")
    if args.probe:
        print(json.dumps({"device": "NPU", "name": device_name,
                          "openvino": ov.__version__, "genai": genai.__version__}, ensure_ascii=False))
        return

    emit("progress", "正在加载 Whisper large-v2 INT8 并编译 NPU 模型…", pct=5)
    properties = {}
    if str(core.get_property("NPU", "DEVICE_ARCHITECTURE")) == "3720":
        # On this generation, the driver rejects the monolithic large-v2 graphs.
        # Fold repeating blocks and restrict execution to the NPU.
        properties.update(NPU_USE_NPUW="YES", NPUW_ONLINE_PIPELINE="REP",
                          NPUW_FOLD="YES", NPUW_FUNCALL_FOR_ALL="YES", NPUW_DEVICES="NPU")
    if args.cache_dir:
        Path(args.cache_dir).mkdir(parents=True, exist_ok=True)
        properties["CACHE_DIR"] = str(Path(args.cache_dir).resolve())
    t0 = time.perf_counter()
    pipeline = genai.WhisperPipeline(args.model, "NPU", **properties)
    emit("log", f"Whisper large-v2 已加载：{device_name}（NPU），耗时 {time.perf_counter()-t0:.2f} 秒")

    samples = read_audio(args.audio, np)
    duration = len(samples) / 16000
    if not duration:
        raise ValueError("音频为空")
    opts = {"task": "transcribe", "return_timestamps": True}
    if args.language != "auto":
        opts["language"] = args.language
    emit("progress", f"Intel NPU 转写中（{duration:.1f} 秒音频）…", pct=20)
    t0 = time.perf_counter()
    result = pipeline.generate(samples, **opts)
    segments = timed_segments(result.chunks or [], duration)
    if not segments and any(text.strip() for text in result.texts):
        raise ValueError("Whisper NPU 输出了文本但没有有效的句级时间戳")
    elapsed = time.perf_counter() - t0
    payload = {"segments": segments, "duration": duration, "device": "NPU",
               "inferenceSeconds": round(elapsed, 3)}
    out = Path(args.out)
    temporary = out.with_suffix(out.suffix + ".tmp")
    try:
        temporary.write_text(json.dumps(payload, ensure_ascii=False, allow_nan=False), encoding="utf-8")
        os.replace(temporary, out)
    except Exception:
        try:
            temporary.unlink()
        except OSError:
            pass
        raise
    emit("progress", f"NPU 识别完成：{len(segments)} 段，推理 {elapsed:.2f} 秒", pct=100)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--provider", choices=["npu"], default="npu")
    parser.add_argument("--probe", action="store_true")
    parser.add_argument("--model")
    parser.add_argument("--audio")
    parser.add_argument("--out")
    parser.add_argument("--language", default="en")
    parser.add_argument("--cache-dir")
    args = parser.parse_args()
    if not args.probe and not all((args.model, args.audio, args.out)):
        parser.error("--model, --audio and --out are required")
    os.environ["SUBFABRIC_PARENT_WATCH"] = "1"
    watch_parent()

    def deadline():
        emit("error", "Whisper NPU 运行超过两小时，任务已停止")
        os._exit(1)

    timer = threading.Timer(7200, deadline)
    timer.daemon = True
    timer.start()
    try:
        run(args)
    except Exception as error:
        detail = str(error)
        if "ZE_RESULT_ERROR_INVALID_NATIVE_BINARY" in detail:
            detail = "Intel NPU 拒绝执行编译后的 Whisper 模型，请检查当前设备、驱动与 OpenVINO 的兼容性。\n" + detail
        emit("error", detail)
        return 1
    finally:
        timer.cancel()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
