"""vk_model_strength on a real VapourSynth: the mix, the sizes and the formats a model step hands it."""
import sys
import unittest
from pathlib import Path

import vapoursynth as vs

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "include"))
import vk_runtime

core = vs.core


def rgb(value, width=64, height=48, fmt=vs.RGBS):
    return core.std.BlankClip(width=width, height=height, format=vs.RGBS, length=3, color=[value] * 3).resize.Point(format=fmt)


def level(clip):
    """The first plane's average, read as 32-bit float."""
    return core.std.PlaneStats(clip.resize.Point(format=vs.RGBS)).get_frame(0).props["PlaneStatsAverage"]


class ModelStrength(unittest.TestCase):
    def test_full_strength_is_the_model_itself(self):
        model = rgb(1.0)
        self.assertIs(vk_runtime.vk_model_strength(model, rgb(0.0), 1), model)

    def test_mixes_by_share_in_both_model_formats(self):
        for fmt in (vs.RGBS, vs.RGBH):
            mixed = vk_runtime.vk_model_strength(rgb(1.0, fmt=fmt), rgb(0.2, fmt=fmt), 0.6)
            self.assertEqual(mixed.format.id, fmt)
            self.assertAlmostEqual(level(mixed), 0.6 * 1.0 + 0.4 * 0.2, places=3)

    def test_scales_the_input_to_a_larger_output_and_its_format(self):
        mixed = vk_runtime.vk_model_strength(rgb(0.8, 128, 96, vs.RGBS), rgb(0.4, fmt=vs.RGBH), 0.5)
        self.assertEqual((mixed.width, mixed.height, mixed.format.id), (128, 96, vs.RGBS))
        self.assertAlmostEqual(level(mixed), 0.6, places=3)

    def test_keeps_the_model_outputs_frame_properties(self):
        model = rgb(1.0).std.SetFrameProps(seen="model")
        self.assertEqual(vk_runtime.vk_model_strength(model, rgb(0.0).std.SetFrameProps(seen="input"), 0.5).get_frame(0).props["seen"], "model")

    def test_zero_never_runs_the_model(self):
        def explode(n, f):
            raise RuntimeError("the model ran")
        base = rgb(1.0, 128, 96)
        model = base.std.ModifyFrame(base, explode)
        mixed = vk_runtime.vk_model_strength(model, rgb(0.3), 0)
        self.assertEqual((mixed.width, mixed.height), (128, 96))
        self.assertAlmostEqual(level(mixed), 0.3, places=3)


if __name__ == "__main__":
    unittest.main()
