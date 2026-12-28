#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Regression tests for Python ASR, confidence, common, and fetch audit fixes."""

import math
import os
import sys
import unittest

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "asr"))

import asr  # noqa: E402
import asr_npu  # noqa: E402
import common  # noqa: E402
import confidence as C  # noqa: E402
from fetch import bili_format, bilibili, selector  # noqa: E402


class AuditFixesPyTest(unittest.TestCase):
    def test_cuda_stability_compares_token_text_not_enumerate_id(self):
        class FakeStream:
            def __init__(self, toks):
                self.result = type("R", (), {
                    "tokens": toks,
                    "timestamps": [0.1 * i for i in range(len(toks))],
                    "text": "".join(toks),
                })()

            def accept_waveform(self, sr, seg):
                pass

        class FakeRec:
            def __init__(self):
                self.calls = 0

            def create_stream(self):
                self.calls += 1
                # Different words of the EXACT same length as clean!
                return FakeStream([" wrong", " words", " here"])

            def decode_stream(self, stream):
                pass

        clean_per_chunk = [([
            {"id": 0, "frame": 0.0, "text": " hello"},
            {"id": 1, "frame": 0.2, "text": " world"},
            {"id": 2, "frame": 0.4, "text": " now"},
        ], "hello world now")]
        samples = np.zeros(16000, dtype=np.float32)
        res = asr.stability_of(FakeRec(), samples, 16000, [(0.0, 1.0)], clean_per_chunk, tta_runs=1)
        self.assertLess(res["stability"], 0.2, f"Different words of equal length must not score 1.0: {res}")

    def test_words_to_segments_default_params_do_not_crash(self):
        words = [{"word": "Hello.", "start": 0.0, "end": 0.5}]
        samples = np.zeros(16000, dtype=np.float32)
        segs_cuda = asr.words_to_segments(words, samples=samples, sr=16000, stability=None)
        self.assertEqual(len(segs_cuda), 1)
        segs_npu = asr_npu.words_to_segments(words, samples=None, sr=16000)
        self.assertEqual(len(segs_npu), 1)

    def test_confidence_audio_quality_finite_and_large_edit_align_fast(self):
        bad_audio = np.array([0.0, float("nan"), float("inf"), -float("inf")] * 200, dtype=np.float32)
        q = C.audio_quality(bad_audio)
        for v in q.values():
            self.assertTrue(math.isfinite(float(v)), f"Non-finite audio_quality value: {q}")
        self.assertIsNone(C.token_score([float("inf"), float("-inf"), float("nan")]))

        # Large sequence uses fast fallback instead of O(n*m) DP
        a = [f"w{i}" for i in range(700)]
        b = list(a)
        b[350] = "changed"
        pairs = C.edit_align(a, b)
        self.assertGreaterEqual(len(pairs), 699)

        # split_words_inplace tolerates end=None
        wlist = [{"word": "series.ies", "start": 1.0, "end": None}]
        C.split_words_inplace(wlist)
        self.assertEqual(len(wlist), 2)

    def test_clamp_overlap_never_inverts_end_before_start(self):
        segs = [{"start": 0.0, "end": 5.0}, {"start": 2.0, "end": 3.0}]
        common.clamp_overlap(segs)
        self.assertEqual(segs[1]["start"], 5.0)
        self.assertGreaterEqual(segs[1]["end"], segs[1]["start"])

    def test_bilibili_set_part_preserves_fragment_and_replaces_p1(self):
        self.assertEqual(
            bilibili.set_part("https://www.bilibili.com/video/BV1xx#reply", 2),
            "https://www.bilibili.com/video/BV1xx?p=2#reply",
        )
        self.assertEqual(
            bilibili.set_part("https://www.bilibili.com/video/BV1xx?p=1&spm=abc", 3),
            "https://www.bilibili.com/video/BV1xx?spm=abc&p=3",
        )

    def test_selector_numeric_preset_caps_height_and_bili_preserves_codec(self):
        sel_540 = selector.build_format_selector("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "540")
        self.assertNotIn("2160", sel_540)
        self.assertNotIn("4320", sel_540)
        self.assertIn("480", sel_540)

        bili_sel = bili_format.build_video_selector([80], [30280], ["avc"])
        self.assertIn("bestvideo[quality=80][vcodec^=avc1]+bestaudio", bili_sel)


if __name__ == "__main__":
    unittest.main()
