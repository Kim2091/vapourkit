import os
import sys
import tempfile
import types
import unittest
from pathlib import Path

# Stub minimal vapoursynth module before importing include/vk_runtime.py
vs_stub = types.ModuleType("vapoursynth")


class FakeError(Exception):
    pass


class FakeFormat:
    def __init__(self, fmt_id, bits=16):
        self.id = fmt_id
        self.color_family = 3
        self.bits_per_sample = bits
        self.subsampling_w = 1
        self.subsampling_h = 1
        self.sample_type = 0
        self.name = f"FAKE{bits}"


class FakeClip:
    def __init__(self, fmt_id=100, bits=16):
        self.format = FakeFormat(fmt_id, bits)


class FakePlugin:
    def __init__(self):
        self.loaded = []
        self.calls = []

    def LoadPlugin(self, path):
        self.loaded.append(path)

    def DeSpot(self, clip, **kwargs):
        self.calls.append((clip.format.bits_per_sample, kwargs))
        return FakeClip(clip.format.id, clip.format.bits_per_sample)


class FakeResize:
    def Point(self, clip, format, **kwargs):
        bits = 8 if format == 8 else 16
        return FakeClip(format, bits)


class FakeCore:
    def __init__(self):
        self.avs = FakePlugin()
        self.resize = FakeResize()

    def query_video_format(self, cf, st, bits, ssw, ssh):
        return FakeFormat(8 if bits == 8 else 100, bits)


vs_stub.Error = FakeError
vs_stub.INTEGER = 0
vs_stub.FLOAT = 1
vs_stub.GRAY = 1
vs_stub.RGB = 2
vs_stub.YUV = 3
vs_stub.core = FakeCore()
sys.modules["vapoursynth"] = vs_stub

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "include"))
import vk_runtime  # noqa: E402


class TestVkRuntimeAvs(unittest.TestCase):
    def setUp(self):
        vk_runtime._VK_AVS_LOADED.clear()
        vs_stub.core = FakeCore()

    def test_vk_avs_load_is_idempotent_per_core_and_reloads_on_new_core(self):
        with tempfile.TemporaryDirectory() as tmp:
            dll = Path(tmp) / "DeSpot.dll"
            dll.write_bytes(b"dll")
            first_core = vs_stub.core
            vk_runtime.vk_avs_load("DeSpot.dll", plugins_dir=tmp)
            vk_runtime.vk_avs_load(str(dll))
            self.assertEqual(len(first_core.avs.loaded), 1)

            second_core = FakeCore()
            vs_stub.core = second_core
            vk_runtime.vk_avs_load(str(dll))
            vk_runtime.vk_avs_load("DeSpot.dll", plugins_dir=tmp)
            self.assertEqual(len(second_core.avs.loaded), 1)

    def test_vk_avs_load_uses_environment_id_when_available(self):
        with tempfile.TemporaryDirectory() as tmp:
            dll = Path(tmp) / "DeSpot.dll"
            dll.write_bytes(b"dll")
            env_state = types.SimpleNamespace(env_id=1)
            vs_stub.get_current_environment = lambda: env_state
            try:
                vk_runtime.vk_avs_load(str(dll))
                vk_runtime.vk_avs_load(str(dll))
                self.assertEqual(len(vs_stub.core.avs.loaded), 1)

                env_state.env_id = 2
                vk_runtime.vk_avs_load(str(dll))
                vk_runtime.vk_avs_load(str(dll))
                self.assertEqual(len(vs_stub.core.avs.loaded), 2)
            finally:
                delattr(vs_stub, "get_current_environment")

    def test_vk_avs_call_converts_to_8bit_and_restores(self):
        with tempfile.TemporaryDirectory() as tmp:
            dll = Path(tmp) / "DeSpot.dll"
            dll.write_bytes(b"dll")
            clip = FakeClip(fmt_id=100, bits=16)
            out = vk_runtime.vk_avs_call(clip, "DeSpot", plugin=str(dll), depth=8, compatpack=True, p1=24)
            self.assertEqual(vs_stub.core.avs.calls, [(8, {"p1": 24, "compatpack": True})])
            self.assertEqual(out.format.id, 100)
            self.assertEqual(out.format.bits_per_sample, 16)

    def test_missing_avs_namespace_raises_clear_error(self):
        delattr(vs_stub.core, "avs")
        with self.assertRaises(FakeError):
            vk_runtime.vk_avs_load("anything.dll")


if __name__ == "__main__":
    unittest.main()
