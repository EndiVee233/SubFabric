"""Offline text spotting and LaMa clean plates for SubFabric."""
import base64
import json
import math
import sys
import time
import unicodedata
from pathlib import Path

import cv2 as cv
import numpy as np

cv.setNumThreads(2)
MODEL = Path(sys.prefix) / "lama.onnx"


def progress(value):
    print(json.dumps({"progress": round(value, 4)}), flush=True)


def normalized(text):
    return "".join(unicodedata.normalize("NFKC", text).casefold().split())


def bounds(q):
    return np.r_[q.min(axis=0), q.max(axis=0)]


def overlap(a, b):
    inter = np.prod(np.maximum(0, np.minimum(a[2:], b[2:])-np.maximum(a[:2], b[:2])))
    return inter / max(1e-9, np.prod(a[2:]-a[:2])+np.prod(b[2:]-b[:2])-inter)


def append_hits(items, active, hits, t, end):
    # One-to-one spatial association. Identical words on different lines
    # stay separate, and a missing observation closes the interval.
    remaining = list(active)
    now = []
    for text, score, quad in hits:
        q = np.float32(quad)
        key = normalized(text)
        rect = bounds(q)
        choices = [(overlap(rect, bounds(np.float32(row["keys"][-1]["q"]))), i)
                   for i, row in enumerate(remaining) if normalized(row["sourceText"]) == key]
        match, idx = max(choices, default=(0, 0))
        if match >= .32:
            row = remaining.pop(idx)
        else:
            row = dict(start=t, sourceText=text, score=0, keys=[])
            items.append(row)
        if score > row["score"]:
            row.update(score=round(float(score), 4), at=t)
        row["end"] = end
        row["keys"].append(dict(t=t, q=quad, auto=True))
        now.append(row)
    return now


def detect(engine, frame, region):
    height, width = frame.shape[:2]
    l, top, r, bot = np.rint(np.array(region)*[width, height, width, height]).astype(int)
    crop = frame[top:bot, l:r]
    if min(crop.shape[:2]) < 12:
        raise ValueError("tiny region")
    scale = min(1, 1440/max(crop.shape[:2]))
    if scale < 1:
        crop = cv.resize(crop, None, fx=scale, fy=scale, interpolation=cv.INTER_AREA)
    hits, _ = engine(crop, use_cls=False)
    for pts, text, score in hits or []:
        if not text.strip() or score < .55:
            continue
        q = np.float32(pts)/scale
        # Grow along local axes for borders and antialiasing.
        dx, dy = q[1]-q[0], q[3]-q[0]
        pad = max(3, .14*np.linalg.norm(dy))
        dx *= pad/max(1, np.linalg.norm(dx))
        dy *= pad/max(1, np.linalg.norm(dy))
        q += np.array([-dx-dy, dx-dy, dx+dy, -dx+dy])
        q = np.clip(q, [0, 0], [r-l, bot-top])
        q = np.float32((q+[l, top])/[width, height])
        if cv.isContourConvex(q) and cv.contourArea(q, oriented=True) > 2e-6:
            yield text.strip(), float(score), q.astype(float).round(7).tolist()


def scan(cap, d, fps):
    from rapidocr_onnxruntime import RapidOCR

    engine = RapidOCR(intra_op_num_threads=3, inter_op_num_threads=1)
    a, b, step = d["start"], d["end"], d["step"]
    start = int(a*fps+1e-6)
    cap.set(cv.CAP_PROP_POS_FRAMES, start)
    pos, active, items = start, [], []
    prev, previous_hits = None, []
    reported = 0
    # Anchor the last displayed frame as well. Otherwise the last sampling
    # interval freezes in place even when the text continues moving.
    step = max(step, 1/fps)
    samples = [a+i*step for i in range(math.ceil((b-a)/step)) if a+i*step < b]
    last = math.ceil(b*fps-1e-6)-1
    if last > int(samples[-1]*fps+1e-6):
        samples.append(last/fps)
    for i, t in enumerate(samples):
        target = int(t*fps+1e-6)
        if target < pos:
            continue
        while pos < target:
            if not cap.grab():
                raise ValueError("decode")
            pos += 1
        ok, frame = cap.read()
        if not ok:
            if i and b-t <= 1/fps+.00001:
                for row in active:
                    row["end"] = b
                break
            raise ValueError("decode")
        pos += 1
        thumb = cv.resize(cv.cvtColor(frame, cv.COLOR_BGR2GRAY), (384, 216), interpolation=cv.INTER_AREA)
        if prev is None or cv.norm(thumb, prev, cv.NORM_INF) > 8:
            previous_hits = list(detect(engine, frame, d["region"]))
            prev = thumb
        end = samples[i+1] if i+1 < len(samples) else b
        active = append_hits(items, active, previous_hits, t, end)
        if time.monotonic()-reported > .5:
            progress((t-a)/(b-a))
            reported = time.monotonic()
    for row in items:
        keys = row["keys"]
        q = np.array([k["q"] for k in keys])
        if len(keys) > 1 and np.ptp(q, axis=0).max() < .001:
            row["keys"] = [max(keys, key=lambda k: k["t"] == row["at"])]
    return {"items": items, "start": a, "end": b, "step": step}


def load_model():
    import onnxruntime as ort
    if not MODEL.is_file():
        raise FileNotFoundError("missing lama")
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 4
    opts.inter_op_num_threads = 1
    return ort.InferenceSession(str(MODEL), opts, providers=["CPUExecutionProvider"])


def clean_plate(frame, points, model):
    h, w = frame.shape[:2]
    q = np.float32(points)*[w, h]
    x, y, r, b = bounds(q).astype(int)
    side = max(64, math.ceil(max(r-x, b-y)*1.7))
    left, top = (x+r-side)//2, (y+b-side)//2
    # A square context around the selected text, with reflected borders.
    factor = 512/side
    transform = np.float32([[factor, 0, -left*factor], [0, factor, -top*factor]])
    crop = cv.warpAffine(frame, transform, (512, 512), borderMode=cv.BORDER_REFLECT_101)
    quad = np.float32((q-[left, top])*factor)
    mask = np.zeros((512, 512), np.float32)
    cv.fillConvexPoly(mask, np.int32(np.round(quad)), 1)
    mask = cv.dilate(mask, np.ones((5, 5), np.uint8))
    rgb = cv.cvtColor(crop, cv.COLOR_BGR2RGB).astype(np.float32)/255
    out = model.run(None, {"image": rgb.transpose(2, 0, 1)[None], "mask": mask[None, None]})[0]
    clean = np.clip(out[0].transpose(1, 2, 0), 0, 255).astype(np.uint8)
    width, height = [min(1536, max(8, round(np.linalg.norm(q[j]-q[0])))) for j in (1, 3)]
    dest = np.float32([[0, 0], [width, 0], [width, height], [0, height]])
    patch = cv.warpPerspective(cv.cvtColor(clean, cv.COLOR_RGB2BGR),
                               cv.getPerspectiveTransform(quad, dest), (width, height))
    encoded = cv.imencode(".png", patch)[1]
    return "data:image/png;base64,"+base64.b64encode(encoded).decode("ascii")


def erase(cap, d, fps):
    model = load_model()
    images, size = [], 0
    for i, target in enumerate(d["targets"]):
        cap.set(cv.CAP_PROP_POS_FRAMES, int(target["at"]*fps+1e-6))
        ok, frame = cap.read()
        if not ok:
            raise ValueError("decode")
        image = clean_plate(frame, target["q"], model)
        size += len(image)
        if size > 11*1024**2:
            raise ValueError("result limit")
        images.append(image)
        progress((i+1)/len(d["targets"]))
    return {"images": images}


def main(d):
    cap = cv.VideoCapture(d["video"])
    try:
        fps = cap.get(cv.CAP_PROP_FPS)
        if not cap.isOpened() or not 0 < fps <= 240:
            raise ValueError("decode")
        result = scan(cap, d, fps) if d["mode"] == "scan" else erase(cap, d, fps)
        print(json.dumps({"result": result}, separators=(",", ":")), flush=True)
    finally:
        cap.release()


if __name__ == "__main__":
    main(json.loads(sys.stdin.buffer.read()))
