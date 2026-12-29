"""OpenVINO HDRTVNet++ worker. stdout is reserved for planar PQ frames."""
import sys
from pathlib import Path

import numpy as np
import openvino as ov


def main():
    model_path, device, width, height, cube = sys.argv[1:]
    core = ov.Core()
    if device == 'AUTO':
        device = 'GPU' if 'GPU' in core.available_devices else 'CPU'
    model = core.read_model(model_path)
    w, h = int(width), int(height)
    if cube != '-':
        edge = 65
        model.reshape([1, 3, edge, edge * edge])
        net = core.compile_model(model, 'CPU', {'INFERENCE_PRECISION_HINT': 'f32'})
        grid = np.indices([edge] * 3, dtype='f')[::-1].reshape(1, 3, edge, -1)
        result = net([np.ascontiguousarray(grid) / (edge - 1)])[0]
        np.savetxt(Path(cube), result.reshape(3, -1).T.clip(0, 1),
                   header='LUT_3D_SIZE 65', comments='', fmt='%.8f')
        return

    # Align the encoder/decoder stages without changing the output dimensions.
    pw, ph = (-w) % 8, (-h) % 8
    model.reshape([1, 3, h + ph, w + pw])
    req = core.compile_model(model, device, {'PERFORMANCE_HINT': 'LATENCY'}).create_infer_request()
    size = w * h * 6
    while True:
        frame = sys.stdin.buffer.read(size)
        if not frame:
            break
        if len(frame) != size:
            raise ValueError('Incomplete SDR frame')
        gbr = np.frombuffer(frame, '<u2').reshape(3, h, w)
        rgb = gbr[[2, 0, 1]].astype(np.float32) / 65535
        if pw or ph:
            rgb = np.pad(rgb, ((0, 0), (0, ph), (0, pw)), mode='edge')
        result = req.infer([rgb[None]], share_inputs=True, share_outputs=True)[0]
        if not np.isfinite(result).all():
            raise ValueError('Invalid model output')
        for channel in (1, 2, 0):
            plane = result[0, channel, :h, :w]
            sys.stdout.buffer.write((np.clip(plane, 0, 1) * 65535 + 0.5).astype('<u2').tobytes())
        sys.stdout.buffer.flush()


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(str(exc)[:700], file=sys.stderr)
        sys.exit(1)
