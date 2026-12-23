"""CPU tests for real ONNX contracts and mocked CUDA/plugin boundaries."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import types
import unittest
from unittest.mock import patch, MagicMock
import numpy as np
import onnx
from onnx import helper, TensorProto

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'include'))
import vk_model_runtime as runtime
import build_trt_engine as builder


def model(file, channels=3, rank=4, external=False):
    shape = [1, channels, 'h', 'w'] if rank == 4 else [1, 5, 3, 'h', 'w']
    a = helper.make_tensor_value_info('pixels', TensorProto.FLOAT, shape)
    b = helper.make_tensor_value_info('output', TensorProto.FLOAT, [1, 3, 'h', 'w'])
    weights = onnx.numpy_helper.from_array(np.ones((1,), np.float32), name='weight')
    graph = helper.make_graph([helper.make_node('Identity', ['pixels'], ['output'])], 'test', [a], [b], [weights])
    onnx.save_model(helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)], ir_version=10), file, save_as_external_data=external, all_tensors_to_one_file=True, location='weights.bin', size_threshold=0)



class PixelClip:
    """A one-plane clip backed by a numpy array, for the padding tests."""
    def __init__(self, a): self.a = a
    @property
    def width(self): return self.a.shape[1]
    @property
    def height(self): return self.a.shape[0]


def pixel_clip(width, height):
    return PixelClip(np.arange(width * height, dtype=np.float32).reshape(height, width))


def pixel_vapoursynth():
    def crop(c, left=0, right=0, top=0, bottom=0):
        return PixelClip(c.a[top:c.height - bottom, left:c.width - right])
    std = types.SimpleNamespace(
        Crop=crop, CropRel=crop,
        FlipVertical=lambda c: PixelClip(c.a[::-1, :]),
        FlipHorizontal=lambda c: PixelClip(c.a[:, ::-1]),
        StackVertical=lambda cs: PixelClip(np.concatenate([c.a for c in cs], axis=0)),
        StackHorizontal=lambda cs: PixelClip(np.concatenate([c.a for c in cs], axis=1)),
        AddBorders=lambda *a, **k: (_ for _ in ()).throw(AssertionError('padding must not be black')))
    return types.SimpleNamespace(core=types.SimpleNamespace(std=std))

class ModelRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
    def tearDown(self): self.temp.cleanup()
    def test_real_graph_and_external_weights_are_fingerprinted(self):
        source = self.root / 'model.onnx'; model(source, external=True)
        a = runtime.graph_contract(source)
        self.assertEqual(a['inputs'][0]['name'], 'pixels')
        self.assertEqual(len(a['files']), 2)
        weights = self.root / 'weights.bin'
        weights.write_bytes(weights.read_bytes() + b'changed')
        self.assertNotEqual(runtime.graph_contract(source)['files'], a['files'])
        weights.unlink()
        with self.assertRaisesRegex(RuntimeError, 'external weights'): runtime.graph_contract(source)
    def test_symbolic_output_channels_are_resolved_without_editing_source(self):
        source = self.root / 'symbolic.onnx'; model(source)
        graph = onnx.load(source)
        channel = graph.graph.output[0].type.tensor_type.shape.dim[1]
        channel.ClearField('dim_value'); channel.dim_param = 'Divoutput_dim_1'
        onnx.save(graph, source)
        before = source.read_bytes()
        self.assertEqual(runtime.graph_contract(source)['outputs'][0]['shape'][1], 3)
        self.assertEqual(source.read_bytes(), before)

    def test_inferred_non_rgb_and_unresolved_outputs_remain_rejected(self):
        source = self.root / 'not-rgb.onnx'
        for shape, operation in [([1, 1, 'h', 'w'], 'Identity'), ([1, 'unknown', 'h', 'w'], 'UnknownCustom')]:
            a = helper.make_tensor_value_info('pixels', TensorProto.FLOAT, [1, 3, 'h', 'w'])
            b = helper.make_tensor_value_info('output', TensorProto.FLOAT, shape)
            node = helper.make_node(operation, ['pixels'], ['output'], domain='custom' if operation == 'UnknownCustom' else '')
            onnx.save(helper.make_model(helper.make_graph([node], 'test', [a], [b]), opset_imports=[helper.make_opsetid('', 13), helper.make_opsetid('custom', 1)]), source)
            with self.assertRaisesRegex(RuntimeError, 'three output channels'): runtime.graph_contract(source)

    def test_warm_engine_integrity_cache_invalidates_when_file_changes(self):
        engine = self.root / 'model.engine'; engine.write_bytes(b'original')
        with patch.object(runtime, 'digest', wraps=runtime.digest) as hash_file:
            first = runtime.cached_digest(engine)
            self.assertEqual(runtime.cached_digest(engine), first)
            self.assertEqual(hash_file.call_count, 1)
            engine.write_bytes(b'new engine contents')
            self.assertNotEqual(runtime.cached_digest(engine), first)
            self.assertEqual(hash_file.call_count, 2)

    def test_even_windows_and_five_dimensional_tensors_are_not_guessed(self):
        for channels, rank in [(6, 4), (3, 5), (1, 4)]:
            source = self.root / 'model.onnx'; model(source, channels, rank)
            with self.assertRaises(RuntimeError): runtime.graph_contract(source)
    def test_profile_range_is_checked_without_assuming_1080p(self):
        binding = {'shape': [1, 3, -1, -1], 'profiles': [[[1, 3, 64, 64], [1, 3, 720, 1280], [1, 3, 2160, 3840]]]}
        self.assertTrue(runtime.covers(binding, [1, 3, 2160, 3840]))
        self.assertFalse(runtime.covers(binding, [1, 3, 2161, 3840]))
        self.assertFalse(runtime.covers(binding, [1, 15, 720, 1280]))
        self.assertFalse(runtime.covers({'shape': [1, 3, 64, 64]}, [1, 3, 128, 128]))
    def test_actual_engine_io_selects_rgb_type(self):
        fake = types.SimpleNamespace(RGBS=32, RGBH=16, core=MagicMock())
        fake.core.resize.Point.side_effect = lambda clip, format: (clip, format)
        with patch.dict(sys.modules, {'vapoursynth': fake}):
            runtime.raw_model(['frame'], 'test.engine', 2, {'inputs': [{'dtype': 'DataType.FLOAT'}]})
            fake.core.trt.Model.assert_called_with([('frame', 32)], engine_path='test.engine', num_streams=2)
    def test_failed_postbuild_validation_keeps_previous_engine(self):
        source = self.root / 'model.onnx'; model(source)
        target = self.root / 'model.engine'; target.write_bytes(b'working engine')
        def fake_build(opts): Path(opts['save_engine']).write_bytes(b'unverified engine'); return 0
        with patch.dict(sys.modules, {'tensorrt': types.SimpleNamespace()}), patch.object(builder, 'build', fake_build), patch.object(runtime, 'validate_engine', side_effect=RuntimeError('bad output')):
            status = builder.main(['--vkAdapter=rgb-window-v1','--onnx=' + str(source), '--saveEngine=' + str(target)])
        self.assertEqual(status, 1)
        self.assertEqual(target.read_bytes(), b'working engine')
        self.assertEqual(list(self.root.glob('*.candidate-*')), [])
    def test_accuracy_retry_disables_tf32_and_publishes_only_after_passing(self):
        source=self.root/'retry.onnx'; model(source)
        target=self.root/'retry.engine'; target.write_bytes(b'previous')
        modes=[]
        def build_candidate(opts):
            modes.append(opts['no_tf32'])
            Path(opts['save_engine']).write_bytes(b'strict' if opts['no_tf32'] else b'candidate')
            return 0
        def validate(file,opts):
            self.assertEqual(target.read_bytes(),b'previous')
            if not opts['no_tf32']: raise runtime.EngineValidationError('accuracy-mismatch',{'maxAbsoluteError':0.1})
            return {'schema':1,'validation':{'accuracy':{'status':'passed'}}}
        fake_trt=types.SimpleNamespace(BuilderFlag=types.SimpleNamespace(TF32=1))
        with patch.dict(sys.modules,{'tensorrt':fake_trt}),patch.object(builder,'build',build_candidate),patch.object(runtime,'validate_engine',validate):
            status=builder.main(['--vkAdapter=rgb-window-v1','--onnx='+str(source),'--saveEngine='+str(target),'--fp16'])
        self.assertEqual(status,0); self.assertEqual(modes,[False,True]); self.assertEqual(target.read_bytes(),b'strict')
        saved=json.loads(Path(str(target)+'.json').read_text())
        self.assertTrue(saved['validation']['noTF32'])
        self.assertEqual(len(saved['validation']['buildAttempts']),2)
        self.assertEqual(json.loads(Path(str(target)+'.validation-report.json').read_text())['status'],'passed')

    def test_accuracy_retry_is_bounded_and_layout_errors_do_not_retry(self):
        source=self.root/'failed.onnx'; model(source)
        fake_trt=types.SimpleNamespace(BuilderFlag=types.SimpleNamespace(TF32=1))
        for kind,expected_attempts in [('accuracy-mismatch',2),('shape-mismatch',1),('nonfinite-output',1)]:
            with self.subTest(kind=kind):
                target=self.root/(kind+'.engine'); target.write_bytes(b'previous')
                modes=[]
                def build_candidate(opts): modes.append(opts['no_tf32']); Path(opts['save_engine']).write_bytes(b'unverified'); return 0
                with patch.dict(sys.modules,{'tensorrt':fake_trt}),patch.object(builder,'build',build_candidate),patch.object(runtime,'validate_engine',side_effect=runtime.EngineValidationError(kind,{'maxAbsoluteError':0.5})):
                    status=builder.main(['--vkAdapter=rgb-window-v1','--onnx='+str(source),'--saveEngine='+str(target)])
                self.assertEqual(status,1); self.assertEqual(len(modes),expected_attempts)
                self.assertEqual(target.read_bytes(),b'previous')
                self.assertEqual(json.loads(Path(str(target)+'.validation-report.json').read_text())['status'],'failed')
                self.assertFalse(list(self.root.glob('*.candidate-*')))

    def test_runtime_fingerprint_changes_cache_location(self):
        opts = {'save_engine': str(self.root / 'model.engine'), 'adapter': runtime.ADAPTER}
        with patch.object(runtime, 'runtime_identity', return_value={'tensorrt': '11.3', 'gpu': 'one'}): a = builder.blacklist_path_for(opts, 'structure', 'fp16')
        with patch.object(runtime, 'runtime_identity', return_value={'tensorrt': '11.4', 'gpu': 'one'}): b = builder.blacklist_path_for(opts, 'structure', 'fp16')
        self.assertNotEqual(a, b)
    def test_reference_comparison_rejects_finite_but_wrong_pixels(self):
        source = self.root / 'model.onnx'; model(source)
        class Frame:
            format = types.SimpleNamespace(num_planes=3)
            def __init__(self, values): self.values = values
            def __getitem__(self, plane): return self.values[plane]
        class Clip:
            def __init__(self, values): self.values = values; self.height, self.width = values.shape[1], values.shape[2]
            def get_frame(self, index): return Frame(self.values)
        fake_vs = types.SimpleNamespace(RGBS=32, RGBH=16, core=MagicMock())
        fake_vs.core.resize.Point.side_effect = lambda clip, **kwargs: clip
        opts = {'onnx': str(source), 'adapter': runtime.ADAPTER, 'fp16': False, 'bf16': False}
        bindings = {'inputs': [{'shape': [1, 3, 64, 64], 'dtype': 'DataType.FLOAT'}], 'outputs': [{'shape': [1, 3, 64, 64], 'dtype': 'DataType.FLOAT'}]}
        wrong = Clip(np.full((3, 64, 64), 0.9, np.float32))
        with patch.dict(sys.modules, {'vapoursynth': fake_vs}), patch.object(runtime, 'make_planes_clip', side_effect=lambda planes, length=3: Clip(planes)), patch.object(runtime, 'engine_details', return_value=bindings), patch.object(runtime, 'raw_model', return_value=wrong):
            with self.assertRaisesRegex(runtime.EngineValidationError, 'accuracy-mismatch'): runtime.validate_engine('candidate', opts)
    def test_reference_uses_exact_engine_input_values_for_image_and_temporal_models(self):
        import onnxruntime as ort
        class Frame:
            format = types.SimpleNamespace(num_planes=3)
            def __init__(self, values): self.values = values
            def __getitem__(self, plane): return self.values[plane]
        class Clip:
            def __init__(self, values): self.values = values; self.height, self.width = values.shape[1], values.shape[2]
            def get_frame(self, index): return Frame(self.values)
        core = types.SimpleNamespace(
            resize=types.SimpleNamespace(Point=lambda clip,format: Clip(clip.values.astype(np.float16 if format==16 else np.float32))))
        fake_vs = types.SimpleNamespace(RGBS=32, RGBH=16, core=core)
        for channels in (3,15):
            with self.subTest(channels=channels):
                source = self.root / f'quantized-{channels}.onnx'
                first = helper.make_tensor_value_info('pixels',TensorProto.FLOAT,[1,channels,4,4])
                last = helper.make_tensor_value_info('output',TensorProto.FLOAT,[1,3,4,4])
                indices = onnx.numpy_helper.from_array(np.arange(channels//2-1,channels//2+2,dtype=np.int64),name='center')
                bias = onnx.numpy_helper.from_array(np.array(float(np.float16(0.2)),np.float32),name='bias')
                gain = onnx.numpy_helper.from_array(np.array(4096,np.float32),name='gain')
                graph = helper.make_graph([helper.make_node('Gather',['pixels','center'],['rgb'],axis=1),helper.make_node('Sub',['rgb','bias'],['difference']),helper.make_node('Mul',['difference','gain'],['output'])], 'rounding-sensitive', [first],[last],[indices,bias,gain])
                onnx.save(helper.make_model(graph,opset_imports=[helper.make_opsetid('',13)],ir_version=10),source)
                session = ort.InferenceSession(str(source),providers=['CPUExecutionProvider'])
                def simulated_engine(clips,*args):
                    values = np.stack([np.asarray(c.get_frame(0)[p],dtype=np.float16).astype(np.float32) for c in clips for p in range(3)])[None]
                    return Clip(session.run(None,{'pixels':values})[0][0])
                details = {'inputs':[{'shape':[1,channels,4,4],'dtype':'DataType.HALF'}],'outputs':[{'shape':[1,3,4,4],'dtype':'DataType.FLOAT'}]}
                opts={'onnx':str(source),'adapter':runtime.ADAPTER,'fp16':True,'bf16':False}
                with patch.dict(sys.modules,{'vapoursynth':fake_vs}),patch.object(runtime,'make_planes_clip',side_effect=lambda planes,length=3:Clip(planes)),patch.object(runtime,'engine_details',return_value=details),patch.object(runtime,'raw_model',side_effect=simulated_engine),patch.object(runtime,'runtime_identity',return_value={}),patch.object(runtime,'digest',return_value='test'):
                    report=runtime.validate_engine(str(self.root / 'candidate.engine'),opts)
                self.assertEqual(report['validation']['accuracy']['samples'][0]['maxAbsoluteError'],0)

    def test_shape_nonfinite_and_accuracy_failures_are_distinct(self):
        for actual,expected,kind in [(np.zeros((1,3,2,2)),np.zeros((1,3,4,4)),'shape-mismatch'),(np.full((1,3,2,2),np.nan),np.zeros((1,3,2,2)),'nonfinite-output'),(np.ones((1,3,2,2)),np.zeros((1,3,2,2)),'accuracy-mismatch')]:
            with self.subTest(kind=kind),self.assertRaises(runtime.EngineValidationError) as error:
                runtime.compare_engine_output(actual,expected,[1,3,2,2],'float16','float32')
            self.assertEqual(error.exception.kind,kind)
            self.assertIn('actualOutputShape',error.exception.report)

    def test_generic_wrappers_are_not_forced_into_the_rgb_contract(self):
        fake_vs = types.SimpleNamespace(core=MagicMock())
        with patch.dict(sys.modules, {'vapoursynth': fake_vs}), patch.object(runtime, 'engine_details', return_value={'inputs': ['images', 'timestep']}), patch.object(runtime, 'runtime_identity', return_value={}), patch.object(runtime, 'digest', return_value='hash'), patch.object(runtime, 'graph_contract', side_effect=AssertionError('RGB inspection must not run')):
            result = runtime.validate_engine('rife.engine', {'adapter': None})
        self.assertEqual(result['validation']['accuracy'], 'requires-wrapper-validation')

    def test_temporal_context_repeats_boundary_frames_even_for_short_clips(self):
        class Clip:
            def __init__(self, values): self.values = values; self.num_frames = len(values)
            def __getitem__(self, item): return Clip(self.values[item] if isinstance(item, slice) else [self.values[item]])
            def __mul__(self, count): return Clip(self.values * count)
            def __add__(self, other): return Clip(self.values + other.values)
        windows = runtime.temporal_window(Clip([1, 2, 3]), 5)
        self.assertEqual([w.values[0] for w in windows], [1, 1, 1, 2, 3])
        self.assertEqual([w.values[-1] for w in windows], [1, 2, 3, 3, 3])
        short = runtime.temporal_window(Clip([1, 2]), 9)
        self.assertTrue(all(w.num_frames == 2 for w in short))
        self.assertEqual([w.values[-1] for w in short], [1, 1, 1, 1, 2, 2, 2, 2, 2])

    def engine(self, name='model_fp16.engine', profile=((64, 64), (720, 1280), (1080, 1920)), channels=3, dtype='DataType.HALF', source=None):
        """A built engine with the manifest the builder writes; profile shapes are (height, width)."""
        engine = self.root / name; engine.parent.mkdir(parents=True, exist_ok=True); engine.write_bytes(b'engine ' + name.encode())
        if profile is None: return engine
        binding = {'name': 'pixels', 'dtype': dtype, 'shape': [1, channels, -1, -1],
                   'profiles': [[[1, channels, h, w] for h, w in profile]]}
        manifest = {'schema': 1, 'bindings': {'inputs': [binding], 'outputs': [{'name': 'output', 'dtype': dtype, 'shape': [1, 3, -1, -1]}]},
                    'engineSha256': runtime.digest(engine), 'precision': 'fp16'}
        if source: manifest['sourceRelative'] = source
        Path(str(engine) + '.json').write_text(json.dumps(manifest))
        return engine

    def test_dynamic_engine_serves_every_size_in_its_profile_without_building(self):
        engine = self.engine()
        with patch.object(runtime.subprocess, 'run', side_effect=AssertionError('Scripts must never build engines')), patch.object(runtime, 'raw_model', side_effect=lambda clips, *a: clips[0]) as run:
            for width, height in ((640, 480), (1280, 720), (1920, 1080), (64, 64)):
                runtime.load_model(types.SimpleNamespace(width=width, height=height), str(engine), 2)
                self.assertEqual(run.call_args.args[1], engine)
                self.assertEqual(run.call_args.args[3]['inputs'][0]['dtype'], 'DataType.HALF')
        self.assertEqual([p.name for p in self.root.iterdir() if p.is_dir()], [], 'No per-resolution engine cache')

    def test_size_outside_the_profile_names_the_range_and_rebuild_remedy(self):
        engine = self.engine()
        with patch.object(runtime, 'raw_model', side_effect=AssertionError('Must not run')):
            with self.assertRaisesRegex(RuntimeError, r'accepts 64x64 to 1920x1080 .* sends 3840x2160.*Pick an engine that covers this size in the model picker, build one'):
                runtime.load_model(types.SimpleNamespace(width=3840, height=2160), engine, 2)

    def test_engine_that_does_not_deserialize_is_named_with_the_rebuild_remedy(self):
        engine = self.engine()
        with patch.object(runtime, 'raw_model', side_effect=RuntimeError('operator (): engine deserialization failed')):
            with self.assertRaisesRegex(RuntimeError, 'TensorRT could not load the engine ' + str(engine).replace('\\', '\\\\') + r'\. .*Rebuild it\.'):
                runtime.load_model(types.SimpleNamespace(width=1280, height=720), engine, 2)
        with patch.object(runtime, 'raw_model', side_effect=RuntimeError('something else')):
            with self.assertRaisesRegex(RuntimeError, '^something else$'):
                runtime.load_model(types.SimpleNamespace(width=1280, height=720), engine, 2)

    def test_engine_without_manifest_finds_its_onnx_through_precision_and_size_tags(self):
        for onnx_name, engine_name, found in (('net.onnx', 'net_fp16.engine', True), ('net.onnx', 'net_bf16_1080p.engine', True),
                                              ('net_fp16.onnx', 'net_fp16_4k.engine', True), ('net_fp32.onnx', 'net_fp32_fp16_720p-static.engine', True),
                                              ('net.onnx', 'net_fp16_480x480-2560x1440.engine', True), ('other.onnx', 'net_fp16_1080p.engine', False)):
            with self.subTest(engine=engine_name):
                folder = self.root / engine_name.replace('.', '_')
                folder.mkdir()
                (folder / onnx_name).write_bytes(b'x')
                (folder / engine_name).write_bytes(b'x')
                self.assertEqual(runtime.source_model(folder / engine_name, None), folder / onnx_name if found else None)

    def test_engine_without_manifest_retries_the_other_float_format(self):
        engine = self.engine('legacy_fp16.engine', profile=None)
        class Error(Exception): pass
        calls = []
        def trt_model(clips, engine_path, num_streams):
            calls.append(clips)
            if len(calls) == 1: raise Error('trt: bits per sample mismatch')
            return 'output'
        fake = types.SimpleNamespace(Error=Error, RGBS=32, RGBH=16, core=types.SimpleNamespace(
            trt=types.SimpleNamespace(Model=trt_model), resize=types.SimpleNamespace(Point=lambda clip, format: ('cast', format))))
        clip = types.SimpleNamespace(width=1280, height=720, format=types.SimpleNamespace(bits_per_sample=16))
        with patch.dict(sys.modules, {'vapoursynth': fake}):
            self.assertEqual(runtime.load_model(clip, engine, 2), 'output')
        self.assertEqual(calls, [[clip], [('cast', 32)]])

    def test_stale_manifest_is_ignored(self):
        engine = self.engine()
        engine.write_bytes(b'replaced by hand')
        with patch.object(runtime, 'probed_model', return_value='probed') as probe, patch.object(runtime, 'raw_model', side_effect=AssertionError('Stale manifest')):
            self.assertEqual(runtime.load_model(types.SimpleNamespace(width=8000, height=8000), engine, 2), 'probed')
        probe.assert_called_once()

    def test_missing_engine_or_onnx_path_asks_for_a_build(self):
        source = self.root / 'model.onnx'; model(source)
        with self.assertRaisesRegex(RuntimeError, r'^model has no TensorRT engine yet\. Use Build engine in the main window\.$'):
            runtime.load_model(types.SimpleNamespace(width=64, height=64), source, 2)
        # Named for its model, as the missing-engine bar does, without the path.
        for target in (self.root / 'model_fp16_1080p.engine', self.root / 'gone_fp16_4k.engine'):
            name = 'model' if target.name.startswith('model') else 'gone'
            with self.subTest(target=target.name), self.assertRaisesRegex(
                    RuntimeError, rf'^The engine for {name} is missing\. Use Rebuild engine in the main window\.$'):
                runtime.load_model(types.SimpleNamespace(width=64, height=64), target, 2)

    def test_spatial_multiple_pads_inside_the_profile_and_crops_the_output(self):
        package = self.root / 'packages' / 'cat-1-abc'; package.mkdir(parents=True)
        source = package / 'cat-1.onnx'; model(source)
        Path(str(source) + '.contract.json').write_text(json.dumps({'spatialMultiple': 2, 'scale': 2}))
        engine = self.engine('packages/cat-1-abc/cat-1_fp16.engine', source='cat-1.onnx')
        def run(clips, engine_path, streams, details):
            self.assertEqual((clips[0].width, clips[0].height), (722, 480))
            # The added column mirrors the picture, it isn't black.
            np.testing.assert_array_equal(clips[0].a[:, 721], clips[0].a[:, 719])
            return PixelClip(np.zeros((clips[0].height * 2, clips[0].width * 2), np.float32))
        with patch.dict(sys.modules, {'vapoursynth': pixel_vapoursynth()}), patch.object(runtime, 'raw_model', side_effect=run):
            output = runtime.load_model(pixel_clip(721, 480), engine, 2)
        self.assertEqual((output.width, output.height), (1442, 960))

    def test_static_engine_for_exactly_this_size_is_not_padded(self):
        # FDAT needs multiples of 16, but a static 1920x1080 engine was built
        # at 1080 and takes it; padding to 1088 made it refuse (since 2.2).
        package = self.root / 'packages' / 'fdat-1-abc'; package.mkdir(parents=True)
        source = package / 'fdat-1.onnx'; model(source)
        Path(str(source) + '.contract.json').write_text(json.dumps({'spatialMultiple': 16, 'scale': 2}))
        static = self.engine('packages/fdat-1-abc/fdat-1_fp16_1920x1080-static.engine', profile=((1080, 1920),) * 3, source='fdat-1.onnx')
        seen = []
        def run(clips, engine_path, streams, details):
            seen.append((clips[0].width, clips[0].height))
            return PixelClip(np.zeros((clips[0].height * 2, clips[0].width * 2), np.float32))
        with patch.dict(sys.modules, {'vapoursynth': pixel_vapoursynth()}), patch.object(runtime, 'raw_model', side_effect=run):
            output = runtime.load_model(pixel_clip(1920, 1080), static, 2)
            self.assertEqual(seen, [(1920, 1080)])
            self.assertEqual((output.width, output.height), (3840, 2160))
            # A dynamic engine still gets the padding the model needs.
            dynamic = self.engine('packages/fdat-1-abc/fdat-1_fp16_1080p.engine', source='fdat-1.onnx',
                                  profile=((64, 64), (720, 1280), (1088, 1920)))
            output = runtime.load_model(pixel_clip(1920, 1080), dynamic, 2)
            self.assertEqual(seen[-1], (1920, 1088))
            self.assertEqual((output.width, output.height), (3840, 2160))
        # A static engine larger than the input still says so plainly.
        with patch.dict(sys.modules, {'vapoursynth': pixel_vapoursynth()}), patch.object(runtime, 'raw_model', side_effect=run), \
                self.assertRaisesRegex(RuntimeError, 'accepts only 1920x1080|accepts 1920x1080'):
            runtime.load_model(pixel_clip(1280, 720), static, 2)

    def test_static_engine_takes_a_larger_input_in_tiles(self):
        # Resize to 720x540, Modulus (64) pads to 768x576, then a static
        # 720x540 engine: vs-mlrt tiles it, as it did before 2.2.
        engine = self.engine('cellhell_bf16_720x540-static.engine', profile=((540, 720),) * 3)
        seen = []
        def run(clips, engine_path, streams, details, **tiling):
            seen.append((clips[0].width, clips[0].height, tiling))
            return PixelClip(np.zeros((clips[0].height * 2, clips[0].width * 2), np.float32))
        with patch.dict(sys.modules, {'vapoursynth': pixel_vapoursynth()}), patch.object(runtime, 'raw_model', side_effect=run):
            output = runtime.load_model(pixel_clip(768, 576), engine, 2)
            # Tiles of the engine's size that overlap, so they meet without a seam.
            self.assertEqual(seen, [(768, 576, {'tilesize': [720, 540], 'overlap': [16, 16]})])
            # Exactly the engine's size is one piece, no tiling.
            runtime.load_model(pixel_clip(720, 540), engine, 2)
            self.assertEqual(seen[-1], (720, 540, {}))
        self.assertEqual((output.width, output.height), (1536, 1152))
        # Smaller than the engine in either direction can't be tiled.
        for width, height in ((700, 576), (768, 500)):
            with self.subTest(size=(width, height)), patch.dict(sys.modules, {'vapoursynth': pixel_vapoursynth()}), \
                    patch.object(runtime, 'raw_model', side_effect=run), self.assertRaisesRegex(RuntimeError, '720x540'):
                runtime.load_model(pixel_clip(width, height), engine, 2)

    def test_onnx_backends_pad_to_the_multiple_and_crop_the_output(self):
        with patch.dict(sys.modules, {'vapoursynth': pixel_vapoursynth()}):
            # FDAT at 1080p: 1920x1080 runs as 1920x1088 and comes back 3840x2160.
            padded, unpad = runtime.pad_to_multiple(pixel_clip(1920, 1080), 16)
            self.assertEqual((padded.width, padded.height), (1920, 1088))
            output = unpad(PixelClip(np.zeros((padded.height * 2, padded.width * 2), np.float32)))
            self.assertEqual((output.width, output.height), (3840, 2160))
            # A temporal window is padded clip by clip.
            window, unpad = runtime.pad_to_multiple([pixel_clip(721, 480)] * 3, 16)
            self.assertEqual([(c.width, c.height) for c in window], [(736, 480)] * 3)
            self.assertEqual(unpad(PixelClip(np.zeros((480, 736), np.float32))).width, 721)
        # A size that already fits, or no multiple, is left alone without VapourSynth.
        clip = types.SimpleNamespace(width=1920, height=1088)
        same, unpad = runtime.pad_to_multiple(clip, 16)
        self.assertIs(same, clip)
        self.assertIs(unpad(clip), clip)
        self.assertIs(runtime.pad_to_multiple(clip, 1)[0], clip)

    def test_padding_mirrors_the_edge_instead_of_black(self):
        std = pixel_vapoursynth().core
        source = pixel_clip(5, 4)
        padded = runtime.edge_pad(std, source, right=2, bottom=3)
        self.assertEqual((padded.width, padded.height), (7, 7))
        np.testing.assert_array_equal(padded.a[:4, :5], source.a)
        # Rows 4..6 mirror rows 2, 1, 0 (the edge row itself isn't repeated).
        np.testing.assert_array_equal(padded.a[4:, :5], source.a[[2, 1, 0], :])
        # Columns 5..6 mirror columns 3, 2, including the padded rows.
        np.testing.assert_array_equal(padded.a[:, 5:], padded.a[:, [3, 2]])
        # Padding taller than the picture repeats the edge row.
        tall = runtime.edge_pad(std, pixel_clip(3, 2), right=0, bottom=5)
        self.assertEqual(tall.height, 7)
        np.testing.assert_array_equal(tall.a[2:], np.repeat(pixel_clip(3, 2).a[1:2], 5, axis=0))

    def test_temporal_window_follows_the_engine_channel_count(self):
        engine = self.engine('vsr_fp16.engine', channels=15)
        centre = types.SimpleNamespace(width=640, height=480)
        with patch.object(runtime, 'temporal_window', return_value=[centre] * 5) as window, patch.object(runtime, 'raw_model', side_effect=lambda clips, *a: clips):
            self.assertEqual(len(runtime.load_model([centre] * 3, engine, 2)), 5)
        window.assert_called_once_with(centre, 5)

    def test_the_engine_build_lock_leaves_no_file_behind(self):
        engine = self.root / 'model_fp16.engine'
        lock_file = Path(str(engine) + '.prepare.lock')
        with runtime.engine_build_lock(engine):
            self.assertTrue(lock_file.exists())
        self.assertFalse(lock_file.exists())
        # Also when the build fails.
        with self.assertRaises(ValueError):
            with runtime.engine_build_lock(engine):
                raise ValueError('build failed')
        self.assertFalse(lock_file.exists())

    @unittest.skipIf(os.name == 'nt', 'flock: two opens in one process exclude each other only on POSIX')
    def test_a_waiting_build_takes_the_lock_on_the_current_file_after_the_first_removes_it(self):
        import threading
        engine = self.root / 'model_fp16.engine'
        lock_file = Path(str(engine) + '.prepare.lock')
        events = []
        def second():
            with runtime.engine_build_lock(engine, timeout=10):
                events.append(('second holds', lock_file.exists()))
                # A third build now has to wait for this one, on the same file.
                third = open(lock_file, 'a+b')
                import fcntl
                try:
                    with self.assertRaises(OSError): fcntl.flock(third, fcntl.LOCK_EX | fcntl.LOCK_NB)
                finally: third.close()
        with runtime.engine_build_lock(engine):
            thread = threading.Thread(target=second)
            thread.start()
            time.sleep(0.3)
            events.append(('first ends', None))
        thread.join(10)
        self.assertEqual(events, [('first ends', None), ('second holds', True)])
        self.assertFalse(lock_file.exists())

    def test_rgb_builds_take_the_engine_build_lock(self):
        from contextlib import contextmanager
        source = self.root / 'model.onnx'; model(source)
        target = self.root / 'model_fp16.engine'
        held = []
        @contextmanager
        def lock(engine):
            held.append(str(engine)); yield
        def fake_build(opts): Path(opts['save_engine']).write_bytes(b'checked engine'); return 0
        args = ['--vkAdapter=rgb-window-v1', '--onnx=' + str(source), '--saveEngine=' + str(target),
                '--minShapes=pixels:1x3x64x64', '--optShapes=pixels:1x3x720x1280', '--maxShapes=pixels:1x3x1080x1920', '--fp16']
        with patch.dict(sys.modules, {'tensorrt': types.SimpleNamespace()}), patch.object(runtime, 'engine_build_lock', lock), patch.object(builder, 'build', fake_build), patch.object(runtime, 'validate_engine', return_value={'schema': 1, 'validation': {}}):
            self.assertEqual(builder.main(args), 0)
        self.assertEqual(held, [str(target)])

    def test_saved_engine_is_only_published_after_validation(self):
        source = self.root / 'model.onnx'; model(source)
        target = self.root / 'model.engine'
        def fake_build(opts): Path(opts['save_engine']).write_bytes(b'checked engine'); return 0
        with patch.dict(sys.modules, {'tensorrt': types.SimpleNamespace()}), patch.object(builder, 'build', fake_build), patch.object(runtime, 'validate_engine', return_value={'schema': 1, 'validation': {'execution': ['passed']}}):
            self.assertEqual(builder.main(['--vkAdapter=rgb-window-v1','--onnx=' + str(source), '--saveEngine=' + str(target)]), 0)
        self.assertEqual(target.read_bytes(), b'checked engine')
        self.assertEqual(json.loads(Path(str(target) + '.json').read_text())['schema'], 1)
    def test_cuda_identity_uses_visible_zero_without_a_current_context(self):
        previous = runtime._IDENTITY
        try:
            for mask in ('0', '1', 'GPU-selected-uuid', 'MIG-selected-uuid'):
                runtime._IDENTITY = None
                driver = MagicMock()
                driver.cuInit.return_value = 0
                driver.cuCtxGetDevice.side_effect = AssertionError('A context must not be required')
                def device(pointer, ordinal):
                    self.assertEqual(ordinal, 0); pointer._obj.value = 0; return 0
                def uuid(pointer, selected):
                    for i in range(16): pointer._obj[i] = i
                    return 0
                def version(pointer): pointer._obj.value = 13000; return 0
                driver.cuDeviceGet.side_effect = device
                driver.cuDeviceGetUuid.side_effect = uuid
                driver.cuDriverGetVersion.side_effect = version
                vs = types.SimpleNamespace(core=types.SimpleNamespace(trt=types.SimpleNamespace(Version=lambda: {})))
                with patch.dict('os.environ', {'CUDA_VISIBLE_DEVICES': mask}), patch.dict(sys.modules, {'tensorrt': types.SimpleNamespace(__version__='test'), 'vapoursynth': vs}), patch.object(runtime.ctypes, 'CDLL', return_value=driver):
                    result = runtime.runtime_identity()
                self.assertEqual(result['gpu'], bytes(range(16)).hex())
                driver.cuCtxGetDevice.assert_not_called()
        finally: runtime._IDENTITY = previous

    def test_generic_builder_does_not_run_rgb_validation_or_require_app_gpu_identity(self):
        source = self.root / 'wrapper.onnx'; model(source)
        target = self.root / 'wrapper.engine'
        def build(opts):
            Path(opts['save_engine']).write_bytes(b'wrapper engine')
            opts['_pending_blacklist'] = (str(self.root / 'wrapper-blacklist.txt'), b'learned node')
            return 0
        with patch.dict(sys.modules, {'tensorrt': types.SimpleNamespace()}), patch.object(builder, 'build', build), patch.object(runtime, 'validate_engine', side_effect=AssertionError('Generic wrapper must stay outside RGB validation')), patch.object(runtime, 'runtime_identity', side_effect=AssertionError('Generic wrapper must not require app GPU identity')):
            self.assertEqual(builder.main(['--onnx=' + str(source), '--saveEngine=' + str(target)]), 0)
            self.assertEqual(builder.blacklist_path_for({'save_engine':str(target)}, 'graph', 'fp16').name, 'graph_fp16.txt')
        self.assertEqual(target.read_bytes(), b'wrapper engine')
        self.assertEqual((self.root / 'wrapper-blacklist.txt').read_bytes(), b'learned node')
        self.assertFalse(Path(str(target) + '.json').exists())

    def test_cpu_reference_timeout_and_input_budget_fail_explicitly(self):
        data = np.zeros((1, 3, 4, 4), np.float32)
        with patch.object(runtime.subprocess, 'run', side_effect=runtime.subprocess.TimeoutExpired('reference', runtime.REFERENCE_TIMEOUT)) as run:
            with self.assertRaises(runtime.EngineValidationError) as failure:
                runtime.reference_output(self.root / 'model.onnx', 'input', 'output', data)
            self.assertEqual(failure.exception.kind, 'reference-timeout')
            self.assertEqual(run.call_args.kwargs['timeout'], runtime.REFERENCE_TIMEOUT)
        with patch.object(runtime, 'REFERENCE_INPUT_BUDGET', 1), patch.object(runtime.subprocess, 'run') as run:
            with self.assertRaises(runtime.EngineValidationError) as failure:
                runtime.reference_output(self.root / 'model.onnx', 'input', 'output', data)
            self.assertEqual(failure.exception.kind, 'reference-budget')
            run.assert_not_called()

    def test_a_bf16_export_gets_its_cpu_reference_in_fp32(self):
        # onnxruntime has no BF16 kernels on the CPU, so a BF16 export's engine
        # could never pass its accuracy check.
        first = helper.make_tensor_value_info('pixels', TensorProto.FLOAT, [1, 3, 4, 4])
        last = helper.make_tensor_value_info('output', TensorProto.FLOAT, [1, 3, 4, 4])
        pads = onnx.numpy_helper.from_array(np.zeros(8, np.int64), 'pads')
        nodes = [
            helper.make_node('Cast', ['pixels'], ['low'], to=TensorProto.BFLOAT16),
            helper.make_node('Pad', ['low', 'pads'], ['padded']),
            helper.make_node('Constant', [], ['offset'], value=helper.make_tensor('offset', TensorProto.BFLOAT16, [], [0.25])),
            helper.make_node('Mul', ['padded', 'gain'], ['scaled']),
            helper.make_node('Add', ['scaled', 'offset'], ['sum']),
            helper.make_node('Cast', ['sum'], ['output'], to=TensorProto.FLOAT),
        ]
        values = [0.5, -1.5, 3.0]
        raw = (np.array(values, np.float32).view(np.uint32) >> 16).astype('<u2').tobytes()
        weights = {
            'numbers': helper.make_tensor('gain', TensorProto.BFLOAT16, [1, 3, 1, 1], values),
            'raw bytes': helper.make_tensor('gain', TensorProto.BFLOAT16, [1, 3, 1, 1], raw, raw=True),
            'a file beside the model': helper.make_tensor('gain', TensorProto.BFLOAT16, [1, 3, 1, 1], raw, raw=True),
        }
        data = np.random.default_rng(1).random((1, 3, 4, 4), np.float32)
        for index, (stored, gain) in enumerate(weights.items()):
            with self.subTest(stored=stored):
                source = self.root / f'bf16-{index}.onnx'
                graph = helper.make_graph(nodes, 'bf16', [first], [last], [pads, gain])
                onnx.save_model(helper.make_model(graph, opset_imports=[helper.make_opsetid('', 23)], ir_version=10), source,
                    save_as_external_data='file' in stored, location=f'bf16-{index}.bin', size_threshold=0)
                before = source.read_bytes()
                expected = data * np.array(values, np.float32).reshape(1, 3, 1, 1) + 0.25
                np.testing.assert_allclose(runtime.reference_output(source, 'pixels', 'output', data), expected, rtol=1e-6)
                self.assertEqual(source.read_bytes(), before)

    def test_missing_cpu_reference_is_not_silently_accepted_as_accuracy_verified(self):
        def unavailable(args, **kwargs):
            kwargs['stderr'].write(b"No module named 'onnxruntime'")
            return types.SimpleNamespace(returncode=1)
        with patch.object(runtime.subprocess, 'run', side_effect=unavailable):
            with self.assertRaises(runtime.EngineValidationError) as failure:
                runtime.reference_output(self.root / 'model.onnx', 'input', 'output', np.zeros((1,3,4,4),np.float32))
            self.assertEqual(failure.exception.kind, 'reference-failed')
            self.assertIn('onnxruntime', failure.exception.report['details'])


    def test_validate_engine_aligns_dynamic_profile_shapes_to_spatial_multiple(self):
        source = self.root / 'vsr.onnx'; model(source, channels=27)
        Path(str(source) + '.contract.json').write_text(json.dumps({'spatialMultiple': 16, 'scale': 2}))
        engine = self.root / 'vsr.engine'; engine.write_bytes(b'engine')
        details = {
            'inputs': [{'name': 'pixels', 'shape': [1, 27, -1, -1], 'dtype': 'float32',
                        'profiles': [[[1, 27, 240, 240], [1, 27, 720, 1280], [1, 27, 1080, 1920]]]}],
            'outputs': [{'name': 'output', 'shape': [1, 3, -1, -1], 'dtype': 'float32'}],
        }
        seen = []
        class FakeFrame:
            format = types.SimpleNamespace(num_planes=3)
            def __init__(self, h, w): self._arr = np.zeros((h, w), dtype=np.float32)
            def __getitem__(self, idx): return self._arr
        class FakeClip:
            def __init__(self, width, height): self.width, self.height = width, height
            def get_frame(self, idx): return FakeFrame(self.height, self.width)
        def run_raw(clips, *a):
            seen.append((clips[0].height, clips[0].width))
            return FakeClip(clips[0].width, clips[0].height)
        fake_vs = types.SimpleNamespace(
            RGBS='RGBS', RGBH='RGBH',
            core=types.SimpleNamespace(
                resize=types.SimpleNamespace(Point=lambda c, format: c),
            ),
        )
        with patch.dict(sys.modules, {'vapoursynth': fake_vs}), \
             patch.object(runtime, 'make_planes_clip', side_effect=lambda planes, length=3: FakeClip(planes.shape[2], planes.shape[1])), \
             patch.object(runtime, 'engine_details', return_value=details), \
             patch.object(runtime, 'runtime_identity', return_value={'gpu': 'test'}), \
             patch.object(runtime, 'raw_model', side_effect=run_raw), \
             patch.object(runtime, 'reference_output', side_effect=lambda src, i, o, data: np.zeros((1, 3, data.shape[2], data.shape[3]), dtype=np.float32)):
            manifest = runtime.validate_engine(engine, {'onnx': str(source), 'adapter': runtime.ADAPTER, 'fp16': False, 'bf16': False})
        self.assertEqual(seen, [(240, 240), (720, 1280), (1072, 1920)])
        self.assertEqual(manifest['validation']['accuracy']['status'], 'passed')

    def test_low_precision_engines_are_compared_at_larger_sizes_too(self):
        # An FP16 engine that is right at the smallest size and wrong at the largest.
        source = self.root / 'image.onnx'; model(source, channels=3)
        engine = self.root / 'image.engine'; engine.write_bytes(b'engine')
        class Frame:
            format = types.SimpleNamespace(num_planes=3)
            def __init__(self, values): self.values = values
            def __getitem__(self, plane): return self.values[plane]
        class Clip:
            def __init__(self, values): self.values = values; self.height, self.width = values.shape[1:]
            def get_frame(self, index): return Frame(self.values)
        fake_vs = types.SimpleNamespace(RGBS=32, RGBH=16, core=types.SimpleNamespace(resize=types.SimpleNamespace(Point=lambda clip, format: clip)))
        details = {'inputs': [{'shape': [-1, 3, -1, -1], 'dtype': 'DataType.HALF', 'profiles': [[[1, 3, 64, 64], [1, 3, 96, 160], [1, 3, 128, 256]]]}],
                   'outputs': [{'shape': [-1, 3, -1, -1], 'dtype': 'DataType.HALF'}]}
        double = lambda values: values.repeat(2, axis=-2).repeat(2, axis=-1)
        def validate(precision, wrong_from):
            def run(clips, *a):
                values = double(clips[0].values)
                return Clip(np.clip(values + 0.05, 0, 1) if clips[0].width >= wrong_from else values)
            with patch.dict(sys.modules, {'vapoursynth': fake_vs}), \
                 patch.object(runtime, 'make_planes_clip', side_effect=lambda planes, length=3: Clip(planes)), \
                 patch.object(runtime, 'engine_details', return_value=details), \
                 patch.object(runtime, 'runtime_identity', return_value={'gpu': 'test'}), \
                 patch.object(runtime, 'raw_model', side_effect=run), \
                 patch.object(runtime, 'reference_output', side_effect=lambda src, i, o, data: double(data)):
                return runtime.validate_engine(engine, {'onnx': str(source), 'adapter': runtime.ADAPTER, 'fp16': precision == 'fp16', 'bf16': precision == 'bf16'})
        for precision in ('fp16', 'bf16'):
            accuracy = validate(precision, wrong_from=9999)['validation']['accuracy']
            self.assertEqual([s['inputShape'][2:] for s in accuracy['samples']], [[64, 64], [96, 160], [128, 256]])
            self.assertEqual(accuracy['scope'], 'every-profile-shape')
            with self.assertRaises(runtime.EngineValidationError) as failure:
                validate(precision, wrong_from=256)
            self.assertEqual(failure.exception.kind, 'larger-picture-mismatch')
            self.assertEqual(failure.exception.report['inputShape'], [1, 3, 128, 256])
        # FP32 has nothing to overflow; its larger sizes only have to run.
        self.assertEqual(validate('fp32', wrong_from=256)['validation']['accuracy']['scope'], 'first-profile-shape')

    def test_validation_pattern_has_edges_and_moves(self):
        for h, w in ((16, 16), (64, 96), (540, 960)):
            p = runtime.validation_pattern(9, h, w)
            self.assertEqual(p.shape, (9, 3, h, w))
            self.assertTrue((p >= 0.05).all() and (p <= 0.95).all())
            self.assertGreater(np.abs(np.diff(p[4, 0], axis=0)).max(), 0.2)
            self.assertGreater(np.abs(p[3] - p[5]).max(), 0.05)
            self.assertFalse(np.array_equal(p[0], p[8]))
            single = runtime.validation_pattern(1, h, w)
            self.assertEqual(single.shape, (1, 3, h, w))
            self.assertGreater(np.abs(np.diff(single[0, 0], axis=0)).max(), 0.2)
            np.testing.assert_array_equal(single[0], p[4])

    def test_reduced_precision_tier_tolerates_sparse_edge_error_but_not_corruption(self):
        ref = np.full((1, 3, 32, 32), 0.5, np.float32)
        sparse = ref.copy()
        sparse[0, 0, 0, :3] += 0.05
        report = runtime.compare_engine_output(sparse, ref, [1, 3, 32, 32], 'half', 'half', precision='bf16')
        self.assertEqual(report['precision'], 'bf16')
        self.assertIn('p99AbsoluteError', report)
        with self.assertRaises(runtime.EngineValidationError):
            runtime.compare_engine_output(sparse, ref, [1, 3, 32, 32], 'half', 'half')
        broken = ref.copy()
        broken[0, 0, 0, 0] = 0.9
        with self.assertRaises(runtime.EngineValidationError):
            runtime.compare_engine_output(broken, ref, [1, 3, 32, 32], 'half', 'half', precision='bf16')

    def test_validation_window_frames_are_distinct_and_reach_reference_in_order(self):
        source = self.root / 'temporal.onnx'
        model(source, channels=27)
        engine = self.root / 'temporal.engine'
        engine.write_bytes(b'engine')

        class Frame:
            format = types.SimpleNamespace(num_planes=3)
            def __init__(self, values): self.values = values
            def __getitem__(self, plane): return self.values[plane]

        class Clip:
            def __init__(self, values):
                self.values = values
                self.height, self.width = values.shape[1], values.shape[2]
            def get_frame(self, index): return Frame(self.values)

        captured = []
        def fake_ref(src, inp, out, data):
            captured.append(data.copy())
            return np.zeros((1, 3, data.shape[2], data.shape[3]), np.float32)

        core = types.SimpleNamespace(
            resize=types.SimpleNamespace(
                Point=lambda clip, format: Clip(clip.values.astype(np.float16 if format == 16 else np.float32))
            )
        )
        fake_vs = types.SimpleNamespace(RGBS=32, RGBH=16, core=core)
        details = {
            'inputs': [{'shape': [1, 27, 32, 32], 'dtype': 'DataType.HALF'}],
            'outputs': [{'shape': [1, 3, 32, 32], 'dtype': 'DataType.HALF'}],
        }
        opts = {'onnx': str(source), 'adapter': runtime.ADAPTER, 'fp16': False, 'bf16': True}
        with patch.dict(sys.modules, {'vapoursynth': fake_vs}), \
             patch.object(runtime, 'make_planes_clip', side_effect=lambda planes, length=3: Clip(planes)), \
             patch.object(runtime, 'engine_details', return_value=details), \
             patch.object(runtime, 'runtime_identity', return_value={'gpu': 'test'}), \
             patch.object(runtime, 'digest', return_value='hash'), \
             patch.object(runtime, 'raw_model', side_effect=lambda clips, *a: Clip(np.zeros((3, 32, 32), np.float32))), \
             patch.object(runtime, 'reference_output', side_effect=fake_ref):
            runtime.validate_engine(engine, opts)

        expected_pattern = runtime.validation_pattern(9, 32, 32).astype(np.float16).astype(np.float32)
        np.testing.assert_array_equal(captured[0][0, 0:3], expected_pattern[0])
        np.testing.assert_array_equal(captured[0][0, -3:], expected_pattern[8])


if __name__ == '__main__': unittest.main()
