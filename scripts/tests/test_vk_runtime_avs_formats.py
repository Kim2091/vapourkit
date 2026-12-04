"""vk_avs_call format fallback against a real VapourSynth core.

core.avs only exists on Windows, so a stand-in namespace plays the plugin:
it takes only the formats a test allows, the way avscompat or an 8-bit
AviSynth filter refuses the rest when the filter is created.
"""
import sys
import unittest
from pathlib import Path

try:
    import vapoursynth as vs
except ImportError:  # pragma: no cover - needs the app's VapourSynth
    vs = None

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "include"))


@unittest.skipIf(vs is None, "VapourSynth is not installed")
class TestAvsFormatFallback(unittest.TestCase):
    def setUp(self):
        import vk_runtime
        self.rt = vk_runtime
        self.core = vs.core
        self.seen = []
        self.allowed = None
        test = self

        class FakeAvs:
            def Invert(self, clip, **kwargs):
                test.seen.append((clip.format.name, kwargs))
                if test.allowed is not None and clip.format.id not in test.allowed:
                    raise vs.Error(f"Invert: unsupported format {clip.format.name}")
                return test.core.std.Invert(clip)

        self.original = vk_runtime._vk_avs_namespace
        vk_runtime._vk_avs_namespace = lambda core: FakeAvs()

    def tearDown(self):
        self.rt._vk_avs_namespace = self.original

    def clip(self, fmt):
        return self.core.std.BlankClip(width=64, height=48, length=2, format=fmt, color=None)

    def test_native_format_is_used_when_accepted(self):
        out = self.rt.vk_avs_call(self.clip(vs.RGBS), "Invert")
        self.assertEqual([s[0] for s in self.seen], ["RGBS"])
        self.assertEqual(out.format.id, vs.RGBS)

    def test_float_rgb_falls_back_to_8bit_yuv_and_back(self):
        self.allowed = {vs.YUV444P8}
        out = self.rt.vk_avs_call(self.clip(vs.RGBS), "Invert")
        self.assertEqual([s[0] for s in self.seen], ["RGBS", "RGB48", "RGB24", "YUV444P8"])
        self.assertEqual(out.format.id, vs.RGBS)
        out.get_frame(0)

    def test_high_bit_yuv_steps_down_keeping_subsampling(self):
        self.allowed = {vs.YUV420P8}
        out = self.rt.vk_avs_call(self.clip(vs.YUV420P10), "Invert")
        self.assertEqual([s[0] for s in self.seen], ["YUV420P10", "YUV420P16", "YUV420P8"])
        self.assertEqual(out.format.id, vs.YUV420P10)
        out.get_frame(1)

    def test_every_format_refused_names_them_all(self):
        self.allowed = set()
        with self.assertRaises(vs.Error) as caught:
            self.rt.vk_avs_call(self.clip(vs.GRAY16), "Invert")
        self.assertIn("Gray16, Gray8", str(caught.exception))
        self.assertIn("unsupported format Gray16", str(caught.exception))

    def test_depth_forces_one_format_and_does_not_retry(self):
        self.allowed = {vs.YUV420P8}
        out = self.rt.vk_avs_call(self.clip(vs.YUV420P16), "Invert", depth=8)
        self.assertEqual([s[0] for s in self.seen], ["YUV420P8"])
        self.assertEqual(out.format.id, vs.YUV420P16)

    def test_avs_args_reach_the_plugin_even_when_named_like_our_parameters(self):
        args = self.rt.vk_avs_args(depth=("int", "3"), plugin=("data", "x"), blank=("float", " "))
        self.rt.vk_avs_call(self.clip(vs.YUV420P8), "Invert", avs_args=args)
        self.assertEqual(self.seen[0][1], {"depth": 3, "plugin": "x"})


@unittest.skipIf(vs is None, "VapourSynth is not installed")
class TestAvsArgs(unittest.TestCase):
    def setUp(self):
        import vk_runtime
        self.args = vk_runtime.vk_avs_args

    def test_parses_by_signature_type_and_drops_empty(self):
        self.assertEqual(
            self.args(a=("int", "4"), b=("float", "0.5"), c=("data", "fast"), d=("int", ""), e=("int", "true"), f=("int", "2.0")),
            {"a": 4, "b": 0.5, "c": "fast", "e": 1, "f": 2},
        )

    def test_takes_a_dict_for_keyword_names(self):
        self.assertEqual(self.args({"lambda": ("int", "2"), "from": ("data", "")}), {"lambda": 2})

    def test_bad_values_name_the_argument(self):
        with self.assertRaises(vs.Error) as caught:
            self.args(strength=("int", "1.5"))
        self.assertIn('"strength" needs a whole number', str(caught.exception))
        with self.assertRaises(vs.Error):
            self.args(sigma=("float", "lots"))


if __name__ == "__main__":
    unittest.main()
