"""Runs diffusion upscalers inside a VapourSynth script (NVIDIA, TensorRT).

A diffusion model is a folder with a manifest (`<name>.vkmodel`, JSON) and its safetensors
weights. The manifest names a runner, a module shipped with the app
(RUNNERS); a model folder never carries code. Everything a runner shares with
the next one is here: building and keeping its TensorRT engines, the tile
grid and blending, the seeded noise, the colour match and the VapourSynth step.

A runner module has:
  ABI                     bump when its exported graphs change
  PARTS                   {part: plain description}, one engine each
  export(part, weights, folder)   writes an ONNX, returns its path
  Runner(engines, seed)   .frame(picture) -> picture, 1x3xHxW RGB 0..1, same size

Engines have fixed tile sizes, so they are built once, on the first frame of
the first run, and fit every video size after that.
"""
import gc
import importlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import threading

RUNNERS = {'vosr2': 'vk_vosr2'}
COLOR_MATCH = ('detail', 'off')
# What a run needs beside its engines: the frame, its latents and TensorRT's own memory.
SPARE_VRAM = 1024 ** 3
# Loaded engines by manifest, so two steps with the same model hold it once,
# and the lock every step in this process runs its frames under.
_LOADED = {}
_GPU = threading.Lock()


def load_manifest(file):
    """The model's manifest, with its weights as checked absolute paths."""
    file = Path(file).resolve()
    try: data = json.loads(file.read_text(encoding='utf8'))
    except (OSError, ValueError) as error: raise RuntimeError(f'The model file {file} cannot be read: {error}') from error
    if data.get('schema') != 1: raise RuntimeError(f'{file.parent.name} was made for a newer Vapourkit. Update the app to use it.')
    if data.get('runner') not in RUNNERS: raise RuntimeError(f'This Vapourkit cannot run the model {file.parent.name}. Update the app to use it.')
    weights = {}
    for name, relative in data.get('weights', {}).items():
        target = (file.parent / relative).resolve()
        if file.parent not in target.parents or target.suffix != '.safetensors': raise RuntimeError(f'{file} names a weight file outside its folder: {relative}')
        if not target.is_file(): raise RuntimeError(f'A weight file of {data.get("name", file.parent.name)} is missing: {target}. Install the model again.')
        weights[name] = target
    return {**data, 'file': file, 'folder': file.parent, 'weights': weights}


# ---------------------------------------------------------------- tiles and colour
def grid(length, tile, overlap):
    """Start positions of the tiles that cover `length`, the last one flush with its end."""
    if length < tile: raise ValueError(f'{length} is smaller than one tile of {tile}')
    starts = list(range(0, length - tile + 1, tile - overlap))
    if starts[-1] + tile < length: starts.append(length - tile)
    return starts


def ramp(tile, overlap, device=None):
    """Blend weights that rise over the overlap at each edge and are never zero."""
    import torch
    edge = (torch.arange(tile, device=device, dtype=torch.float32) + 0.5) / max(1, overlap)
    edge = torch.minimum(edge, edge.flip(0)).clamp(max=1)
    return (edge[:, None] * edge[None])[None, None]


def gaussian(tile, device=None):
    """Blend weights that fall off from the middle of a tile."""
    import torch
    edge = torch.exp(-(((torch.arange(tile, device=device, dtype=torch.float32) - (tile - 1) / 2) / tile) ** 2) / 0.02)
    return (edge[:, None] * edge[None])[None, None]


class Blend:
    """Adds up overlapping tiles. `scale` is output size over input size."""
    def __init__(self, channels, height, width, weight, scale=1.0):
        import torch
        self.at = lambda n: int(n * scale)
        self.sum = torch.zeros(1, channels, self.at(height), self.at(width), device=weight.device)
        self.total = torch.zeros_like(self.sum[:, :1])
        self.weight, self.tile = weight, weight.shape[-1]

    def add(self, y, x, part):
        y, x = self.at(y), self.at(x)
        self.sum[..., y:y + self.tile, x:x + self.tile] += part.float() * self.weight
        self.total[..., y:y + self.tile, x:x + self.tile] += self.weight

    def result(self):
        return self.sum / self.total


def padded_size(height, width, multiple, smallest):
    return tuple(max(smallest, -(-n // multiple) * multiple) for n in (height, width))


def pad_picture(picture, height, width):
    """Extends a picture right and down: mirrored, or its edge repeated when there is too little to mirror."""
    import torch.nn.functional as F
    down, right = height - picture.shape[-2], width - picture.shape[-1]
    mode = 'reflect' if down < picture.shape[-2] and right < picture.shape[-1] else 'replicate'
    return F.pad(picture, (0, right, 0, down), mode)


def seeded_noise(channels, height, width, seed, device=None):
    """The same noise for the same seed and size on every machine: drawn on the processor."""
    import torch
    return torch.randn(1, channels, height, width, generator=torch.Generator('cpu').manual_seed(int(seed))).to(device)


def blur(picture, sigma=5.0, radius=20):
    import torch
    import torch.nn.functional as F
    kernel = torch.exp(-torch.arange(-radius, radius + 1, device=picture.device, dtype=torch.float32) ** 2 / (2 * sigma ** 2))
    kernel = kernel / kernel.sum()
    wide, tall = kernel.view(1, 1, 1, -1).expand(3, 1, 1, -1), kernel.view(1, 1, -1, 1).expand(3, 1, -1, 1)
    mode = 'reflect' if min(picture.shape[-2:]) > radius else 'replicate'
    picture = F.conv2d(F.pad(picture, (radius, radius, 0, 0), mode), wide, groups=3)
    return F.conv2d(F.pad(picture, (0, 0, radius, radius), mode), tall, groups=3)


def match_colors(made, source):
    """The made picture's detail on the source's colours."""
    return (blur(source) + made - blur(made)).clamp(0, 1)


# ---------------------------------------------------------------- engines
def _announce(verb, text):
    print(f'[vk-build] {verb} {text}', file=sys.stderr, flush=True)


def engine_identity(manifest, runner):
    """What an engine depends on. Any change here builds it again."""
    import tensorrt as trt
    import torch
    weights = {name: [file.name, file.stat().st_size] for name, file in sorted(manifest['weights'].items())}
    return {'schema': 1, 'model': f"{manifest.get('id')}@{manifest.get('version')}", 'weights': weights, 'abi': runner.ABI,
            'tensorrt': trt.__version__, 'gpu': torch.cuda.get_device_name(0), 'capability': list(torch.cuda.get_device_capability(0))}


def _record(engine):
    return Path(str(engine) + '.json')


def engine_ready(engine, identity):
    try: return engine.is_file() and json.loads(_record(engine).read_text(encoding='utf8')) == identity
    except (OSError, ValueError): return False


def build_engine(onnx_file, engine, identity):
    """Parses from the file: a model over 2 GB cannot be handed over in memory."""
    import tensorrt as trt
    logger = trt.Logger(trt.Logger.ERROR)
    builder = trt.Builder(logger)
    network = builder.create_network(1 << int(trt.NetworkDefinitionCreationFlag.STRONGLY_TYPED))
    parser = trt.OnnxParser(network, logger)
    if not parser.parse_from_file(str(onnx_file)):
        raise RuntimeError('TensorRT cannot read the exported model: ' + '; '.join(str(parser.get_error(i)) for i in range(parser.num_errors)))
    built = builder.build_serialized_network(network, builder.create_builder_config())
    if built is None: raise RuntimeError('TensorRT could not build an engine for this model. The usual cause is too little free graphics memory: close other programs that use the GPU and try again.')
    stage = Path(str(engine) + '.part')
    try:
        _record(engine).unlink(missing_ok=True)
        with open(stage, 'wb') as out: out.write(built)
        os.replace(stage, engine)
        # Written last: an engine without its record is built again.
        _record(engine).write_text(json.dumps(identity), encoding='utf8')
    finally: stage.unlink(missing_ok=True)


def prepare_engines(manifest, runner):
    """The model's engines, building those that are missing or out of date."""
    import torch
    from vk_model_runtime import engine_build_lock
    folder = manifest['folder'] / 'engines'
    folder.mkdir(exist_ok=True)
    identity = engine_identity(manifest, runner)
    engines = {part: folder / f'{part}.engine' for part in runner.PARTS}
    if all(engine_ready(engine, identity) for engine in engines.values()): return engines
    with engine_build_lock(folder / 'all'):
        # A run stopped halfway leaves its export here, several GB of it. The lock means nobody is using it.
        for stale in [*folder.glob('export-*'), *folder.glob('*.part')]:
            shutil.rmtree(stale, ignore_errors=True) if stale.is_dir() else stale.unlink(missing_ok=True)
        # Another process may have built them while this one waited.
        missing = [part for part, engine in engines.items() if not engine_ready(engine, identity)]
        largest = max(file.stat().st_size for file in manifest['weights'].values())
        if missing and shutil.disk_usage(folder).free < 2 * largest:
            raise RuntimeError(f"Preparing {manifest['name']} needs about {2 * largest / 1e9:.0f} GB of free disk space at {folder}.")
        for number, part in enumerate(missing, 1):
            label = f"Preparing {manifest['name']} for this GPU, once: {runner.PARTS[part]} ({number} of {len(missing)})"
            _announce('begin', label)
            # On the models disk: the export is as large as the weights, and the system's temp folder may be memory.
            stage = tempfile.mkdtemp(prefix='export-', dir=folder)
            try:
                with torch.inference_mode(False): source = runner.export(part, manifest['weights'], stage)
                gc.collect(); torch.cuda.empty_cache()
                build_engine(source, engines[part], identity)
            finally:
                shutil.rmtree(stage, ignore_errors=True)
                _announce('end', label)
            gc.collect(); torch.cuda.empty_cache()
    return engines


class Engine:
    """One loaded engine. A call's outputs are reused by the next call."""
    def __init__(self, file):
        import tensorrt as trt
        import torch
        self._logger = trt.Logger(trt.Logger.ERROR)
        self._runtime = trt.Runtime(self._logger)
        with open(file, 'rb') as stream: self._engine = self._runtime.deserialize_cuda_engine(stream.read())
        self._context = self._engine.create_execution_context() if self._engine is not None else None
        if self._context is None: raise RuntimeError(f'TensorRT could not load {Path(file).name}. The usual cause is too little free graphics memory: close other programs that use the GPU and try again.')
        types = {trt.DataType.HALF: torch.float16, trt.DataType.FLOAT: torch.float32}
        names = [self._engine.get_tensor_name(i) for i in range(self._engine.num_io_tensors)]
        self._types = {name: types[self._engine.get_tensor_dtype(name)] for name in names}
        self._shapes = {name: tuple(self._engine.get_tensor_shape(name)) for name in names}
        out = [name for name in names if self._engine.get_tensor_mode(name) == trt.TensorIOMode.OUTPUT]
        self._output = torch.empty(self._shapes[out[0]], dtype=self._types[out[0]], device='cuda')
        self._context.set_tensor_address(out[0], self._output.data_ptr())

    def __call__(self, **inputs):
        import torch
        held = []
        for name, value in inputs.items():
            if tuple(value.shape) != self._shapes[name]: raise ValueError(f'{name} is {tuple(value.shape)}, the engine takes {self._shapes[name]}')
            value = value.to(self._types[name]).contiguous()
            held.append(value)
            self._context.set_tensor_address(name, value.data_ptr())
        if not self._context.execute_async_v3(torch.cuda.current_stream().cuda_stream): raise RuntimeError('TensorRT failed while running the model. If other programs use the GPU, close them and try again.')
        self._held = held  # until the next call: the GPU may still be reading them
        return self._output


def load_engines(engines, name):
    import torch
    need = sum(file.stat().st_size for file in engines.values()) + SPARE_VRAM
    free = torch.cuda.mem_get_info()[0]
    if free < need: raise RuntimeError(f'{name} needs about {need / 1024 ** 3:.1f} GB of free graphics memory, and {free / 1024 ** 3:.1f} GB is free. Close other programs that use the GPU, or a running preview, and try again.')
    return {part: Engine(file) for part, file in engines.items()}


# ---------------------------------------------------------------- VapourSynth step
def upscale(clip, model, scale=2, seed=42, color_match='detail'):
    """The clip upscaled by a diffusion model: RGB float in, RGBS out.

    The models restore at the size they are given, so the clip is resized
    first. Nothing is loaded until a frame is asked for. One frame runs at a
    time, and every frame gets the same noise, which keeps still areas still.
    """
    import vapoursynth as vs
    core = vs.core
    manifest = load_manifest(model)
    if scale not in (1, 2, 3, 4): raise ValueError(f'The output size must be 1, 2, 3 or 4 times the input, not {scale}.')
    if color_match not in COLOR_MATCH: raise ValueError(f'Unknown colour match: {color_match}')
    if clip.format is None or clip.format.color_family != vs.RGB: raise ValueError('A diffusion model takes an RGB clip.')
    size = dict(width=clip.width * scale, height=clip.height * scale)
    source = core.resize.Bicubic(clip, format=vs.RGBS, filter_param_a=0, filter_param_b=0.5, **size)
    source = core.std.Expr(source, 'x 0 max 1 min')
    state = {}

    def start():
        import torch
        if not torch.cuda.is_available(): raise RuntimeError(f"{manifest['name']} needs an NVIDIA GPU.")
        runner = importlib.import_module(RUNNERS[manifest['runner']])
        file = manifest['file']
        if file not in _LOADED: _LOADED[file] = load_engines(prepare_engines(manifest, runner), manifest['name'])
        state['runner'] = runner.Runner(_LOADED[file], seed)

    def restore(n, f):
        import numpy as np
        import torch
        with _GPU, torch.inference_mode():
            # A failed start is not tried again for every frame that follows.
            if 'error' in state: raise RuntimeError(state['error'])
            if 'runner' not in state:
                try: start()
                except Exception as error:
                    state['error'] = str(error)
                    raise
            picture = torch.from_numpy(np.stack([np.asarray(f[p]) for p in range(3)]))[None].cuda()
            made = state['runner'].frame(picture).float()
            made = match_colors(made, picture) if color_match == 'detail' else made.clamp(0, 1)
            planes = made[0].cpu().numpy()
        out = f.copy()
        for p in range(3): np.copyto(np.asarray(out[p]), planes[p])
        return out

    return core.std.ModifyFrame(source, source, restore)
