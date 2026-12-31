"""Exercise the actual local OCR and clean plate models on synthetic video."""
import importlib.util
from pathlib import Path
import tempfile
import unittest


@unittest.skipUnless(all(importlib.util.find_spec(x) for x in
                         ("cv2", "rapidocr_onnxruntime", "onnxruntime")), "scene AI environment unavailable")
class TestSceneAI(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        script = Path(__file__).resolve().parents[1]/"asr"/"scene_ai.py"
        spec = importlib.util.spec_from_file_location("scene_ai", script)
        cls.ai = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.ai)

    def test_merge_and_split(self):
        ai = self.ai
        q = [[.1, .2], [.5, .2], [.5, .3], [.1, .3]]
        hits = [("ABC", .95, q)]
        items = []
        live = ai.append_hits(items, [], hits, 0, .5)
        live = ai.append_hits(items, live, hits, .5, 1)
        live = ai.append_hits(items, live, [], 1, 1.5)
        ai.append_hits(items, live, hits, 1.5, 2)
        self.assertEqual([(i["start"], i["end"]) for i in items], [(0, 1), (1.5, 2)])

    def test_selection_and_removal(self):
        ai = self.ai
        cv, np = ai.cv, ai.np
        with tempfile.TemporaryDirectory() as folder:
            path = str(Path(folder)/"text.avi")
            writer = cv.VideoWriter(path, cv.VideoWriter_fourcc(*"MJPG"), 24, (640, 360))
            if not writer.isOpened():
                self.skipTest("MJPG unavailable")
            for i in range(48):
                frame = np.full((360, 640, 3), 196, np.uint8)
                cv.putText(frame, "KEEP OUT", (100+i, 155), cv.FONT_HERSHEY_SIMPLEX, 1.35, (0, 0, 0), 3)
                cv.putText(frame, "IGNORE", (80, 320), cv.FONT_HERSHEY_SIMPLEX, 1.35, (0, 0, 0), 3)
                writer.write(frame)
            writer.release()
            cap = cv.VideoCapture(path)
            try:
                items = ai.scan(cap, dict(start=.5, end=1.5, step=.5, region=[0, 0, 1, .65]), 24)["items"]
                self.assertEqual(len(items), 1)
                row = items[0]
                self.assertIn("KEEP", row["sourceText"].upper())
                self.assertEqual((row["start"], row["end"]), (.5, 1.5))
                self.assertAlmostEqual(row["keys"][-1]["t"], 35/24)
                if not ai.MODEL.is_file():
                    self.skipTest("LaMa weights unavailable")
                k = row["keys"][0]
                result = ai.erase(cap, {"targets": [dict(at=k["t"], q=k["q"])]}, 24)
                blob = ai.base64.b64decode(result["images"][0].split(",")[1])
                patch = cv.imdecode(np.frombuffer(blob, np.uint8), cv.IMREAD_GRAYSCALE)
                self.assertLess(float((patch < 90).mean()), .01)
                self.assertLess(abs(float(patch.mean())-196), 25)
            finally:
                cap.release()


if __name__ == "__main__":
    unittest.main()
