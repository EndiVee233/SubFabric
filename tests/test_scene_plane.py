"""Synthetic tracking regression. Requires OpenCV with the MJPG codec."""
import importlib.util
import tempfile
import unittest
from pathlib import Path


@unittest.skipUnless(importlib.util.find_spec("cv2"), "OpenCV unavailable")
class ScenePlaneTest(unittest.TestCase):
    def test_bidirectional_perspective_and_cut(self):
        import cv2 as cv
        import numpy as np

        source = Path(__file__).resolve().parents[1]/"asr"/"scene_plane.py"
        spec = importlib.util.spec_from_file_location("scene_plane", source)
        plane = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(plane)

        def corners(i):
            return np.float32([[117+i, 100-i*.5], [440+1.4*i, 100+i*.25],
                               [440+i, 260+i*.1], [117+i, 260+i*.2]])

        with tempfile.TemporaryDirectory() as folder:
            file = str(Path(folder)/"motion.avi")
            video = cv.VideoWriter(file, cv.VideoWriter_fourcc(*"MJPG"), 24, (640, 360))
            if not video.isOpened():
                self.skipTest("MJPG unavailable")
            tex = np.random.default_rng(3).integers(50, 230, (160, 320, 3), dtype=np.uint8)
            cv.putText(tex, "TEST", (40, 98), cv.FONT_HERSHEY_SIMPLEX, 2.2, (0, 0, 0), 5)
            src = np.float32([[0, 0], [320, 0], [320, 160], [0, 160]])
            for i in range(48):
                h = cv.getPerspectiveTransform(src, corners(i))
                im = cv.warpPerspective(tex, h, (640, 360))
                if i >= 42:
                    im[:] = 0
                video.write(im)
            video.release()
            wh = np.float32([640, 360])
            r = plane.track(dict(video=file, start=0, end=2, at=1, q=corners(24)/wh))
            self.assertEqual(len(r["keys"]), 41)
            self.assertEqual(r["lost"], [1.75])
            for k in r["keys"]:
                error = np.array(k["q"])*wh-corners(round(k["t"]*24))
                self.assertLess(np.linalg.norm(error, axis=1).max(), 5)


if __name__ == "__main__":
    unittest.main()
