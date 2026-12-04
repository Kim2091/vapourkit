import sys
import types
import unittest
from pathlib import Path

# Stub minimal vapoursynth module before importing include/vk_runtime.py
vs_stub = types.ModuleType("vapoursynth")


class FakeError(Exception):
    pass


class FakeFormat:
    def __init__(self, fmt_id=100, bits=8):
        self.id = fmt_id
        self.color_family = 3
        self.sample_type = 0
        self.bits_per_sample = bits
        self.subsampling_w = 1
        self.subsampling_h = 1
        self.num_planes = 3


class FakeClip:
    def __init__(self, width, height, num_frames, fmt=None, fps=24):
        self.width = width
        self.height = height
        self.num_frames = num_frames
        self.format = fmt or FakeFormat()
        self.fps = fps

    def __getitem__(self, item):
        if isinstance(item, slice):
            start, stop, _ = item.indices(self.num_frames)
            return FakeClip(self.width, self.height, max(0, stop - start), self.format, self.fps)
        return FakeClip(self.width, self.height, 1, self.format, self.fps)


class FakeResize:
    def Bicubic(self, clip, width=None, height=None, format=None):
        fmt = FakeFormat(format) if format is not None else clip.format
        return FakeClip(width or clip.width, height or clip.height, clip.num_frames, fmt, clip.fps)


class FakeStd:
    def AssumeFPS(self, clip, src):
        return FakeClip(clip.width, clip.height, clip.num_frames, clip.format, src.fps)

    def BlankClip(self, ref, length=1, color=None):
        return FakeClip(ref.width, ref.height, length, ref.format, ref.fps)

    def AddBorders(self, clip, left, right, top, bottom, color=None):
        return FakeClip(clip.width + left + right, clip.height + top + bottom, clip.num_frames, clip.format, clip.fps)

    def Splice(self, clips):
        first = clips[0]
        for c in clips[1:]:
            if (c.width, c.height, c.format.id, c.fps) != (first.width, first.height, first.format.id, first.fps):
                raise FakeError("Splice: clips must have matching format, dimensions, and fps")
        return FakeClip(first.width, first.height, sum(c.num_frames for c in clips), first.format, first.fps)


class FakeCore:
    def __init__(self):
        self.resize = FakeResize()
        self.std = FakeStd()


if "vapoursynth" not in sys.modules:
    vs_stub = types.ModuleType("vapoursynth")
    vs_stub.Error = FakeError
    vs_stub.YUV = 3
    vs_stub.INTEGER = 0
    vs_stub.FLOAT = 1
    vs_stub.core = FakeCore()
    sys.modules["vapoursynth"] = vs_stub

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "include"))
import vk_runtime  # noqa: E402


class TestVkSpliceOver(unittest.TestCase):
    def setUp(self):
        self._prev_vs = vk_runtime.vs
        vs_mock = types.SimpleNamespace(
            Error=FakeError,
            YUV=3,
            INTEGER=0,
            FLOAT=1,
            core=FakeCore(),
        )
        vk_runtime.vs = vs_mock

    def tearDown(self):
        vk_runtime.vs = self._prev_vs

    def test_mixed_timeline_fits_custom_piece_to_default_workflow_output(self):
        base = FakeClip(1920, 1080, 200)
        custom_upscaled = FakeClip(3840, 2160, 60)
        out = vk_runtime.vk_splice_over(base, [(100, 160, custom_upscaled, "Clip 2")], 200)
        self.assertEqual((out.width, out.height, out.num_frames), (1920, 1080, 200))

    def test_all_custom_preserves_custom_upscaler_resolution_and_fills_gaps(self):
        unprocessed = FakeClip(1920, 1080, 220)
        clip1 = FakeClip(3840, 2160, 100)
        clip2 = FakeClip(3840, 2160, 100)
        out = vk_runtime.vk_splice_over(
            unprocessed,
            [(0, 100, clip1, "Clip 1"), (120, 220, clip2, "Clip 2")],
            220,
            all_custom=True,
        )
        self.assertEqual((out.width, out.height, out.num_frames), (3840, 2160, 220))

    def test_all_custom_supports_interpolated_frame_rate_and_gaps(self):
        unprocessed = FakeClip(1920, 1080, 120, fps=24)
        clip1 = FakeClip(3840, 2160, 100, fps=48)
        clip2 = FakeClip(3840, 2160, 100, fps=48)
        out = vk_runtime.vk_splice_over(
            unprocessed,
            [(0, 50, clip1, "Clip 1"), (70, 120, clip2, "Clip 2")],
            120,
            all_custom=True,
        )
        self.assertEqual((out.width, out.height, out.num_frames, out.fps), (3840, 2160, 240, 48))


    def test_all_custom_fractional_ratio_after_leading_gap_avoids_bankers_rounding_mismatch(self):
        unprocessed = FakeClip(1920, 1080, 5, fps=24)
        clip1 = FakeClip(1920, 1080, 3, fps=36)
        clip2 = FakeClip(1920, 1080, 3, fps=36)
        out = vk_runtime.vk_splice_over(
            unprocessed,
            [(1, 3, clip1, "Clip 1"), (3, 5, clip2, "Clip 2")],
            5,
            all_custom=True,
        )
        self.assertEqual((out.width, out.height, out.num_frames, out.fps), (1920, 1080, 8, 36))


if __name__ == "__main__":
    unittest.main()
