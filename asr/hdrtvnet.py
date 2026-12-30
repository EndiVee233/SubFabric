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
    cuda = {'cudnn_conv_algo_search': 'HEURISTIC',
            'arena_extend_strategy': 'kSameAsRequested',
            'cudnn_conv_use_max_workspace': '0'}
    limit = int(os.environ.get('SUBFABRIC_HDR_CUDA_ARENA_MIB', '0'))
    if limit > 0:
        cuda['gpu_mem_limit'] = limit * 1024 * 1024
    providers = [('CUDAExecutionProvider', cuda)]
    session = ort.InferenceSession(model_path, sess_options=options, providers=providers)
    session.disable_fallback()
    if session.get_providers()[0] != 'CUDAExecutionProvider':
        raise RuntimeError('CUDA unavailable. Check NVIDIA driver, CUDA 12 and cuDNN 9')
    return session


def frames(buffer):
    view = memoryview(buffer)
    while True:
        pos = 0
        while pos < len(view):
            count = sys.stdin.buffer.readinto(view[pos:])
            if not count:
                if pos:
                    raise ValueError('Incomplete SDR frame')
                return
            pos += count
        yield
        sys.stdout.buffer.write(view)
        sys.stdout.buffer.flush()


def main():
    model_path, device, width, height, cube, *args = sys.argv[1:]
    w, h = int(width), int(height)
    if args:
        if device != 'CUDA' or cube != '-' or args not in (['stripe'], ['lut'], ['lut-fast']):
            raise ValueError('Invalid CUDA mode')
        root = Path(__file__).resolve().parent
        sys.path[:0] = [str(root / 'runtime-hdr-cuda'), str(root)]
        with redirect_stdout(sys.stderr):
            try:
                from hdrtvnet_cuda import CudaMapper
            except ImportError as exc:
                raise RuntimeError(f'HDRTVNet++ needs CUDA PyTorch and onnx: {exc}') from exc
            mapper = CudaMapper(model_path, args[0], h, w)
        buffer = bytearray(w * h * 6)
        planes = np.frombuffer(buffer, '<u2').reshape(3, h, w)
        for _ in frames(buffer):
            with redirect_stdout(sys.stderr):
                mapper.process(planes)
        return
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
    buffer = bytearray(w * h * 6)
    gbr = np.frombuffer(buffer, '<u2').reshape(3, h, w)
    rgb = np.empty((1, 3, h + ph, w + pw), dtype=np.float32)
    scratch = np.empty((h, w), dtype=np.float32)
    finite = np.empty((h, w), dtype=bool)
    for _ in frames(buffer):
        for dst, src in enumerate((2, 0, 1)):
            np.divide(gbr[src], 65535, out=rgb[0, dst, :h, :w], dtype=np.float32)
        if pw:
            rgb[:, :, :h, w:] = rgb[:, :, :h, w-1:w]
        if ph:
            rgb[:, :, h:] = rgb[:, :, h-1:h]
        if session is not None:
            result = session.run(None, {input_name: rgb})[0]
        else:
            result = req.infer([rgb], share_inputs=True, share_outputs=True)[0]
        for dst, src in enumerate((1, 2, 0)):
            plane = result[0, src, :h, :w]
            if not np.isfinite(plane, out=finite).all():
                raise ValueError('Invalid model output')
            np.clip(plane, 0, 1, out=scratch)
            scratch *= 65535
            scratch += 0.5
            np.copyto(gbr[dst], scratch, casting='unsafe')
        del plane, result


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(str(exc)[:700], file=sys.stderr)
        sys.exit(1)
