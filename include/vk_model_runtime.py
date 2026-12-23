"""Model/engine helpers shared by the engine builder and VapourSynth scripts.

The build dialog builds one engine per model, normally with a dynamic shape
profile. Scripts only load that engine; they never build one.
No third-party Python adapters or native plugins are downloaded by this module.
"""
import ctypes
from contextlib import contextmanager
import errno
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import time

SCHEMA = 1
ADAPTER = 'rgb-window-v1'
# Bump when learned build fallbacks become incompatible with this adapter.
ENGINE_ABI = 1
_IDENTITY = None


def _same_file(stream, path):
    """Whether the open lock file is still the one at `path` (a finished build removes it)."""
    try: return os.path.samestat(os.fstat(stream.fileno()), os.stat(path))
    except OSError: return False


@contextmanager
def engine_build_lock(engine, timeout=1800):
    """Serialize builds of one engine across processes; the OS releases locks on exit.

    The lock file is removed when the build ends, so none is left beside the
    engine. A process that was waiting on the removed file sees that it is no
    longer the one at the path and takes the lock again on the current one
    (POSIX); Windows refuses to remove a file another process has open, so
    there it stays until the last build that had it open ends.
    """
    lock_path = str(engine) + '.prepare.lock'
    deadline = time.monotonic() + timeout
    waiting = False
    while True:
        stream = open(lock_path, 'a+b')
        try:
            stream.seek(0, 2)
            if stream.tell() == 0: stream.write(b'\0'); stream.flush()
            while True:
                try:
                    stream.seek(0)
                    if os.name == 'nt':
                        import msvcrt
                        msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                    else:
                        import fcntl
                        fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except OSError as error:
                    if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK): raise
                    if not waiting:
                        print('[vk-cache] Waiting for another process to prepare ' + Path(engine).name, file=sys.stderr, flush=True)
                        waiting = True
                    if time.monotonic() >= deadline: raise RuntimeError('Timed out waiting for model preparation. Check the other preview/build task.') from error
                    time.sleep(0.1)
        except BaseException:
            stream.close()
            raise
        if os.name == 'nt' or _same_file(stream, lock_path): break
        # The build that held it finished and removed the file: lock the new one.
        stream.close()
    try: yield
    finally:
        try:
            if os.name != 'nt':
                # Removed while still held, so a waiter on this file finds it gone.
                try: os.remove(lock_path)
                except OSError: pass
            stream.seek(0)
            if os.name == 'nt': msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else: fcntl.flock(stream, fcntl.LOCK_UN)
        finally:
            stream.close()
            if os.name == 'nt':
                # Fails while another build has the file open; that one removes it.
                try: os.remove(lock_path)
                except OSError: pass


def temporal_window(clip, frames):
    if not isinstance(frames, int) or frames < 1 or frames % 2 == 0:
        raise RuntimeError('Centered temporal windows require a positive odd frame count.')
    result = []
    for offset in range(-(frames // 2), frames // 2 + 1):
        if offset < 0:
            count = min(-offset, clip.num_frames)
            shifted = clip[0] * count if count == clip.num_frames else clip[0] * count + clip[:-count]
        elif offset > 0:
            count = min(offset, clip.num_frames)
            shifted = clip[-1] * count if count == clip.num_frames else clip[count:] + clip[-1] * count
        else: shifted = clip
        result.append(shifted)
    return result


def digest(file):
    value = hashlib.sha256()
    with open(file, 'rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def inspect_bindings(source):
    """Resolve exported symbols without rewriting the source model/weights."""
    import onnx
    model = onnx.load(str(source), load_external_data=False)
    def bindings(graph):
        initializers = {tensor.name for tensor in graph.initializer}
        def binding(item):
            value = item.type.tensor_type
            return {'name': item.name, 'dtype': int(value.elem_type),
                    'shape': [int(d.dim_value) if d.HasField('dim_value') else d.dim_param or None for d in value.shape.dim]}
        return ([binding(item) for item in graph.input if item.name not in initializers],
                [binding(item) for item in graph.output])
    ins, outs = bindings(model.graph)
    if any(len(item['shape']) == 4 and not isinstance(item['shape'][1], int) for item in ins + outs):
        try:
            inferred = onnx.shape_inference.infer_shapes(model, check_type=True, strict_mode=False, data_prop=True)
            ins, outs = bindings(inferred.graph)
        except Exception as error:
            raise RuntimeError('Could not resolve ONNX tensor channels using shape inference: ' + str(error)) from error
    return model, ins, outs


def file_stamp(file):
    stat = Path(file).stat()
    return [stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_ino, stat.st_dev]


def cached_digest(file):
    """Reuse integrity checks only while the engine's filesystem identity is unchanged."""
    cache = Path(str(file) + '.vk-integrity.json')
    before = file_stamp(file)
    try:
        saved = json.loads(cache.read_text())
        if saved.get('stamp') == before and isinstance(saved.get('sha256'), str) and len(saved['sha256']) == 64:
            return saved['sha256']
    except (OSError, ValueError, TypeError, AttributeError): pass
    value = digest(file)
    if file_stamp(file) == before:
        stage = Path(str(cache) + '.' + str(os.getpid()) + '.tmp')
        try:
            stage.write_text(json.dumps({'stamp': before, 'sha256': value}))
            os.replace(stage, cache)
        except OSError: pass
        finally:
            try: stage.unlink(missing_ok=True)
            except OSError: pass
    return value


def graph_contract(source):
    import onnx
    model, ins, outs = inspect_bindings(source)
    if len(ins) != 1 or len(outs) != 1 or any(len(item['shape']) != 4 for item in ins + outs):
        raise RuntimeError('This model needs a dedicated tensor-layout adapter; automatic RGB setup supports one NCHW input and output.')
    channels = ins[0]['shape'][1]
    if not isinstance(channels, int):
        raise RuntimeError(f"Input {ins[0]['name']!r} channel dimension is unresolved after ONNX shape inference: {channels!r}. Re-export with a fixed RGB channel count or use a dedicated adapter.")
    if channels < 3 or channels % 3 or (channels // 3) % 2 == 0:
        raise RuntimeError(f"Unsupported RGB temporal layout: input {ins[0]['name']!r} has shape {ins[0]['shape']}. Use an image model or an odd channel-packed RGB window.")
    output_channels = outs[0]['shape'][1]
    if output_channels != 3:
        reason = 'unresolved after ONNX shape inference' if not isinstance(output_channels, int) else 'incompatible with RGB'
        raise RuntimeError(f"Output {outs[0]['name']!r} channel dimension is {reason}: {output_channels!r}; shape {outs[0]['shape']}. The RGB adapter requires three output channels.")
    if any(item['dtype'] not in (1, 10, 16) for item in ins + outs):
        raise RuntimeError('The RGB adapter supports FP32/FP16/BF16 image tensors only.')
    external = set()
    def tensor_files(tensor):
        for item in tensor.external_data:
            if item.key == 'location': external.add(item.value)
    def visit(graph):
        for tensor in graph.initializer: tensor_files(tensor)
        for sparse in graph.sparse_initializer: tensor_files(sparse.values)
        for node in graph.node:
            for attr in node.attribute:
                if attr.type == onnx.AttributeProto.TENSOR: tensor_files(attr.t)
                for tensor in attr.tensors: tensor_files(tensor)
                if attr.type == onnx.AttributeProto.GRAPH: visit(attr.g)
                for child in attr.graphs: visit(child)
    visit(model.graph)
    root = Path(source).resolve().parent
    files = [{'path': str(Path(source).resolve()), 'sha256': digest(source)}]
    for relative in sorted(external):
        file = (root / relative).resolve()
        if not relative or Path(relative).is_absolute() or root not in file.parents or not file.is_file():
            raise RuntimeError('Missing or invalid external weights: ' + relative)
        files.append({'path': str(file), 'sha256': digest(file)})
    metadata_path = Path(str(source) + '.contract.json')
    metadata = json.loads(metadata_path.read_text()) if metadata_path.exists() else {}
    multiple = metadata.get('spatialMultiple', 1)
    if not isinstance(multiple, int) or not 1 <= multiple <= 256: raise RuntimeError('Invalid model spatial multiple.')
    return {'schema': SCHEMA, 'adapter': ADAPTER, 'descriptor': metadata, 'spatialMultiple': multiple, 'inputs': ins, 'outputs': outs, 'files': files,
            'weightTypes': sorted(set(int(t.data_type) for t in model.graph.initializer))}


def runtime_identity():
    global _IDENTITY
    if _IDENTITY is not None: return _IDENTITY
    import tensorrt as trt
    import vapoursynth as vs
    driver = ctypes.CDLL('nvcuda.dll' if os.name == 'nt' else 'libcuda.so.1')
    def checked(code):
        if code: raise RuntimeError('CUDA device inspection failed: ' + str(code))
    checked(driver.cuInit(0))
    device = ctypes.c_int()
    # CUDA_VISIBLE_DEVICES remaps either numeric or UUID masks to visible
    # ordinals. No current context is required for cuDeviceGet.
    checked(driver.cuDeviceGet(ctypes.byref(device), 0))
    uuid = (ctypes.c_ubyte * 16)()
    checked(driver.cuDeviceGetUuid(ctypes.byref(uuid), device))
    version = ctypes.c_int(); checked(driver.cuDriverGetVersion(ctypes.byref(version)))
    import importlib.metadata
    packages = {}
    for package in ('nvidia-modelopt', 'onnx', 'onnxscript', 'onnx_graphsurgeon', 'onnxruntime'):
        try: packages[package] = importlib.metadata.version(package)
        except importlib.metadata.PackageNotFoundError: packages[package] = 'unavailable'
    plugin = vs.core.trt.Version()
    plugin = {str(k): v.decode(errors='replace') if isinstance(v, bytes) else str(v) for k, v in plugin.items()}
    if plugin.get('path') and Path(plugin['path']).is_file():
        plugin['binarySha256'] = cached_digest(plugin['path'])
    _IDENTITY = {'platform': platform.system(), 'machine': platform.machine(), 'tensorrt': trt.__version__,
                 'gpu': bytes(uuid).hex(), 'cudaDriver': version.value, 'plugin': plugin,
                 'adapter': ADAPTER, 'engineAbi': ENGINE_ABI, 'helper': digest(__file__), 'packages': packages}
    return _IDENTITY


def engine_details(engine_path):
    import tensorrt as trt
    logger = trt.Logger(trt.Logger.ERROR)
    trt.init_libnvinfer_plugins(logger, '')
    runtime = trt.Runtime(logger)
    with open(engine_path, 'rb') as stream: engine = runtime.deserialize_cuda_engine(stream.read())
    if engine is None: raise RuntimeError('TensorRT could not deserialize the built engine with the installed runtime.')
    inputs, outputs = [], []
    for i in range(engine.num_io_tensors):
        name = engine.get_tensor_name(i)
        item = {'name': name, 'shape': list(engine.get_tensor_shape(name)), 'dtype': str(engine.get_tensor_dtype(name))}
        if engine.get_tensor_mode(name) == trt.TensorIOMode.INPUT:
            item['profiles'] = [[list(shape) for shape in engine.get_tensor_profile_shape(name, p)] for p in range(engine.num_optimization_profiles)] if any(n < 0 for n in item['shape']) else []
            inputs.append(item)
        else: outputs.append(item)
    return {'inputs': inputs, 'outputs': outputs}


def fixed_size(binding):
    """[channels, height, width] of a static engine's input, or None for a dynamic one."""
    shape = binding['shape']
    if len(shape) != 4: return None
    if all(n > 0 for n in shape): return list(shape[1:])
    profiles = binding.get('profiles') or []
    if len(profiles) == 1 and profiles[0][0] == profiles[0][2]: return list(profiles[0][0][1:])
    return None


def tiles(binding, shape):
    """A static engine and a larger input: vs-mlrt's TensorRT plugin cuts the
    input into tiles of the engine's size and puts the output back together
    (how a Modulus step padding 720x540 to 768x576 ran on a 720x540 engine
    before 2.2, when nothing checked sizes first)."""
    fixed = fixed_size(binding)
    return fixed is not None and len(shape) == 4 and fixed[0] == shape[1] and shape[2] >= fixed[1] and shape[3] >= fixed[2]


def tile_options(binding, shape):
    """vs-mlrt's tiling for a static engine and a larger input: tiles of the
    engine's size, overlapping by 16 pixels, whose edges are dropped. Without
    the overlap the tiles meet in a visible seam (measured: a column and a row
    up to 0.39 off on a real frame; with 16 pixels, at most 0.009)."""
    if binding is None or covers(binding, shape) or not tiles(binding, shape): return {}
    _, height, width = fixed_size(binding)
    return {'tilesize': [width, height], 'overlap': [min(16, width // 4), min(16, height // 4)]}


def covers(binding, shape):
    if len(binding['shape']) != len(shape): return False
    if all(n > 0 for n in binding['shape']): return binding['shape'] == shape
    return any(all(low <= value <= high for low, value, high in zip(profile[0], shape, profile[2])) for profile in binding.get('profiles', []))


def raw_model(clips, engine_path, streams, details, **tiling):
    import vapoursynth as vs
    data_type = details['inputs'][0]['dtype'].lower()
    if data_type not in ('datatype.float', 'datatype.half', 'float32', 'float16'):
        raise RuntimeError('The engine I/O type is unsupported by the VapourSynth RGB adapter: ' + data_type)
    fmt = vs.RGBS if data_type in ('datatype.float', 'float32') else vs.RGBH
    clips = [vs.core.resize.Point(clip, format=fmt) for clip in clips]
    return vs.core.trt.Model(clips, engine_path=str(engine_path), num_streams=streams, **tiling)


class EngineValidationError(RuntimeError):
    def __init__(self, kind, report):
        self.kind, self.report = kind, report
        super().__init__('Engine validation failed (' + kind + '): ' + json.dumps(report, sort_keys=True))


def validation_pattern(frames, height, width):
    """Deterministic moving-edge RGB pattern for layout and accuracy validation."""
    import numpy as np

    yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
    slope = float(np.tan(np.deg2rad(8.0)))
    norm = float(np.hypot(1.0, slope))
    spacing = max(4, height // 4)
    centers = [height / 2.0 + offset * spacing for offset in (-1, 0, 1)]
    x_rel = xx - width / 2.0
    grad_x = 0.15 + 0.5 * (xx / float(width))

    pattern = np.empty((frames, 3, height, width), dtype=np.float32)
    for k in range(frames):
        shift = (k - frames // 2) * 1.37
        mask = np.zeros((height, width), dtype=np.float32)
        for y0 in centers:
            dist = (yy - y0 - slope * (x_rel - shift)) / norm
            alpha = np.clip(1.0 - np.abs(dist) / 0.75, 0.0, 1.0)
            mask = np.maximum(mask, alpha)
        for c in range(3):
            base = grad_x + 0.05 * c
            pattern[k, c] = np.clip(base * (1.0 - mask) + 0.9 * mask, 0.05, 0.95)
    return pattern


def make_planes_clip(planes, length=3):
    """Build a VapourSynth RGBS clip whose every frame holds `planes` (3, H, W)."""
    import numpy as np
    import vapoursynth as vs

    planes = np.ascontiguousarray(planes, dtype=np.float32)
    _, height, width = planes.shape
    clip = vs.core.std.BlankClip(width=width, height=height, format=vs.RGBS, length=length)

    def fill(n, f):
        out = f.copy()
        for plane in range(3):
            np.copyto(np.asarray(out[plane]), planes[plane])
        return out

    return vs.core.std.ModifyFrame(clip, clip, fill)


def compare_engine_output(actual, expected, shape, input_dtype, output_dtype, precision='fp32'):
    import numpy as np
    context = {'inputShape': list(shape), 'engineInputType': input_dtype, 'engineOutputType': output_dtype,
               'actualOutputShape': list(actual.shape), 'referenceOutputShape': list(expected.shape),
               'precision': precision}
    if actual.shape != expected.shape: raise EngineValidationError('shape-mismatch', context)
    if not np.isfinite(actual).all() or not np.isfinite(expected).all():
        raise EngineValidationError('nonfinite-output', context)
    error = np.abs(actual.astype(np.float64) - expected.astype(np.float64))
    tolerance = 0.01 + 0.02 * np.abs(expected)
    worst = np.unravel_index(int(error.argmax()), error.shape)
    mismatch_fraction = float(np.mean(error > tolerance))
    mean_error = float(error.mean())
    max_error = float(error.max())
    context.update(maxAbsoluteError=max_error, meanAbsoluteError=mean_error,
                   p99AbsoluteError=float(np.percentile(error, 99)),
                   worstCoordinate=[int(i) for i in worst], actualAtWorst=float(actual[worst]), referenceAtWorst=float(expected[worst]),
                   mismatchFraction=mismatch_fraction, rtol=0.02, atol=0.01)
    if precision in ('fp16', 'bf16'):
        context.update(maxAbsoluteErrorLimit=0.25, mismatchFractionLimit=0.005, meanAbsoluteErrorLimit=0.01)
        if max_error > 0.25 or mismatch_fraction > 0.005 or mean_error > 0.01:
            raise EngineValidationError('accuracy-mismatch', context)
    elif np.any(error > tolerance):
        raise EngineValidationError('accuracy-mismatch', context)
    return context


def repeat_picture(pattern, height, width):
    """The small picture of each frame, repeated over a larger one."""
    import numpy as np
    rows, columns = (-(-height // pattern.shape[2]), -(-width // pattern.shape[3]))
    return np.tile(pattern, (1, 1, rows, columns))[:, :, :height, :width]


def compare_larger_picture(actual, expected, shape, small_shape, precision):
    """Check a larger picture without a CPU run at that size.

    The larger picture repeats the small one, so its first copy has to come
    out as the small one did, except near the edges where the copy goes on
    and the small picture ended. An FP16 engine of TFDATv2 was exact at
    240x240 and wrong from about 1 megapixel on: 2.1 % of the values were
    off. Of 13 working models of 7 kinds the worst had 0.17 %.
    """
    import numpy as np
    scale_y, scale_x = expected.shape[2] // small_shape[2], expected.shape[3] // small_shape[3]
    rows = min(small_shape[2] - small_shape[2] // 4, shape[2]) * scale_y
    columns = min(small_shape[3] - small_shape[3] // 4, shape[3]) * scale_x
    wanted = expected[:, :, :rows, :columns]
    error = np.abs(actual[:, :, :rows, :columns].astype(np.float64) - wanted.astype(np.float64))
    mismatch = float(np.mean(error > 0.01 + 0.02 * np.abs(wanted)))
    report = {'inputShape': list(shape), 'comparedWithShape': list(small_shape), 'precision': precision,
              'maxAbsoluteError': float(error.max()), 'meanAbsoluteError': float(error.mean()), 'mismatchFraction': mismatch,
              'maxAbsoluteErrorLimit': 0.25, 'meanAbsoluteErrorLimit': 0.01, 'mismatchFractionLimit': 0.01}
    if error.max() > 0.25 or error.mean() > 0.01 or mismatch > 0.01:
        raise EngineValidationError('larger-picture-mismatch', report)
    return report


REFERENCE_TIMEOUT = 60
REFERENCE_INPUT_BUDGET = 128 * 1024 * 1024
REFERENCE_OUTPUT_BUDGET = 256 * 1024 * 1024


def reference_output(source, input_name, output_name, data):
    """Bound CPU reference work separately from the GPU-owning builder."""
    import tempfile
    import numpy as np
    if data.nbytes > REFERENCE_INPUT_BUDGET:
        raise EngineValidationError('reference-budget', {'inputBytes': int(data.nbytes), 'budgetBytes': REFERENCE_INPUT_BUDGET,
            'remedy': 'Build a profile with a smaller supported validation shape, or use tiling. The candidate has not been certified.'})
    with tempfile.TemporaryDirectory(prefix='vk-reference-') as folder:
        root = Path(folder)
        np.save(root / 'input.npy', data, allow_pickle=False)
        request = {'source': str(Path(source).resolve()), 'input': input_name, 'output': output_name}
        (root / 'request.json').write_text(json.dumps(request), encoding='utf8')
        with open(root / 'stderr.txt', 'w+b') as errors:
            try:
                result = subprocess.run([sys.executable, '-I', str(Path(__file__).resolve()), '--reference', str(root / 'request.json')],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=errors, timeout=REFERENCE_TIMEOUT, check=False)
            except subprocess.TimeoutExpired:
                raise EngineValidationError('reference-timeout', {'timeoutSeconds': REFERENCE_TIMEOUT,
                    'remedy': 'Reference inference exceeded its time budget. Use a smaller supported build profile or tiling; the candidate was not published.'}) from None
            if result.returncode:
                errors.seek(0, 2); end = errors.tell(); errors.seek(max(0, end - 4000))
                raise EngineValidationError('reference-failed', {'details': errors.read().decode(errors='replace'),
                    'remedy': 'Check the original ONNX and its supported shape. If onnxruntime is missing, repair the NVIDIA plugin dependencies.'})
        output = root / 'output.npy'
        if output.stat().st_size > REFERENCE_OUTPUT_BUDGET + 1024:
            raise EngineValidationError('reference-budget', {'outputBytes': output.stat().st_size, 'budgetBytes': REFERENCE_OUTPUT_BUDGET})
        return np.load(output, allow_pickle=False).astype(np.float32)


def widen_bf16(model):
    """Turn a model's BF16 tensors into FP32 ones of the same values, in place.

    onnxruntime's CPU provider has no BF16 kernels (not even Pad), so a BF16
    export can only be its own reference in FP32. Returns whether the model
    had any.
    """
    import numpy as np
    from onnx import TensorProto, AttributeProto, numpy_helper
    bf16, fp32 = TensorProto.BFLOAT16, TensorProto.FLOAT
    found = False

    def tensor(item):
        nonlocal found
        if item.data_type != bf16: return
        found = True
        # Weights kept in a file beside the model, not read in yet.
        if item.data_location == TensorProto.EXTERNAL: return
        bits = np.frombuffer(item.raw_data, '<u2') if item.HasField('raw_data') else np.array(item.int32_data, np.int64).astype(np.uint16)
        values = (bits.astype(np.uint32) << 16).view(np.float32).reshape(tuple(item.dims))
        item.CopyFrom(numpy_helper.from_array(values, item.name))

    def graph(value):
        nonlocal found
        for item in value.initializer: tensor(item)
        for info in list(value.input) + list(value.output) + list(value.value_info):
            if info.type.tensor_type.elem_type == bf16:
                info.type.tensor_type.elem_type = fp32
                found = True
        for node in value.node:
            for attr in node.attribute:
                # Cast says its type in `to`, the random and Eye operators in `dtype`.
                if attr.name in ('to', 'dtype') and attr.type == AttributeProto.INT and attr.i == bf16:
                    attr.i = fp32
                    found = True
                elif attr.type == AttributeProto.TENSOR: tensor(attr.t)
                elif attr.type == AttributeProto.GRAPH: graph(attr.g)
                for item in attr.tensors: tensor(item)
                for child in attr.graphs: graph(child)

    graph(model.graph)
    return found


def reference_worker(request_file):
    import numpy as np
    import onnx
    import onnxruntime as ort
    root = Path(request_file).parent
    request = json.loads(Path(request_file).read_text(encoding='utf8'))
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    options.inter_op_num_threads = 1
    options.enable_cpu_mem_arena = False
    # Weights in files beside the model are read only when there is BF16 to widen.
    source = request['source']
    if widen_bf16(onnx.load(source, load_external_data=False)):
        model = onnx.load(source)
        widen_bf16(model)
        source = model.SerializeToString()
        del model
    session = ort.InferenceSession(source, sess_options=options, providers=['CPUExecutionProvider'])
    data = np.load(root / 'input.npy', allow_pickle=False)
    if data.nbytes > REFERENCE_INPUT_BUDGET: raise RuntimeError('Reference input exceeds the byte budget.')
    output = session.run([request['output']], {request['input']: data})[0]
    if output.nbytes > REFERENCE_OUTPUT_BUDGET: raise RuntimeError('Reference output exceeds the byte budget.')
    np.save(root / 'output.npy', output, allow_pickle=False)


def validate_engine(engine_path, opts):
    """Real plugin inference, not only deserialization or clip metadata."""
    import numpy as np
    import vapoursynth as vs
    details = engine_details(engine_path)
    if opts.get('adapter') != ADAPTER:
        return {'schema': SCHEMA, 'runtime': runtime_identity(), 'bindings': details,
                'engineSha256': digest(engine_path), 'validation': {'execution': [], 'accuracy': 'requires-wrapper-validation'}}
    contract = graph_contract(opts['onnx'])
    if len(details['inputs']) != 1 or len(details['outputs']) != 1: raise RuntimeError('Built engine needs a dedicated multi-tensor adapter.')
    binding = details['inputs'][0]
    multiple = contract.get('spatialMultiple', 1)
    if binding.get('profiles'):
        low, opt, high = binding['profiles'][0]
        def align_dim(val, lo, hi):
            if multiple <= 1 or val % multiple == 0: return val
            down = val - (val % multiple)
            if down >= lo: return down
            up = val + ((-val) % multiple)
            if up <= hi: return up
            return val
        shapes = [[s[0], s[1], align_dim(s[2], low[2], high[2]), align_dim(s[3], low[3], high[3])] for s in (low, opt, high)]
    else:
        shapes = [binding['shape']]
    # Test profile endpoints as well as optimum, exposing invalid shape tactics.
    results = []
    accuracy = {'status': 'not-compared', 'samples': [], 'scope': 'first-profile-shape'}
    input_type = binding['dtype'].lower()
    if input_type not in ('datatype.float', 'datatype.half', 'float32', 'float16'):
        raise RuntimeError('Unsupported engine input type for RGB validation: ' + input_type)
    precision = 'fp32' if not (opts['fp16'] or opts['bf16']) else 'bf16' if opts['bf16'] else 'fp16'
    for shape in sorted(set(tuple(s) for s in shapes)):
        n, channels, height, width = shape
        if n != 1 or channels != contract['inputs'][0]['shape'][1]: raise RuntimeError('Engine profile disagrees with the ONNX RGB contract.')
        # Larger shapes get the first one's picture repeated, to be compared with it.
        if not results: pattern = first = validation_pattern(channels // 3, height, width)
        else: pattern = repeat_picture(first, height, width)
        # Read the exact planes supplied to TensorRT, after its I/O cast. The
        # original ONNX may expose FP32 while the built engine exposes FP16.
        fmt = vs.RGBH if input_type in ('datatype.half', 'float16') or contract['inputs'][0]['dtype'] == 10 else vs.RGBS
        window = [vs.core.resize.Point(make_planes_clip(pattern[k]), format=fmt) for k in range(channels // 3)]
        output = raw_model(window, engine_path, 1, details)
        for index in (0, 2):
            frame = output.get_frame(index)
            if not all(np.isfinite(np.asarray(frame[p])).all() for p in range(frame.format.num_planes)):
                raise EngineValidationError('nonfinite-output', {'inputShape':list(shape), 'frame':index, 'engineInputType':input_type})
        if not results:
            dtype = np.float16 if contract['inputs'][0]['dtype'] == 10 else np.float32
            input_bytes = int(np.prod(shape)) * np.dtype(dtype).itemsize
            if input_bytes > REFERENCE_INPUT_BUDGET:
                raise EngineValidationError('reference-budget', {'inputBytes': input_bytes, 'budgetBytes': REFERENCE_INPUT_BUDGET, 'inputShape': list(shape)})
            data = np.empty(shape, dtype=dtype)
            for index, sample in enumerate(window):
                frame = sample.get_frame(0)
                for plane in range(3): data[0, index * 3 + plane] = np.asarray(frame[plane])
            expected = reference_output(opts['onnx'], contract['inputs'][0]['name'], contract['outputs'][0]['name'], data)
            frame = output.get_frame(0)
            actual = np.stack([np.asarray(frame[p], dtype=np.float32) for p in range(3)])[None]
            report = compare_engine_output(actual, expected, shape, input_type, details['outputs'][0]['dtype'], precision=precision)
            accuracy['status'] = 'passed'
            accuracy['reference'] = 'onnxruntime-cpu'
            accuracy['samples'].append(report)
            first_shape = shape
        elif precision != 'fp32':
            frame = output.get_frame(0)
            actual = np.stack([np.asarray(frame[p], dtype=np.float32) for p in range(3)])[None]
            accuracy['samples'].append(compare_larger_picture(actual, expected, shape, first_shape, precision))
            accuracy['scope'] = 'every-profile-shape'
        results.append({'input': list(shape), 'output': [output.height, output.width]})
        del output, window
    return {'schema': SCHEMA, 'contract': contract, 'sourceRelative': os.path.relpath(opts['onnx'], Path(engine_path).parent), 'runtime': runtime_identity(), 'bindings': details,
            'precision': precision,
            'engineSha256': digest(engine_path), 'validation': {'execution': results, 'accuracy': accuracy}}


def engine_metadata(engine_path):
    """The build manifest of an engine, or None for engines built without one."""
    try:
        value = json.loads(Path(str(engine_path) + '.json').read_text())
        if not isinstance(value, dict) or value.get('schema') != SCHEMA: return None
        bindings = value.get('bindings')
        inputs = bindings.get('inputs') if isinstance(bindings, dict) else None
        if not isinstance(inputs, list) or not inputs or not all(isinstance(i, dict) and isinstance(i.get('shape'), list) for i in inputs): return None
        # A manifest describes one exact engine file; a replaced engine falls back to probing.
        if not isinstance(value.get('engineSha256'), str) or value['engineSha256'] != cached_digest(engine_path): return None
        return value
    except (ValueError, OSError, TypeError): return None


def source_model(engine_path, manifest):
    """Locate the ONNX an engine was built from, as recorded or by filename pairing."""
    import re
    candidates = []
    if manifest and isinstance(manifest.get('sourceRelative'), str):
        candidates.append(engine_path.parent / manifest['sourceRelative'])
    candidates.append(engine_path.with_suffix('.onnx'))
    # Engine names end in the build precision and, since size tags, the size
    # range: foo_fp16_1080p.engine comes from foo_fp16.onnx or foo.onnx
    # (electron/engineCatalog.ts onnxStemCandidates).
    size = r'(?:\d+p|4k|\d+x\d+(?:-\d+x\d+)?)(?:-static)?'
    name = str(engine_path)
    candidates.append(Path(re.sub(r'_(fp16|fp32|bf16)_' + size + r'\.engine$', r'_\1.onnx', name, flags=re.IGNORECASE)))
    candidates.append(Path(re.sub(r'_(fp16|fp32|bf16)(?:_' + size + r')?\.engine$', '.onnx', name, flags=re.IGNORECASE)))
    return next((c for c in candidates if c.is_file() and c.suffix.lower() == '.onnx'), None)


def engine_model_name(engine_path):
    """The model an engine belongs to, for messages: its ONNX's name, else the engine's without precision and size."""
    import re
    source = source_model(engine_path, None)
    if source is not None: return source.stem
    size = r'(?:\d+p|4k|\d+x\d+(?:-\d+x\d+)?)(?:-static)?'
    return re.sub(r'_(fp16|fp32|bf16)(?:_' + size + r')?$', '', engine_path.stem, flags=re.IGNORECASE)


def model_descriptor(source):
    """Spatial multiple and scale recorded for a model package, if any."""
    if source is None: return {}
    try: value = json.loads(Path(str(source) + '.contract.json').read_text())
    except (OSError, ValueError): return {}
    return value if isinstance(value, dict) else {}


def edge_pad(core, clip, right, bottom):
    """Pad on the right and bottom with the picture mirrored at its edge.

    Black padding gets pulled into the last real rows and columns by the
    model (a dark line along the bottom of FDAT at 1080p); mirrored edge
    pixels continue the picture, so the cropped output is clean."""
    def rows(c, n):
        if n < c.height: return core.std.FlipVertical(core.std.Crop(c, top=c.height - 1 - n, bottom=1))
        return core.std.StackVertical([core.std.Crop(c, top=c.height - 1)] * n)

    def cols(c, n):
        if n < c.width: return core.std.FlipHorizontal(core.std.Crop(c, left=c.width - 1 - n, right=1))
        return core.std.StackHorizontal([core.std.Crop(c, left=c.width - 1)] * n)

    if bottom: clip = core.std.StackVertical([clip, rows(clip, bottom)])
    if right: clip = core.std.StackHorizontal([clip, cols(clip, right)])
    return clip


def pad_to_multiple(clips, multiple):
    """Pad a clip, or a temporal window of clips, on the right and bottom up to
    a multiple of `multiple`, for a backend that runs the ONNX directly
    (DirectML, NCNN, MIGraphX). Returns the input to run and a function that
    crops the model's output back to the original size times the scale."""
    window = isinstance(clips, list)
    items = list(clips) if window else [clips]
    first = items[0]
    right, bottom = (-first.width) % multiple, (-first.height) % multiple
    if multiple <= 1 or (right == 0 and bottom == 0):
        return clips, (lambda output: output)
    import vapoursynth as vs
    padded = [edge_pad(vs.core, c, right, bottom) for c in items]
    width, height = padded[0].width, padded[0].height

    def unpad(output):
        crop_right = right * output.width / width
        crop_bottom = bottom * output.height / height
        if not crop_right.is_integer() or not crop_bottom.is_integer(): raise RuntimeError('Cannot crop padding for this model output scale.')
        return vs.core.std.CropRel(output, right=int(crop_right), bottom=int(crop_bottom))
    return (padded if window else padded[0]), unpad


def profile_range(binding):
    shape = binding['shape']
    if all(n > 0 for n in shape): return f'only {shape[3]}x{shape[2]}'
    ranges = [f'{p[0][3]}x{p[0][2]} to {p[2][3]}x{p[2][2]}' for p in binding.get('profiles', [])]
    return ' or '.join(ranges) if ranges else 'an unknown range'


def probed_model(clips, engine_path, streams, **tiling):
    """Run an engine without a manifest, retrying once in the other float format.

    vstrt needs the engine's I/O type, which comes from the ONNX: an FP16
    export that keeps FP32 graph inputs builds an engine that wants RGBS.
    """
    import vapoursynth as vs
    try:
        return vs.core.trt.Model(clips, engine_path=str(engine_path), num_streams=streams, **tiling)
    except vs.Error as error:
        if 'bits per sample mismatch' not in str(error): raise
    fmt = vs.RGBS if clips[0].format.bits_per_sample == 16 else vs.RGBH
    return vs.core.trt.Model([vs.core.resize.Point(c, format=fmt) for c in clips], engine_path=str(engine_path), num_streams=streams, **tiling)


def load_model(clips, engine_path, streams, **_unused):
    """Run a prebuilt engine. A dynamic engine serves every size inside its profile."""
    supplied_window = isinstance(clips, list)
    clips = list(clips) if supplied_window else [clips]
    first = clips[len(clips) // 2]
    if any((c.width, c.height) != (first.width, first.height) for c in clips): raise RuntimeError('Temporal input dimensions differ.')
    if first.width <= 0 or first.height <= 0: raise RuntimeError('Resize variable-resolution input before this model; fixed stage dimensions are required.')
    engine_path = Path(engine_path)
    if engine_path.suffix.lower() != '.engine':
        raise RuntimeError(f'{engine_path.stem} has no TensorRT engine yet. Use Build engine in the main window.')
    if not engine_path.is_file():
        raise RuntimeError(f'The engine for {engine_model_name(engine_path)} is missing. Use Rebuild engine in the main window.')
    manifest = engine_metadata(engine_path)
    binding = manifest['bindings']['inputs'][0] if manifest else None
    channels = binding['shape'][1] if binding and len(binding['shape']) == 4 else None
    if isinstance(channels, int) and channels > 0 and channels % 3 == 0 and channels // 3 != len(clips):
        # The generator's VSR list is centered, so its middle clip is the source.
        clips = temporal_window(first, channels // 3) if channels > 3 else [first]
    descriptor = model_descriptor(source_model(engine_path, manifest))
    multiple = descriptor.get('spatialMultiple', 1)
    if not isinstance(multiple, int) or not 1 <= multiple <= 256: raise RuntimeError('Invalid model spatial multiple in ' + str(engine_path) + '.')
    original = (first.width, first.height)
    # A static engine built for exactly this size runs at it: TensorRT built
    # it there, so the model takes that size, and padding would only send a
    # size it refuses (a 1920x1080 engine sent 1920x1088). That is how a Resize
    # to the engine's size, with or without Modulus, worked before 2.2.
    fits_static = binding is not None and fixed_size(binding) == [len(clips) * 3, first.height, first.width]
    if (first.width % multiple or first.height % multiple) and not fits_static:
        import vapoursynth as vs
        right, bottom = (-first.width) % multiple, (-first.height) % multiple
        clips = [edge_pad(vs.core, c, right, bottom) for c in clips]
    shape = [1, len(clips) * 3, clips[0].height, clips[0].width]
    if binding is not None and not covers(binding, shape) and not tiles(binding, shape):
        if channels != shape[1]: raise RuntimeError('Configured temporal window disagrees with the engine. Reimport the model with automatic detection.')
        raise RuntimeError(f'This TensorRT engine accepts {profile_range(binding)} (width x height), but this stage sends {shape[3]}x{shape[2]}. '
                           'Pick an engine that covers this size in the model picker, build one, or resize before the model.')
    tiling = tile_options(binding, shape)
    try:
        output = raw_model(clips, engine_path, streams, manifest['bindings'], **tiling) if manifest else probed_model(clips, engine_path, streams)
    except Exception as error:
        # vstrt: "engine deserialization failed". The app reads this sentence
        # (vapourSynthErrorFormatter.ts ENGINE_LOAD_MARKER) to name the engine
        # and offer its rebuild, so keep its wording.
        if 'deserializ' not in str(error).lower(): raise
        raise RuntimeError('TensorRT could not load the engine ' + str(engine_path) + '. '
                           'It was most likely built for another TensorRT version, GPU or driver. Rebuild it.') from error
    expected_scale = descriptor.get('scale')
    if expected_scale and (output.width != clips[0].width * expected_scale or output.height != clips[0].height * expected_scale):
        raise RuntimeError('The model output dimensions disagree with its catalog adapter. Keep the previous model and report this catalog entry.')
    if original != (clips[0].width, clips[0].height):
        import vapoursynth as vs
        right = (clips[0].width - original[0]) * output.width / clips[0].width
        bottom = (clips[0].height - original[1]) * output.height / clips[0].height
        if not right.is_integer() or not bottom.is_integer(): raise RuntimeError('Cannot crop padding for this model output scale.')
        output = vs.core.std.CropRel(output, right=int(right), bottom=int(bottom))
    return output


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--reference':
        try: reference_worker(sys.argv[2])
        except Exception as error:
            print('ONNX reference validation failed: ' + str(error), file=sys.stderr)
            raise SystemExit(1)
        raise SystemExit(0)
    if len(sys.argv) != 3 or sys.argv[1] != '--inspect-bindings':
        raise SystemExit('Usage: vk_model_runtime.py --inspect-bindings MODEL.onnx')
    try:
        _, inputs, outputs = inspect_bindings(sys.argv[2])
        print(json.dumps({'inputs': inputs, 'outputs': outputs}))
    except Exception as error:
        print('ONNX shape inspection failed: ' + str(error), file=sys.stderr)
        raise SystemExit(1)
