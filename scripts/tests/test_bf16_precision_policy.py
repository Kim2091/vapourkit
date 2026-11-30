"""CPU tests for BF16 precision-critical node selection, I/O wrapping, and cache keys."""
from pathlib import Path
import sys
import tempfile
import unittest
import numpy as np
import onnx
from onnx import helper, numpy_helper, TensorProto

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'include'))
import build_trt_engine as builder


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


if __name__ == '__main__':
    unittest.main()
