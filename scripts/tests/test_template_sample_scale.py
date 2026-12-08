"""Templates that take 0-255 values convert them as VapourSynth converts 8-bit samples.

Levels, Clamp Values and Convolution are set on a 0-255 scale and bring the
value to the clip's scale the way resize does for an 8-bit picture: a shift on
limited range (16 -> 4096 at 16 bits), peak/255 on full range and untagged RGB
(16 -> 4112), 0-1 on float, with the range read from each frame. Checked
against the real core; skipped where VapourSynth is not installed.

    data/vapoursynth-portable/bin/python -m unittest scripts/tests/test_template_sample_scale.py -v
"""
import re
import tomllib
import unittest
from pathlib import Path

try:
    import vapoursynth as vs
except ImportError:
    raise unittest.SkipTest("VapourSynth is not installed")

core = vs.core
FILTERS = Path(__file__).resolve().parents[2] / "include" / "plugins" / "plugin_filters"
DECLARATION = re.compile(r"\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}")
LIMITED, FULL = int(vs.RANGE_LIMITED), int(vs.RANGE_FULL)


def run(template, clip, fake=None, **values):
    """The template's code with its defaults and these values substituted, run on clip.

    fake stands in for core, to play a plugin this machine does not have.
    """
    spec = tomllib.loads((FILTERS / f"{template}.vkfilter").read_text(encoding="utf-8"))
    variables = spec["variables"]
    unknown = set(values) - set(variables)
    if unknown:
        raise KeyError(f"{template} declares no {sorted(unknown)}")

    def substitute(match):
        value = values.get(match.group(1), variables[match.group(1)]["default"])
        if isinstance(value, bool):
            return "True" if value else "False"
        return repr(value) if isinstance(value, (int, float)) else '"' + value + '"'

    scope = {"vs": vs, "core": fake or core, "clip": clip, "original_clip": clip}
    exec(compile(DECLARATION.sub(substitute, spec["code"]), template, "exec"), scope)  # noqa: S102
    return scope["clip"]


def ramp(fmt, range_=None, length=1):
    """Every 8-bit value across the width of each plane, tagged with range_ (None leaves it untagged)."""
    clip = core.std.BlankClip(width=512, height=2, format=fmt, length=length, keep=True)
    rows = [core.std.BlankClip(clip, width=2, color=[v] * clip.format.num_planes) for v in range(256)]
    clip = core.std.StackHorizontal(rows)
    clip = core.std.RemoveFrameProps(clip, ["_Range", "_ColorRange"])
    return clip if range_ is None else core.std.SetFrameProps(clip, _Range=range_)


def plane(clip, index=0, n=0):
    with clip.get_frame(n) as frame:
        return memoryview(frame[index]).tolist()


def flat(rows):
    return [value for row in rows for value in row]


class SampleScale(unittest.TestCase):
    def assertWithin(self, a, b, tolerance):
        worst = max(abs(x - y) for x, y in zip(flat(a), flat(b)))
        self.assertLessEqual(worst, tolerance)

    def test_levels_at_16_bits_matches_levels_on_the_8_bit_picture(self):
        for fmt8, fmt16, range_, planes in [
            (vs.YUV444P8, vs.YUV444P16, LIMITED, [0]),
            (vs.YUV444P8, vs.YUV444P16, None, [0]),
            (vs.YUV444P8, vs.YUV444P16, FULL, [0]),
            (vs.RGB24, vs.RGB48, None, [0, 1, 2]),
        ]:
            with self.subTest(fmt=fmt16, range=range_):
                source = ramp(fmt8, range_)
                ours = run("Levels", core.resize.Point(source, format=fmt16), input_black=16, input_white=235)
                expected = core.resize.Point(core.std.Levels(source, min_in=16, max_in=235, min_out=0, max_out=255, planes=planes), format=fmt16)
                for index in range(3):
                    # Within half an 8-bit step: the 8-bit picture was rounded to 8 bits first.
                    self.assertWithin(plane(ours, index), plane(expected, index), 128)

    def test_limited_range_is_a_shift_and_full_range_is_peak_over_255(self):
        for range_, black, white in [(LIMITED, 4096, 60160), (None, 4096, 60160), (FULL, 4112, 60395)]:
            with self.subTest(range=range_):
                clip = core.resize.Point(ramp(vs.YUV444P8, range_), format=vs.YUV444P16)
                luma = flat(plane(run("Clamp Values", clip, lowest=16, highest=235)))
                self.assertEqual((min(luma), max(luma)), (black, white))

    def test_untagged_rgb_is_full_range(self):
        clip = core.resize.Point(ramp(vs.RGB24), format=vs.RGB48)
        values = flat(plane(run("Clamp Values", clip, lowest=16, highest=235), 1))
        self.assertEqual((min(values), max(values)), (4112, 60395))

    def test_float_is_value_over_255(self):
        clip = core.resize.Point(ramp(vs.RGB24), format=vs.RGBS)
        values = flat(plane(run("Clamp Values", clip, lowest=51, highest=204)))
        self.assertAlmostEqual(min(values), 0.2, places=6)
        self.assertAlmostEqual(max(values), 0.8, places=6)

    def test_the_range_is_read_per_frame(self):
        frames = [core.std.SetFrameProps(core.std.BlankClip(format=vs.YUV420P16, width=16, height=4, length=1, color=[65000, 32768, 32768]), _Range=r)
                  for r in (LIMITED, FULL)]
        out = run("Clamp Values", core.std.Splice(frames), highest=235)
        self.assertEqual([plane(out, 0, n)[0][0] for n in (0, 1)], [60160, 60395])

    def test_defaults_leave_the_picture_alone(self):
        superwhite = core.std.BlankClip(format=vs.YUV444P16, width=16, height=4, length=1, color=[65535, 65535, 0])
        for clip in (superwhite, core.resize.Point(ramp(vs.YUV444P8, FULL), format=vs.YUV444P16),
                     core.resize.Point(ramp(vs.RGB24), format=vs.RGB48), core.resize.Point(ramp(vs.RGB24), format=vs.RGBS)):
            for template in ("Levels", "Clamp Values"):
                with self.subTest(template=template, fmt=clip.format.name):
                    out = run(template, clip)
                    for index in range(3):
                        self.assertEqual(plane(out, index), plane(clip, index))

    def test_levels_keeps_neutral_chroma(self):
        for range_ in (LIMITED, FULL):
            clip = core.std.SetFrameProps(core.std.BlankClip(format=vs.YUV420P16, width=16, height=4, length=1, color=[30000, 32768, 40000]), _Range=range_)
            kept = run("Levels", clip, input_black=16, input_white=235)
            scaled = run("Levels", clip, input_black=16, input_white=235, chroma="scale")
            self.assertEqual((plane(kept, 1)[0][0], plane(kept, 2)[0][0]), (32768, 40000))
            self.assertEqual((plane(scaled, 1)[0][0], plane(scaled, 2)[0][0]), (32768, round((40000 - 32768) * 255 / 219 + 32768)))

    def test_convolution_offset_128_is_neutral_grey(self):
        try:
            import vstools  # noqa: F401  (the template imports vs and core from it)
        except ImportError:
            self.skipTest("vstools is not installed")
        for range_, luma in [(LIMITED, 32768), (FULL, 32896)]:
            clip = core.std.SetFrameProps(core.std.BlankClip(format=vs.YUV420P16, width=16, height=8, length=1), _Range=range_)
            out = run("Convolution", clip)
            self.assertEqual([plane(out, i)[2][2] for i in range(3)], [luma, 32768, 32768])


def pixel(clip, n=0):
    with clip.get_frame(n) as frame:
        return [memoryview(frame[p])[0, 0] for p in range(frame.format.num_planes)]


def tagged(clip, **props):
    return core.std.SetFrameProps(clip, **props) if props else clip


class BlankClipColour(unittest.TestCase):
    """Blank Clip converts its #RRGGBB colour by the source's format, matrix and range."""

    def blank(self, fmt, colour="#000000", **props):
        src = tagged(core.std.BlankClip(width=32, height=16, format=fmt, length=2), **props)
        out = run("Blank Clip", src, width=16, height=8, length=3, colour=colour)
        self.assertEqual((out.format.id, out.width, out.height, out.num_frames), (src.format.id, 16, 8, 3))
        return pixel(out, 2)

    def test_black_in_every_format(self):
        for fmt, props, expected in [
            (vs.YUV420P8, {}, [16, 128, 128]),
            (vs.YUV420P10, {}, [64, 512, 512]),
            (vs.YUV420P16, {"_Range": LIMITED}, [4096, 32768, 32768]),
            (vs.YUV420P16, {"_Range": FULL}, [0, 32768, 32768]),
            (vs.GRAY8, {}, [16]),
            (vs.RGB24, {}, [0, 0, 0]),
            (vs.RGB48, {}, [0, 0, 0]),
            (vs.RGBS, {}, [0.0, 0.0, 0.0]),
            (vs.YUV444PS, {}, [0.0, 0.0, 0.0]),
        ]:
            with self.subTest(fmt=vs.core.get_video_format(fmt).name, props=props):
                self.assertEqual(self.blank(fmt, **props), expected)

    def test_white_reaches_the_range_peak(self):
        self.assertEqual(self.blank(vs.YUV420P16, "#ffffff"), [60160, 32768, 32768])
        self.assertEqual(self.blank(vs.YUV420P16, "#FFF", _Range=FULL), [65535, 32768, 32768])
        self.assertEqual(self.blank(vs.RGB48, "#ffffff"), [65535, 65535, 65535])
        self.assertEqual(self.blank(vs.RGBS, "#ffffff"), [1.0, 1.0, 1.0])

    def test_colour_follows_the_matrix(self):
        # Red's luma is Kr: 0.2126 under BT.709 (the default), 0.299 under BT.601.
        self.assertEqual(self.blank(vs.YUV420P8, "#ff0000")[0], 63)
        self.assertEqual(self.blank(vs.YUV420P8, "#ff0000", _Matrix=6)[0], 81)
        self.assertAlmostEqual(self.blank(vs.YUV444PS, "#ff0000")[0], 0.2126, places=4)
        self.assertEqual(self.blank(vs.RGB24, "#ff8000"), [255, 128, 0])

    def test_rejects_a_colour_that_is_not_hex(self):
        with self.assertRaises(ValueError):
            self.blank(vs.YUV420P8, "black")


def picture(fmt, **props):
    """Distinct values in every plane, so a lost or swapped plane shows."""
    rgb = core.std.BlankClip(width=64, height=32, format=vs.RGB24, length=1)
    blocks = [core.std.BlankClip(rgb, width=8, color=[(37 * i) % 256, (91 * i + 40) % 256, (53 * i + 200) % 256]) for i in range(8)]
    rgb = core.std.StackHorizontal(blocks)
    if vs.core.get_video_format(fmt).color_family == vs.RGB:
        out = core.resize.Point(rgb, format=fmt)
    else:
        out = core.resize.Point(rgb, format=fmt, matrix_s="709")
    return tagged(out, **props)


class LumaOnlyKeepsColour(unittest.TestCase):
    """CLAHE and Retinex change luma only; chroma, format and frame properties stay."""

    def check(self, template, fmt, fake=None, **props):
        src = picture(fmt, **props)
        out = run(template, src, fake=fake)
        self.assertEqual(out.format.id, src.format.id)
        family = src.format.color_family
        if family == vs.YUV:
            self.assertEqual(plane(out, 1), plane(src, 1))
            self.assertEqual(plane(out, 2), plane(src, 2))
        self.assertNotEqual(plane(out, 0), plane(src, 0))
        with out.get_frame(0) as a, src.get_frame(0) as b:
            self.assertEqual(dict(a.props).get("_Range"), dict(b.props).get("_Range"))
        return src, out

    def test_clahe(self):
        if not hasattr(core, "vszip"):
            self.skipTest("vszip is not installed")
        for fmt in (vs.YUV420P8, vs.YUV420P10, vs.YUV420P16, vs.YUV444PS, vs.GRAY16, vs.RGB24, vs.RGBS):
            with self.subTest(fmt=vs.core.get_video_format(fmt).name):
                src, out = self.check("CLAHE", fmt)
                if src.format.color_family == vs.RGB:
                    # Equalised on the luma of a float YUV copy: that copy's
                    # chroma is what comes back (exactly, on float).
                    to_yuv = dict(format=vs.YUV444PS, matrix_s="709")
                    a, b = core.resize.Point(src, **to_yuv), core.resize.Point(out, **to_yuv)
                    if src.format.sample_type == vs.FLOAT:
                        for p in (1, 2):
                            self.assertTrue(all(abs(x - y) < 1e-5 for x, y in zip(flat(plane(a, p)), flat(plane(b, p)))))

    def test_retinex(self):
        # MSRCP is Windows-only here, so a stand-in holding to its input rules
        # (8-16 bit integer, no subsampling) plays it, tagging which range it
        # was told.
        calls = []

        class Retinex:
            def MSRCP(self, clip, sigma, fulls=None):
                fmt = clip.format
                assert fmt.sample_type == vs.INTEGER and 8 <= fmt.bits_per_sample <= 16, fmt.name
                assert fmt.subsampling_w == fmt.subsampling_h == 0, fmt.name
                calls.append(fulls)
                peak = (1 << fmt.bits_per_sample) - 1
                return core.std.Expr(clip, f"x 2 / {peak} {0.25 if fulls else 0.125} * +")

        class Core:
            retinex = Retinex()

            def __getattr__(self, name):
                return getattr(core, name)

        for fmt in (vs.YUV420P8, vs.YUV420P16, vs.YUV444PS, vs.GRAY8, vs.RGB24, vs.RGBS):
            with self.subTest(fmt=vs.core.get_video_format(fmt).name):
                self.check("Retinex", fmt, fake=Core())

        # Integer YUV runs MSRCP with fulls set by each frame's range.
        limited = self.check("Retinex", vs.YUV420P16, fake=Core())[1]
        full = self.check("Retinex", vs.YUV420P16, fake=Core(), _Range=FULL)[1]
        self.assertAlmostEqual(min(flat(plane(full))) - min(flat(plane(limited))), 65535 * 0.125, delta=1)


if __name__ == "__main__":
    unittest.main()
