"""Local planar tracking and sparse transparent overlay generation."""
import base64
import bisect
import json
import math
import os
import sys
from pathlib import Path

os.environ["OPENCV_IO_MAX_IMAGE_PIXELS"] = "4194304"
import cv2 as cv
import numpy as np

cv.setNumThreads(2)


def valid(q):
    return (np.isfinite(q).all() and cv.isContourConvex(q)
            and cv.contourArea(q, oriented=True) > 16)


def advance(old, new, quad):
    mask = np.zeros_like(old)
    cv.fillConvexPoly(mask, np.int32(quad), 255)
    p = cv.goodFeaturesToTrack(old, 180, .008, 4, mask=mask)
    if p is None or len(p) < 8:
        return None
    q, ok, _ = cv.calcOpticalFlowPyrLK(old, new, p, None)
    back, rev, _ = cv.calcOpticalFlowPyrLK(new, old, q, None)
    keep = (ok & rev).ravel().astype(bool) & (np.linalg.norm(back-p, axis=2).ravel() < 1.5)
    if keep.sum() < max(8, len(p)*.35):
        return None
    h, good = cv.findHomography(p[keep], q[keep], cv.RANSAC, 2.5)
    if h is None or good.sum() < 8 or good.mean() < .6:
        return None
    support = cv.convexHull(p[keep][good.ravel() == 1])
    if cv.contourArea(support) < cv.contourArea(quad)*.04:
        return None
    nxt = cv.perspectiveTransform(quad[None], h)[0]
    if not valid(nxt) or not .55 < cv.contourArea(nxt)/cv.contourArea(quad) < 1.8:
        return None
    if (nxt < 0).any() or (nxt >= new.shape[::-1]).any():
        return None
    return nxt


def track(d):
    cap = cv.VideoCapture(d["video"])
    fps = cap.get(cv.CAP_PROP_FPS)
    if not cap.isOpened() or not 0 < fps <= 240:
        raise ValueError("video")
    start, end, ref = d["start"], d["end"], d["at"]
    keys, lost = [], []
    # Decode forward in short batches even when stepping backwards.
    def read(i, count):
        cap.set(cv.CAP_PROP_POS_FRAMES, i)
        batch = []
        for j in range(i, i+count):
            ok, im = cap.read()
            if not ok:
                break
            if im.shape[1] > 1280:
                im = cv.resize(im, (1280, round(1280*im.shape[0]/im.shape[1])))
            batch.append((j, cv.cvtColor(im, cv.COLOR_BGR2GRAY)))
        return batch

    i = int(ref*fps + .00001)
    origin = read(i, 1)[0][1]
    scale = np.float32(origin.shape[::-1])
    for step, bound in [(-1, math.ceil(start*fps)), (1, math.ceil(end*fps)-1)]:
        prev, quad, pos = origin, np.float32(d["q"])*scale, i+step
        while step*(bound-pos) >= 0:
            count = min(24, abs(bound-pos)+1)
            batch = read(pos if step > 0 else pos-count+1, count)
            if len(batch) != count:
                lost.append(pos/fps)
                break
            for j, frame in batch[::step]:
                quad = advance(prev, frame, quad)
                if quad is None:
                    lost.append(j/fps)
                    break
                keys.append(dict(t=j/fps, q=(quad/scale).round(7).tolist(), auto=True))
                prev = frame
            if quad is None:
                break
            pos += step*count
    cap.release()
    return dict(keys=sorted(keys, key=lambda k: k["t"]), lost=lost, fps=fps)


def corners(keys, t):
    i = bisect.bisect_left(keys, t, key=lambda k: k["t"])
    a, b = keys[max(0, i-1)], keys[min(i, len(keys)-1)]
    r = (t-a["t"])/(b["t"]-a["t"]) if b["t"] > a["t"] else 0
    return np.float32(a["q"])*(1-r)+np.float32(b["q"])*r


def render(d):
    w, h, fps = d["width"], d["height"], d["fps"] or 30
    if not (0 < w*h <= 33554432 and 0 < fps <= 240):
        raise ValueError("resolution")
    folder = Path(d["folder"])
    times = {0}
    scenes = d["scenes"]
    for s in scenes:
        a, b = s["start"], s["end"]
        times.update([round(a*1000), round(b*1000)])
        if len(s["keys"]) > 1:
            if (b-a)*fps > 18000:
                raise ValueError("too many frames")
            times.update(math.floor(i*1000/fps) for i in range(math.ceil(a*fps), math.ceil(b*fps)))
        if len(times) > 18000:
            raise ValueError("too many frames")
        raw = base64.b64decode(s["texture"].split(",", 1)[1], validate=True)
        tex = cv.imdecode(np.frombuffer(raw, np.uint8), cv.IMREAD_COLOR)
        if tex is None:
            raise ValueError("texture")
        s["img"] = cv.cvtColor(tex, cv.COLOR_BGR2BGRA)
        if sum(v["img"].nbytes for v in scenes if "img" in v) > 256*1024**2:
            raise ValueError("overlay size")
    times = sorted(times)
    rows = ["ffconcat version 1.0"]
    total = 0
    for n, ms in enumerate(times):
        frame = np.zeros((h, w, 4), np.uint8)
        for s in scenes:
            if not round(s["start"]*1000) <= ms < round(s["end"]*1000):
                continue
            tex = s["img"]
            th, tw = tex.shape[:2]
            q = corners(s["keys"], ms/1000)*np.float32([w, h])
            if not valid(q):
                raise ValueError("quad")
            x, y, rw, rh = cv.boundingRect(q)
            src = np.float32([[0, 0], [tw, 0], [tw, th], [0, th]])
            mat = cv.getPerspectiveTransform(src, q-np.float32([x, y]))
            cv.warpPerspective(tex, mat, (min(w-x, rw), min(h-y, rh)),
                               dst=frame[y:y+rh, x:x+rw], flags=cv.INTER_NEAREST,
                               borderMode=cv.BORDER_TRANSPARENT)
        name = f"plane-{n}.png"
        png = cv.imencode(".png", frame, [cv.IMWRITE_PNG_COMPRESSION, 1])[1]
        total += len(png)
        if total > 2*1024**3:
            raise ValueError("overlay size")
        (folder/name).write_bytes(png.tobytes())
        rows.extend(["file "+name, "option framerate 1000"])
        if n+1 < len(times):
            rows.append(f"duration {(times[n+1]-ms)/1000:.3f}")
    (folder/"plane.ffconcat").write_text("\n".join(rows)+"\n", encoding="ascii")
    return {"frames": len(times)}


if __name__ == "__main__":
    request = json.loads(sys.stdin.buffer.read())
    print(json.dumps(track(request) if request["mode"] == "track" else render(request)))
