"""Validate bounded sharding without requiring Torch, model weights or a GPU."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "asr"))
from qwen_align import _shard_checkpoint


def write_checkpoint(path, body, tensor_offsets):
    header = {"__metadata__": {"format": "pt"}}
    for key, start, end in tensor_offsets:
        header[key] = {"dtype": "U8", "shape": [end - start], "data_offsets": [start, end]}
    raw = json.dumps(header).encode()
    path.write_bytes(len(raw).to_bytes(8, "little") + raw + body)


class QwenShardTest(unittest.TestCase):
    def test_exact_tensors_and_oversized_tensor(self):
        with tempfile.TemporaryDirectory() as root:
            out = Path(root)
            checkpoint = out / "input.safetensors"
            write_checkpoint(checkpoint, b"abcdefghijkl", [("a", 0, 2), ("b", 2, 10), ("c", 10, 12)])
            _shard_checkpoint(checkpoint, out, target_bytes=5)
            index = json.loads((out / "model.safetensors.index.json").read_text())
            self.assertEqual(index["metadata"]["total_size"], 12)
            self.assertEqual(len(set(index["weight_map"].values())), 3)
            for name, expected in [("a", b"ab"), ("b", b"cdefghij"), ("c", b"kl")]:
                shard = (out / index["weight_map"][name]).read_bytes()
                header_len = int.from_bytes(shard[:8], "little")
                header = json.loads(shard[8:8 + header_len])
                self.assertEqual(header["__metadata__"]["format"], "pt")
                self.assertEqual(header[name]["data_offsets"], [0, len(expected)])
                self.assertEqual(shard[8 + header_len:], expected)

    def test_reject_truncated_weights(self):
        with tempfile.TemporaryDirectory() as root:
            out = Path(root)
            checkpoint = out / "input.safetensors"
            write_checkpoint(checkpoint, b"ab", [("a", 0, 4)])
            with self.assertRaisesRegex(ValueError, "offsets"):
                _shard_checkpoint(checkpoint, out)
            self.assertFalse((out / "model.safetensors.index.json").exists())


if __name__ == "__main__":
    unittest.main()
