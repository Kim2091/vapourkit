"""The clips vk_runtime reads through FrameEval, against the real VapourSynth.

Each FrameEval names the clips its function reads (clip_src). That changes no
frame, and it is what puts the branch behind it in the filter graph, where a
profile run finds it. Skipped where VapourSynth is not installed.

    data/vapoursynth-portable/bin/python -m unittest scripts/tests/test_vk_runtime_frameeval.py -v
"""
import sys
import unittest
from pathlib import Path

try:
    import vapoursynth as vs
except ImportError:
    raise unittest.SkipTest("VapourSynth is not installed")

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "include"))
import vk_runtime  # noqa: E402

core = vs.core


def numbered(length, fpsnum, fpsden=1, width=64, height=48, base=0):
    """A clip whose frame n carries n + base, so a test can tell which frame it was given."""
    clip = core.std.BlankClip(width=width, height=height, format=vs.GRAY16, length=length, fpsnum=fpsnum, fpsden=fpsden)
    return core.std.FrameEval(clip, lambda n: core.std.SetFrameProps(clip, vk_n=n + base))


def picked(clip, n):
    with clip.get_frame(n) as frame:
        return frame.props["vk_n"]


def upstream_names(clip):
    """Every filter name in the graph behind a clip."""
    names, stack = [], [clip]
    while stack:
        node = stack.pop()
        names.append(node.node_name)
        stack.extend(node.dependencies)
    return names


class PairedByTime(unittest.TestCase):
    def test_pairs_by_time_across_frame_rates(self):
        ref = numbered(500, 50)
        like = core.std.BlankClip(width=64, height=48, format=vs.GRAY16, length=100, fpsnum=25)
        out = vk_runtime.vk_paired_by_time(ref, like, source=like)
        self.assertEqual((out.num_frames, out.fps_num, out.fps_den), (100, 25, 1))
        self.assertEqual([picked(out, n) for n in (0, 1, 10, 99)], [0, 2, 20, 198])

    def test_offset_first_and_the_ends(self):
        ref = numbered(60, 25)
        like = core.std.BlankClip(width=64, height=48, format=vs.GRAY16, length=100, fpsnum=25)
        out = vk_runtime.vk_paired_by_time(ref, like, first=10, offset=5, source=like)
        self.assertEqual(picked(out, 0), 15)
        self.assertEqual(picked(out, 99), 59)  # held on the last frame

    def test_the_reference_is_in_the_graph(self):
        ref = core.std.BoxBlur(numbered(500, 50))
        like = core.std.BlankClip(width=64, height=48, format=vs.GRAY16, length=100, fpsnum=25)
        out = vk_runtime.vk_paired_by_time(ref, like, source=like)
        self.assertEqual(len(out.dependencies), 1)
        self.assertIn("BoxBlur", upstream_names(out))

    def test_a_reference_of_another_size_is_read(self):
        ref = numbered(40, 24, width=128, height=96)
        like = core.std.BlankClip(width=64, height=48, format=vs.YUV420P8, length=30, fpsnum=24)
        out = vk_runtime.vk_paired_by_time(ref, like, source=like)
        self.assertEqual((out.width, out.height, out.format.id), (128, 96, vs.GRAY16))
        self.assertEqual(picked(out, 29), 29)


class Conform(unittest.TestCase):
    def test_follows_the_measured_mapping(self):
        ref = numbered(500, 50)
        source = core.std.BlankClip(width=64, height=48, format=vs.GRAY16, length=100, fpsnum=25)
        out = vk_runtime.vk_conform(ref, source, 1.0, [(0, 0.0), (2.0, 1.0)])
        self.assertEqual(out.num_frames, 100)
        self.assertEqual(picked(out, 10), 20)       # 0.4 s
        self.assertEqual(picked(out, 75), 200)      # 3.0 s, one second later in the reference

    def test_every_framing_is_in_the_graph(self):
        ref = numbered(500, 50)
        source = core.std.BlankClip(width=64, height=48, format=vs.GRAY16, length=100, fpsnum=25)
        out = vk_runtime.vk_conform(ref, source, 1.0, [(0, 0.0)], [(0, 0.0, 0.0, 1.0, 1.0), (2.0, 0.1, 0.1, 0.8, 0.8)])
        self.assertEqual(len(out.dependencies), 2)
        self.assertEqual([node.node_name for node in out.dependencies], ["Bicubic", "Bicubic"])
        self.assertEqual(picked(out, 10), 20)
        self.assertEqual(picked(out, 75), 150)

    def test_no_framing_names_the_reference_itself(self):
        ref = core.std.Invert(numbered(500, 50))
        source = core.std.BlankClip(width=64, height=48, format=vs.GRAY16, length=100, fpsnum=25)
        out = vk_runtime.vk_conform(ref, source, 1.0, [(0, 0.0)])
        self.assertEqual([node.node_name for node in out.dependencies], ["Invert"])


class Timeline(unittest.TestCase):
    def test_a_stretch_at_another_length_reads_its_source_through_the_graph(self):
        main = core.std.BoxBlur(numbered(240, 24, width=64, height=48))
        main = core.resize.Point(main, format=vs.YUV420P16, matrix_s="709")
        settings = {"source_path": "/videos/main.mkv"}
        # 100 source frames shown for 50 timeline frames, then 40 as they are.
        out = vk_runtime.vk_timeline(main, settings, [("/videos/main.mkv", 0, 100, 50), ("/videos/main.mkv", 100, 140, 40)], 64, 48, 24.0)
        self.assertEqual(out.num_frames, 90)
        self.assertEqual([picked(out, n) for n in (0, 1, 49, 50, 89)], [0, 2, 98, 100, 139])
        names = upstream_names(out)
        self.assertIn("FrameEval", names)
        # The retimed stretch reaches its source: without clip_src the graph ended at the FrameEval.
        evals = []
        stack = [out]
        while stack:
            node = stack.pop()
            if node.node_name == "FrameEval" and node.dependencies:
                evals.append(node)
            stack.extend(node.dependencies)
        self.assertTrue(any("BoxBlur" in upstream_names(node) for node in evals))


if __name__ == "__main__":
    unittest.main()
