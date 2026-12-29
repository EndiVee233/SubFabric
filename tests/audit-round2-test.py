#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Round 2 audit regression tests for Python workers and Android download SSRF guard."""

import http.client
import http.server
import importlib.util
import json
import os
import sys
import tempfile
import threading
import unittest
import wave

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "asr"))

import asr_dual  # noqa: E402
import asr_perf  # noqa: E402
import mt_nllb  # noqa: E402
import multitalker  # noqa: E402
import vibevoice  # noqa: E402
import whisper_npu  # noqa: E402
import whisperx_asr  # noqa: E402


def _load_android_download():
    spec = importlib.util.spec_from_file_location(
        "android_download_r2", os.path.join(ROOT, "android", "download.py")
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class AuditRound2PyTest(unittest.TestCase):
    def test_whisperx_tail_artifact_and_monotonic_words(self):
        res = {
            "segments": [
                {
                    "start": 0.0,
                    "end": 1.0,
                    "text": "hello world",
                    "words": [
                        {"word": "hello", "start": 0.2, "end": 0.6},
                        {"word": "world", "start": 0.5995, "end": 0.9},
                    ],
                },
                # Tail rounding artifact <= 50ms past duration should be dropped
                {"start": 1.03, "end": 1.2, "text": "ghost", "words": []},
            ]
        }
        segs = whisperx_asr.normalized_segments(res, duration=1.0)
        self.assertEqual(len(segs), 1)
        words = segs[0]["words"]
        self.assertEqual(len(words), 2)
        self.assertGreaterEqual(words[1]["start"], words[0]["end"])
        self.assertGreaterEqual(words[1]["end"], words[1]["start"])

    def test_whisper_npu_end_minus_one_only_last_and_monotonic(self):
        class Chunk:
            def __init__(self, s, e, t):
                self.start_ts = s
                self.end_ts = e
                self.text = t

        with self.assertRaises(ValueError):
            whisper_npu.timed_segments(
                [Chunk(0.0, -1.0, "bad middle"), Chunk(1.0, 2.0, "after")],
                duration=3.0,
            )

        segs = whisper_npu.timed_segments(
            [
                Chunk(0.5, 2.0, "good first"),
                Chunk(1.5, 1.8, "overlap clamped"),
                Chunk(2.2, -1.0, "good last"),
            ],
            duration=3.0,
        )
        texts = [s["text"] for s in segs]
        self.assertIn("good first", texts)
        self.assertIn("good last", texts)
        for i, s in enumerate(segs):
            self.assertEqual(s["id"], i)
            self.assertGreaterEqual(s["end"], s["start"])
            if i > 0:
                self.assertGreaterEqual(s["start"], segs[i - 1]["end"])

    def test_mt_nllb_http_auth_content_type_limits_and_empty_lines(self):
        class FakeTranslator:
            def __init__(self):
                self.device = "cpu"
                self.seen = []

            def translate(self, texts, src="en", tgt="zh", max_new_tokens=256):
                self.seen.append(list(texts))
                return {"texts": [f"T:{t}" if t else "" for t in texts], "ms": 1, "device": self.device}

        fake = FakeTranslator()
        token = "secret-r2-token"
        handler_cls = mt_nllb.make_handler(fake, auth_token=token)
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        try:
            def post(path, body, headers=None):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    conn.request("POST", path, body=body, headers=headers or {})
                    resp = conn.getresponse()
                    return resp.status, resp.read().decode("utf-8")
                finally:
                    conn.close()

            # Missing token → 403
            code, _ = post("/translate", b'{"texts":["a"],"srcLang":"eng_Latn","tgtLang":"zho_Hans"}',
                           {"Content-Type": "application/json"})
            self.assertEqual(code, 403)

            # Wrong Content-Type → 415
            code, _ = post("/translate", b'{"texts":["a"]}',
                           {"Content-Type": "text/plain", "X-SubFabric-Token": token})
            self.assertEqual(code, 415)

            # Too many texts (>1000) → 400
            too_many = json.dumps({"texts": ["x"] * 1001, "srcLang": "eng_Latn", "tgtLang": "zho_Hans"}).encode()
            code, _ = post("/translate", too_many,
                           {"Content-Type": "application/json", "X-SubFabric-Token": token})
            self.assertEqual(code, 400)

            # Valid request succeeds
            payload = json.dumps({"texts": ["hello", "", "world"], "srcLang": "eng_Latn", "tgtLang": "zho_Hans"}).encode()
            code, body = post("/translate", payload,
                              {"Content-Type": "application/json", "X-SubFabric-Token": token})
            self.assertEqual(code, 200)
            data = json.loads(body)
            self.assertEqual(data["texts"], ["T:hello", "", "T:world"])
        finally:
            srv.shutdown()
            srv.server_close()

    def test_asr_dual_plan_slices_validation(self):
        with self.assertRaises(ValueError):
            asr_dual.plan_slices(60.0, 0.0)
        with self.assertRaises(ValueError):
            asr_dual.plan_slices(60.0, 0.5)
        slices = asr_dual.plan_slices(65.0, 30.0)
        self.assertEqual(len(slices), 2)

    def test_asr_perf_plan_budget_validation(self):
        with self.assertRaises(ValueError):
            asr_perf.plan_budget([], 100.0, 100.0)
        with self.assertRaises(ValueError):
            asr_perf.plan_budget([0.0], 100.0, 100.0)
        with self.assertRaises(ValueError):
            asr_perf.plan_budget([float("nan")], 100.0, 100.0)
        budgets = asr_perf.plan_budget([30.0, 60.0], 180.0, 180.0)
        self.assertEqual(len(budgets), 2)

    def test_vibevoice_read_duration_rejects_bad_wav(self):
        with tempfile.TemporaryDirectory() as td:
            bad = os.path.join(td, "bad.wav")
            with open(bad, "wb") as f:
                f.write(b"not a wav")
            with self.assertRaises((wave.Error, EOFError, ValueError)):
                vibevoice.read_duration(bad)

            good = os.path.join(td, "good.wav")
            with wave.open(good, "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(16000)
                w.writeframes(b"\x00\x00" * 16000)
            self.assertAlmostEqual(vibevoice.read_duration(good), 1.0, places=2)

    def test_multitalker_segments_from_seglst_validates_bounds(self):
        segs = multitalker.segments_from_seglst([
            {
                "words": [
                    {"word": "nan", "start": float("nan"), "end": 1.0},
                    {"word": "neg", "start": -1.0, "end": 1.0},
                    {"word": "inv", "start": 2.0, "end": 1.0},
                    {"word": "valid", "start": 0.5, "end": 1.5},
                ]
            },
        ])
        self.assertEqual(len(segs), 1)
        self.assertEqual(segs[0]["text"], "valid")

    def test_android_download_ssrf_blocks_local_when_disallowed(self):
        dl = _load_android_download()
        for bad in [
            "http://127.0.0.1/a.jpg",
            "https://127.0.0.1/a.jpg",
            "https://localhost/a.jpg",
            "https://10.0.0.1/a.jpg",
            "https://169.254.169.254/latest/meta-data/",
            "https://[::1]/a.jpg",
            "https://printer.local/a.jpg",
            "https://intranet.internal/a.jpg",
        ]:
            with self.assertRaises(ValueError, msg=f"must reject {bad}"):
                dl.validate_url(bad, allow_local=False)

        self.assertEqual(
            dl.validate_url("https://example.com/thumb.jpg", allow_local=False),
            "https://example.com/thumb.jpg",
        )


if __name__ == "__main__":
    unittest.main()
