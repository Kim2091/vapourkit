"""CPU tests for BF16 precision-critical node selection, I/O wrapping, and cache keys."""
from copy import deepcopy
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import numpy as np
import onnx
from onnx import helper, numpy_helper, TensorProto
import onnxruntime as ort

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'include'))
import build_trt_engine as builder
import vk_model_runtime as runtime


def _make_model(nodes, inputs, outputs, initializers=None):
    graph = helper.make_graph(nodes, 'test', inputs, outputs, initializers or [])
    return helper.make_model(graph, opset_imports=[helper.make_opsetid('', 20)], ir_version=10)


def warp_model():
    x = helper.make_tensor_value_info('x', TensorProto.FLOAT, [1, 2, 8, 8])
    data = helper.make_tensor_value_info('data', TensorProto.FLOAT, [1, 1, 16, 16])
    w0_out = helper.make_tensor_value_info('w0_out', TensorProto.FLOAT, [1, 1, 16, 16])
    inv_out = helper.make_tensor_value_info('inv_out', TensorProto.FLOAT, [1, 1, 16, 16])
    inits = [
        numpy_helper.from_array(np.ones((2, 2, 1, 1), np.float32), name='w'),
        numpy_helper.from_array(np.array([1.0, 1.0, 2.0, 2.0], np.float32), name='scales'),
        numpy_helper.from_array(np.array([2.0], np.float32), name='two'),
        numpy_helper.from_array(np.array([0], np.int64), name='starts'),
        numpy_helper.from_array(np.array([1], np.int64), name='ends'),
        numpy_helper.from_array(np.array([1], np.int64), name='axes'),
        numpy_helper.from_array(np.array([1.0], np.float32), name='one'),
    ]
    nodes = [
        helper.make_node('Conv', ['x', 'w'], ['c'], name='conv'),
        helper.make_node('Resize', ['c', '', 'scales'], ['r'], name='resize'),
        helper.make_node('Mul', ['r', 'two'], ['m'], name='mul2'),
        helper.make_node('Slice', ['m', 'starts', 'ends', 'axes'], ['s'], name='slice'),
        helper.make_node('Floor', ['s'], ['fl'], name='floor'),
        helper.make_node('Sub', ['s', 'fl'], ['frac_out'], name='frac'),
        helper.make_node('Sub', ['one', 'frac_out'], ['inv_out'], name='inv'),
        helper.make_node('Mul', ['frac_out', 'data'], ['w0_out'], name='w0'),
    ]
    return _make_model(nodes, [x, data], [w0_out, inv_out], inits)


def skip_model():
    inp = helper.make_tensor_value_info('input', TensorProto.FLOAT, [1, 9, 8, 8])
    out = helper.make_tensor_value_info('out', TensorProto.FLOAT, [1, 3, 8, 8])
    inits = [
        numpy_helper.from_array(np.ones((3, 9, 1, 1), np.float32), name='w'),
        numpy_helper.from_array(np.array([3, 4, 5], np.int64), name='idx'),
        numpy_helper.from_array(np.array([1.0, 1.0, 1.0, 1.0], np.float32), name='scales'),
        numpy_helper.from_array(np.array([0], np.int64), name='starts'),
        numpy_helper.from_array(np.array([8], np.int64), name='ends'),
        numpy_helper.from_array(np.array([2], np.int64), name='axes'),
    ]
    nodes = [
        helper.make_node('Conv', ['input', 'w'], ['c'], name='conv'),
        helper.make_node('Gather', ['input', 'idx'], ['g'], axis=1, name='center'),
        helper.make_node('Resize', ['g', '', 'scales'], ['r'], name='skip_resize'),
        helper.make_node('Add', ['c', 'r'], ['a'], name='add'),
        helper.make_node('Slice', ['a', 'starts', 'ends', 'axes'], ['out'], name='crop'),
    ]
    return _make_model(nodes, [inp], [out], inits)


def long_chain_model(links=30):
    x = helper.make_tensor_value_info('x', TensorProto.FLOAT, [1, 3, 4, 4])
    out = helper.make_tensor_value_info(f't{links}', TensorProto.FLOAT, [1, 3, 4, 4])
    inits = [
        numpy_helper.from_array(np.ones((3, 3, 1, 1), np.float32), name='w'),
        numpy_helper.from_array(np.array([1.0], np.float32), name='a'),
        numpy_helper.from_array(np.array([0.0], np.float32), name='b'),
    ]
    nodes = [helper.make_node('Conv', ['x', 'w'], ['t0'], name='conv')]
    for i in range(links):
        nodes.append(helper.make_node('Mul', [f't{i}', 'a'], [f'm{i}'], name=f'mul_{i}'))
        nodes.append(helper.make_node('Add', [f'm{i}', 'b'], [f't{i + 1}'], name=f'add_{i}'))
    return _make_model(nodes, [x], [out], inits)


def conv_only_model():
    x = helper.make_tensor_value_info('x', TensorProto.FLOAT, [1, 3, 4, 4])
    out = helper.make_tensor_value_info('out', TensorProto.FLOAT, [1, 3, 4, 4])
    inits = [numpy_helper.from_array(np.ones((3, 3, 1, 1), np.float32), name='w')]
    nodes = [helper.make_node('Conv', ['x', 'w'], ['out'], name='conv')]
    return _make_model(nodes, [x], [out], inits)


def fp32_mul_model():
    x = helper.make_tensor_value_info('input', TensorProto.FLOAT, [1, 3, 4, 4])
    out = helper.make_tensor_value_info('output', TensorProto.FLOAT, [1, 3, 4, 4])
    inits = [numpy_helper.from_array(np.array(4096.0, np.float32), name='gain')]
    nodes = [helper.make_node('Mul', ['input', 'gain'], ['output'], name='mul')]
    return _make_model(nodes, [x], [out], inits)


def shared_output_model():
    x = helper.make_tensor_value_info('input', TensorProto.FLOAT, [1, 3, 4, 4])
    out1 = helper.make_tensor_value_info('output', TensorProto.FLOAT, [1, 3, 4, 4])
    out2 = helper.make_tensor_value_info('second', TensorProto.FLOAT, [1, 3, 4, 4])
    inits = [numpy_helper.from_array(np.array(2.0, np.float32), name='scale')]
    nodes = [
        helper.make_node('Mul', ['input', 'scale'], ['output'], name='first'),
        helper.make_node('Mul', ['output', 'scale'], ['second'], name='reuse'),
    ]
    return _make_model(nodes, [x], [out1, out2], inits)


class PrecisionCriticalNodeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def test_warp_floor_chain_and_weights_are_critical(self):
        tail, coord = builder.precision_critical_nodes(warp_model())
        self.assertEqual(coord, {'resize', 'mul2', 'slice', 'floor', 'frac', 'inv', 'w0'})
        self.assertNotIn('conv', coord | tail)

    def test_output_tail_includes_global_skip_resize(self):
        tail, _ = builder.precision_critical_nodes(skip_model())
        self.assertEqual(tail, {'crop', 'add', 'skip_resize', 'center'})

    def test_tail_walk_is_bounded_and_stops_at_heavy_ops(self):
        tail, _ = builder.precision_critical_nodes(long_chain_model(links=30))
        self.assertLessEqual(len(tail), builder.CRITICAL_MAX_HOPS + 1)
        self.assertNotIn('conv', tail)

    def test_plain_conv_model_marks_nothing_heavy(self):
        tail, coord = builder.precision_critical_nodes(conv_only_model())
        self.assertEqual((tail, coord), (set(), set()))

    def test_animefilm_v3_counts(self):
        path = ROOT / 'include/models/2x_bndl_animefilm_v3_1x27xHxW_dyn-HW_fp32_op20.onnx'
        if not path.exists():
            self.skipTest('stock model not present')
        m = onnx.load(str(path), load_external_data=False)
        tail, coord = builder.precision_critical_nodes(m)
        self.assertEqual(len(tail), 7)
        self.assertEqual(len(coord), 328)
        self.assertTrue({'/model/Resize', '/model/Add_105', '/model/Add_106', '/model/Gather_3'} <= tail)
        ops = {n.name: n.op_type for n in m.graph.node}
        self.assertFalse({ops[x] for x in tail | coord} & {'Conv', 'MatMul', 'LayerNormalization', 'Softmax'})

    def test_expose_fp32_io_as_fp16_is_lossless(self):
        original = fp32_mul_model()
        wrapped = builder._expose_io_as_fp16(deepcopy(original), {TensorProto.FLOAT, TensorProto.BFLOAT16})
        self.assertEqual(wrapped.graph.input[0].type.tensor_type.elem_type, TensorProto.FLOAT16)
        self.assertEqual(wrapped.graph.output[0].type.tensor_type.elem_type, TensorProto.FLOAT16)
        onnx.checker.check_model(wrapped)
        x16 = np.linspace(0.2003, 0.25, 48, dtype=np.float16).reshape(1, 3, 4, 4)
        orig_sess = ort.InferenceSession(original.SerializeToString(), providers=['CPUExecutionProvider'])
        wrap_sess = ort.InferenceSession(wrapped.SerializeToString(), providers=['CPUExecutionProvider'])
        expected = orig_sess.run(None, {'input': x16.astype(np.float32)})[0].astype(np.float16)
        actual = wrap_sess.run(None, {'input': x16})[0]
        np.testing.assert_array_equal(actual, expected)

    def test_expose_fp32_output_that_is_also_consumed(self):
        wrapped = builder._expose_io_as_fp16(shared_output_model(), {TensorProto.FLOAT})
        consumer = next(n for n in wrapped.graph.node if n.name == 'reuse')
        self.assertNotEqual(consumer.input[0], 'output')
        onnx.checker.check_model(wrapped)

    def test_bf16_only_still_wraps_bf16_only(self):
        m = builder._expose_io_as_fp16(fp32_mul_model(), {TensorProto.BFLOAT16})
        self.assertEqual(m.graph.input[0].type.tensor_type.elem_type, TensorProto.FLOAT)

    def test_bf16_blacklist_path_carries_policy(self):
        opts = {'save_engine': str(self.root / 'm.engine'), 'adapter': None}
        self.assertTrue(
            builder.blacklist_path_for(opts, 'abc', 'bf16').name.endswith(f'_p{builder.BF16_PRECISION_POLICY}.txt')
        )
        self.assertEqual(builder.blacklist_path_for(opts, 'abc', 'fp16').name, 'abc_fp16.txt')
        rgb_opts = {'save_engine': str(self.root / 'm.engine'), 'adapter': runtime.ADAPTER}
        with patch.object(runtime, 'runtime_identity', return_value={'gpu': 'test'}):
            self.assertTrue(
                builder.blacklist_path_for(rgb_opts, 'abc', 'bf16').name.endswith(
                    f'_p{builder.BF16_PRECISION_POLICY}.txt'
                )
            )
            self.assertFalse(
                builder.blacklist_path_for(rgb_opts, 'abc', 'fp16').name.endswith(
                    f'_p{builder.BF16_PRECISION_POLICY}.txt'
                )
            )

    def test_bf16_conversion_requests_fp32_io_and_critical_nodes(self):
        calls = []

        class Recorder:
            def __init__(self, model, keep_io_types=False, use_standalone_type_inference=True, **kwargs):
                self.model = model
                self.keep_io_types = keep_io_types
                self.kwargs = kwargs

            def convert(self, high_precision, low_precision):
                calls.append({
                    'keep_io_types': self.keep_io_types,
                    'high': set(high_precision),
                    'low': set(low_precision),
                    'low_precision_type': self.kwargs.get('low_precision_type'),
                })
                out = deepcopy(self.model)
                for vi in list(out.graph.input) + list(out.graph.output):
                    if vi.type.HasField('tensor_type'):
                        vi.type.tensor_type.elem_type = TensorProto.FLOAT
                return out

        bf16_ctx = {
            'precision': 'bf16',
            'pretyped': False,
            'base_high': set(),
            'critical_high': {'floor'},
            'forced_low': set(),
            'custom_ops': None,
            'model': warp_model(),
            'converter_type': Recorder,
        }
        mixed_bf16, _, high_bf16 = builder.convert_model_in_memory(bf16_ctx, set())
        self.assertTrue(calls[-1]['keep_io_types'])
        self.assertIn('floor', calls[-1]['high'])
        self.assertIn('floor', high_bf16)
        self.assertEqual(mixed_bf16.graph.input[0].type.tensor_type.elem_type, TensorProto.FLOAT16)
        self.assertEqual(mixed_bf16.graph.output[0].type.tensor_type.elem_type, TensorProto.FLOAT16)

        fp16_ctx = {
            'precision': 'fp16',
            'pretyped': False,
            'base_high': set(),
            'critical_high': set(),
            'forced_low': set(),
            'custom_ops': None,
            'model': warp_model(),
            'converter_type': Recorder,
        }
        builder.convert_model_in_memory(fp16_ctx, set())
        self.assertFalse(calls[-1]['keep_io_types'])

    def test_bf16_builds_get_no_clip_with_a_single_limit(self):
        # TensorRT 11.5 reads a missing BF16 limit as 0: torch's normalize
        # (Clip with a lower limit only) then divided by 0, and the engine
        # returned NaN everywhere.
        value = helper.make_tensor_value_info('x', TensorProto.BFLOAT16, [4])
        limits = [helper.make_tensor(name, TensorProto.BFLOAT16, [], [number]) for name, number in (('low', -0.5), ('high', 0.5))]
        nodes = [
            helper.make_node('Clip', ['x', 'low', ''], ['a'], name='lower_only'),
            helper.make_node('Clip', ['a', 'low'], ['b'], name='lower_only_short'),
            helper.make_node('Clip', ['b', '', 'high'], ['c'], name='upper_only'),
            helper.make_node('Clip', ['c', 'low', 'high'], ['d'], name='both'),
            helper.make_node('Clip', ['d'], ['y'], name='neither'),
        ]
        output = helper.make_tensor_value_info('y', TensorProto.BFLOAT16, [4])
        source = _make_model(nodes, [value], [output], limits)

        for precision, expected in (
            ('bf16', [('Max', ['low']), ('Max', ['low']), ('Min', ['high']), ('Clip', ['low', 'high']), ('Clip', [])]),
            ('fp16', [('Clip', ['low', '']), ('Clip', ['low']), ('Clip', ['', 'high']), ('Clip', ['low', 'high']), ('Clip', [])]),
        ):
            with self.subTest(precision=precision):
                context = {'precision': precision, 'pretyped': True, 'model': deepcopy(source)}
                built, _, _ = builder.convert_model_in_memory(context, set())
                named = {node.name: node for node in built.graph.node}
                self.assertEqual([(named[n.name].op_type, list(named[n.name].input)[1:]) for n in nodes], expected)
                onnx.checker.check_model(built)

    def test_fp16_builds_calculate_with_the_picture_size_in_fp32(self):
        # TFDATv2's channel attention scales by 1/sqrt(number of points). FP16
        # ends at 65504, so at 1440x1080 the number became infinite and the
        # picture was wrong, in FP32 models converted to FP16 and in FP16 exports.
        def size_model(cast_types, count_type):
            low = TensorProto.FLOAT16
            nodes = [
                helper.make_node('Shape', ['x'], ['shape'], name='shape'),
                helper.make_node('Gather', ['shape', 'last'], ['n'], name='gather'),
            ]
            name = 'n'
            for index, kind in enumerate(cast_types):
                nodes.append(helper.make_node('Cast', [name], [f'n{index}'], name=f'cast{index}', to=kind))
                name = f'n{index}'
            nodes += [
                helper.make_node('Pow', [name, 'half'], ['inverse'], name='pow'),
                helper.make_node('Mul', ['x', 'inverse'], ['a'], name='scale_a'),
                helper.make_node('Mul', ['a', 'inverse'], ['b'], name='scale_b'),
                helper.make_node('Cast', ['n'], ['count'], name='count', to=count_type),
                helper.make_node('Cast', ['count'], ['whole'], name='whole', to=TensorProto.INT64),
                helper.make_node('Identity', ['b'], ['y'], name='out'),
                helper.make_node('Identity', ['whole'], ['size'], name='size_out'),
            ]
            return _make_model(
                nodes,
                [helper.make_tensor_value_info('x', low, [1, None])],
                [helper.make_tensor_value_info('y', low, [1, None]), helper.make_tensor_value_info('size', TensorProto.INT64, [])],
                [numpy_helper.from_array(np.array(1, np.int64), 'last'), numpy_helper.from_array(np.array(-0.5, np.float16), 'half')],
            )

        n = 97200
        data = np.full((1, n), 1000, np.float16)
        run = lambda m: ort.InferenceSession(m.SerializeToString(), providers=['CPUExecutionProvider']).run(None, {'x': data})
        for casts in ([TensorProto.FLOAT16], [TensorProto.FLOAT, TensorProto.FLOAT16]):
            with self.subTest(casts=len(casts)):
                source = size_model(casts, TensorProto.FLOAT16)
                context = {'precision': 'fp16', 'pretyped': True, 'model': source}
                built, _, _ = builder.convert_model_in_memory(context, set())
                typed = onnx.shape_inference.infer_shapes(built, check_type=True, strict_mode=True)
                onnx.checker.check_model(typed)
                # onnxruntime on the CPU leaves out casts to FP16 and back, so the types say more than its result.
                types = {info.name: info.type.tensor_type.elem_type for info in typed.graph.value_info}
                for name in [f'n{index}' for index in range(len(casts))] + ['inverse', 'count']:
                    self.assertEqual(types[name], TensorProto.FLOAT, name)
                self.assertEqual((types['a'], types['b']), (TensorProto.FLOAT16, TensorProto.FLOAT16))
                picture, size = run(built)
                np.testing.assert_allclose(picture, np.full((1, n), 1000 / n), rtol=5e-3)
                self.assertEqual(int(size), n)
                self.assertEqual(sum(node.name.endswith('_size_fp16') for node in built.graph.node), 1)

    def test_fp16_size_rule_leaves_other_steps_alone(self):
        model = _make_model(
            [helper.make_node('Cast', ['i'], ['f'], name='data_cast', to=TensorProto.FLOAT16), helper.make_node('Mul', ['f', 'two'], ['y'], name='mul')],
            [helper.make_tensor_value_info('i', TensorProto.INT64, [4])], [helper.make_tensor_value_info('y', TensorProto.FLOAT16, [4])],
            [numpy_helper.from_array(np.array(2, np.float16), 'two')])
        before = model.SerializeToString()
        self.assertEqual(builder.keep_size_math_in_fp32(model).SerializeToString(), before)

    def test_one_sided_clip_replacement_keeps_the_values(self):
        value = helper.make_tensor_value_info('x', TensorProto.FLOAT, [5])
        output = helper.make_tensor_value_info('y', TensorProto.FLOAT, [5])
        limits = [numpy_helper.from_array(np.array(-0.5, np.float32), 'low'), numpy_helper.from_array(np.array(0.5, np.float32), 'high')]
        model = _make_model([
            helper.make_node('Clip', ['x', 'low', ''], ['a'], name='lower'),
            helper.make_node('Clip', ['a', '', 'high'], ['y'], name='upper'),
        ], [value], [output], limits)
        data = np.array([-4, -0.5, 0.1, 0.5, 4], np.float32)
        run = lambda m: ort.InferenceSession(m.SerializeToString(), providers=['CPUExecutionProvider']).run(None, {'x': data})[0]
        np.testing.assert_array_equal(run(builder.replace_one_sided_clips(deepcopy(model))), run(model))


if __name__ == '__main__':
    unittest.main()
