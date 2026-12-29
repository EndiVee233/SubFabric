"""OpenVINO / CUDA HDRTVNet++ worker. stdout is reserved for planar PQ frames."""
import os
import sys
from contextlib import redirect_stdout
from pathlib import Path

import numpy as np

def cuda_session(model_path):
    # Keep the GPU wheel separate from the ASR runtime's Python packages.
    packages = Path(__file__).resolve().parent / 'runtime-hdr-cuda'
    sys.path.insert(0, str(packages))
    lib = Path(sys.executable).parent / 'Lib/site-packages/torch/lib'
    if os.name == 'nt' and lib.is_dir():
        os.environ['PATH'] = str(lib) + os.pathsep + os.environ['PATH']

    import onnxruntime as ort

    options = ort.SessionOptions()
    options.log_severity_level = 4
    providers = [('CUDAExecutionProvider', {'cudnn_conv_algo_search': 'HEURISTIC'})]
    session = ort.InferenceSession(model_path, sess_options=options, providers=providers)
    session.disable_fallback()
    if session.get_providers()[0] != 'CUDAExecutionProvider':
        raise RuntimeError('CUDA unavailable. Check NVIDIA driver, CUDA 12 and cuDNN 9')
    return session


def main():
    model_path, device, width, height, cube = sys.argv[1:]
    session = None
    if device in ('AUTO_CUDA', 'CUDA'):
        try:
            # ORT may print provider diagnostics to stdout, which carries video.
            with redirect_stdout(sys.stderr):
                session = cuda_session(model_path)
            input_name = session.get_inputs()[0].name
            print('HDRTVNet++ CUDAExecutionProvider', file=sys.stderr, flush=True)
        except Exception:
            if device == 'CUDA':
                raise
            device = 'AUTO'
            session = None

    if session is None:
        import openvino as ov

        core = ov.Core()
        model = core.read_model(model_path)
    if device == 'AUTO':
        device = 'GPU' if any(d.split('.')[0] == 'GPU' for d in core.available_devices) else 'CPU'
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
    if session is None:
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
        if session is not None:
            result = session.run(None, {input_name: rgb[None]})[0]
        else:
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
