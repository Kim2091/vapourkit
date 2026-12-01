#!/usr/bin/env python3
"""
Comprehensive conformance test suite for vs_api3_bridge running on VapourSynth API 4 (R80+).

Requires:
  - VapourSynth Python package (`pip install VapourSynth`)
  - Built binaries (`vs_api3_bridge`, `vs_api3_shim`, `api3_conformance_plugin`) in VS_BRIDGE_BUILD_DIR (default: <repo>/build)
"""

from __future__ import annotations

import concurrent.futures
import contextlib
import os
import pathlib
import sys
import tempfile
import threading
import unittest
from typing import Iterator

import vapoursynth as vs

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "tools"))
import vs_api3_wrap  # noqa: E402


class _IsolatedDebugPolicy(vs.EnvironmentPolicy):
    def on_policy_registered(self, special_api: vs.EnvironmentPolicyAPI) -> None:
        self.api = special_api
        self.local = threading.local()
        self.live: set[vs.EnvironmentData] = set()

    def on_policy_cleared(self) -> None:
        for ed in list(self.live):
            self.api.destroy_environment(ed)
        self.live.clear()
        self.local.current = None

    def get_current_environment(self) -> vs.EnvironmentData | None:
        return getattr(self.local, "current", None)

    def set_environment(self, env: vs.EnvironmentData | None) -> vs.EnvironmentData | None:
        prev = getattr(self.local, "current", None)
        self.local.current = env
        return prev

    def is_alive(self, env: vs.EnvironmentData) -> bool:
        return env in self.live

    def create_debug_env(self) -> tuple[vs.EnvironmentData, vs.Environment]:
        flags = int(vs.CoreCreationFlags.ENABLE_FRAME_REF_DEBUG) | int(vs.CoreCreationFlags.DISABLE_AUTO_LOADING)
        ed = self.api.create_environment(flags)
        self.live.add(ed)
        return ed, self.api.wrap_environment(ed)

    def destroy_debug_env(self, ed: vs.EnvironmentData) -> None:
        if ed in self.live:
            self.live.remove(ed)
            if getattr(self.local, "current", None) is ed:
                self.local.current = None
            self.api.destroy_environment(ed)


_POLICY = _IsolatedDebugPolicy()
if not vs.has_policy():
    vs.register_policy(_POLICY)


def resolve_build_dir() -> pathlib.Path:
    env = os.environ.get("VS_BRIDGE_BUILD_DIR")
    if env:
        return pathlib.Path(env).resolve()
    return (REPO_ROOT / "build").resolve()


class Api3BridgeConformanceTests(unittest.TestCase):
    build_dir: pathlib.Path
    ext: str
    shared_tmp: tempfile.TemporaryDirectory[str]
    shimmed_plugin: pathlib.Path

    @classmethod
    def setUpClass(cls) -> None:
        cls.build_dir = resolve_build_dir()
        cls.ext = vs_api3_wrap.lib_ext()
        cls.plugin_bin = cls.build_dir / f"api3_conformance_plugin{cls.ext}"
        if not cls.plugin_bin.is_file():
            raise unittest.SkipTest(f"Missing {cls.plugin_bin} (build with -Dbuild_tests=true)")
        cls.shared_tmp = tempfile.TemporaryDirectory(prefix="vs_bridge_test_", ignore_cleanup_errors=True)
        compat_dir = pathlib.Path(cls.shared_tmp.name) / "api3_compat"
        cls.shimmed_plugin = vs_api3_wrap.wrap_plugins([cls.plugin_bin], compat_dir, cls.build_dir, copy_targets=True)[0]

    @classmethod
    def tearDownClass(cls) -> None:
        if hasattr(cls, "shared_tmp"):
            cls.shared_tmp.cleanup()

    @contextlib.contextmanager
    def _new_core(self) -> Iterator[vs._CoreProxy]:
        ed, env = _POLICY.create_debug_env()
        try:
            with env.use():
                core = vs.core
                self.assertEqual(core.flags & int(vs.CoreCreationFlags.ENABLE_FRAME_REF_DEBUG), int(vs.CoreCreationFlags.ENABLE_FRAME_REF_DEBUG))
                core.std.LoadPlugin(path=str(self.shimmed_plugin))
                yield core
        finally:
            import gc
            gc.collect()
            _POLICY.destroy_debug_env(ed)

    def test_inspect_wrap_unwrap_cli(self) -> None:
        ins_plugin = vs_api3_wrap.inspect_binary(self.plugin_bin)
        self.assertEqual(ins_plugin.status, "api3_bridgeable")
        self.assertFalse(ins_plugin.imports_get_vs_api)

        ins_shim = vs_api3_wrap.inspect_binary(self.build_dir / f"vs_api3_shim{self.ext}")
        self.assertEqual(ins_shim.status, "api4")

        ins_bridge = vs_api3_wrap.inspect_binary(self.build_dir / f"vs_api3_bridge{self.ext}")
        self.assertEqual(ins_bridge.status, "support_library")

        with tempfile.TemporaryDirectory(prefix="vs_wrap_cli_") as td:
            out_dir = pathlib.Path(td) / "compat"
            shimmed = vs_api3_wrap.wrap_plugins([self.plugin_bin], out_dir, self.build_dir, copy_targets=False)
            sidecar = shimmed[0].with_suffix(".api3target")
            self.assertTrue(sidecar.is_file())
            self.assertEqual(sidecar.read_text(encoding="utf-8").strip(), str(self.plugin_bin.resolve()))
            vs_api3_wrap.unwrap_plugin(shimmed[0])
            self.assertFalse(shimmed[0].exists())
            self.assertFalse(sidecar.exists())

    def test_metainfo_and_dynamic_register(self) -> None:
        with self._new_core() as core:
            res = core.api3test.MetaInfo()
            self.assertEqual(res["ok"], 1)
            self.assertIn(b"api3_conformance_plugin", res["plugin_path"])
            ping = core.api3test.DynamicPing(x=8)
            self.assertEqual(ping["ok"], 1)
            self.assertEqual(ping["value"], 50)

    def test_warns_once_per_core_when_a_bridged_function_runs(self) -> None:
        for _ in range(2):
            with self._new_core() as core:
                messages: list[tuple[int, str]] = []
                handle = core.add_log_handler(lambda mt, msg: messages.append((int(mt), msg)))
                try:
                    core.api3test.MetaInfo()
                    core.api3test.MetaInfo()
                    core.api3test.Formats()
                finally:
                    core.remove_log_handler(handle)
                uses = [m for m in messages if "API 3 plugin in use: api3test" in m[1]]
                self.assertEqual(len(uses), 1, messages)
                self.assertEqual(uses[0][0], int(vs.MESSAGE_TYPE_WARNING))

    def test_video_info_of_missing_optional_clip(self) -> None:
        with self._new_core() as core:
            missing = core.api3test.OptionalClipInfo()
            self.assertEqual(missing["ok"], 1)
            self.assertEqual(missing["passed"], 0)
            clip = core.std.BlankClip(format=vs.YUV420P8, width=48, height=32, length=1)
            given = core.api3test.OptionalClipInfo(ref=clip)
            self.assertEqual(given["ok"], 1)
            self.assertEqual(given["passed"], 1)
            self.assertEqual(given["width"], 48)

    def test_formats_and_maps(self) -> None:
        with self._new_core() as core:
            fres = core.api3test.Formats()
            self.assertEqual(fres["ok"], 1)
            mres = core.api3test.MapAndProps()
            self.assertEqual(mres["ok"], 1)

    def test_func_ref_lifecycle(self) -> None:
        with self._new_core() as core:
            clip = core.std.BlankClip(format=vs.YUV420P8, width=32, height=32, length=3)
            res = core.api3test.FuncTest(clip=clip)
            self.assertEqual(res["ok"], 1)
            self.assertEqual(res["scaled"], 21)
            self.assertEqual(res["freed_delta"], 1)

    def test_all_filter_modes_and_nocache(self) -> None:
        with self._new_core() as core:
            before = core.api3test.GetCounters()["filter_free"]
            base = core.std.BlankClip(format=vs.GRAY8, width=32, height=32, length=5, color=[10])
            for mode in range(4):
                no_cache = 1 if mode == 1 else 0
                out = core.api3test.FilterModes(clip=base, mode=mode, no_cache=no_cache)
                f = out.get_frame(2)
                expected = 10 + (mode + 1) * 5
                self.assertEqual(f[0][0, 0], expected)
                self.assertEqual(f.props["_BridgeModeOffset"], (mode + 1) * 5)
                del f
                del out
            import gc
            gc.collect()
            after = core.api3test.GetCounters()["filter_free"]
            self.assertEqual(after - before, 4)

    def test_temporal_blend_and_release_early(self) -> None:
        with self._new_core() as core:
            c0 = core.std.BlankClip(format=vs.GRAY8, width=32, height=32, length=1, color=[30])
            c1 = core.std.BlankClip(format=vs.GRAY8, width=32, height=32, length=1, color=[60])
            c2 = core.std.BlankClip(format=vs.GRAY8, width=32, height=32, length=1, color=[90])
            seq = c0 + c1 + c2
            out = core.api3test.TemporalBlend(clip=seq)
            f0 = out.get_frame(0)  # (30 + 30 + 60 + 1)//3 = 40
            f1 = out.get_frame(1)  # (30 + 60 + 90 + 1)//3 = 60
            f2 = out.get_frame(2)  # (60 + 90 + 90 + 1)//3 = 80
            self.assertEqual(f0[0][0, 0], 40)
            self.assertEqual(f1[0][0, 0], 60)
            self.assertEqual(f2[0][0, 0], 80)

    def test_multiclip_invoke_newvideoframe2_copyprops(self) -> None:
        with self._new_core() as core:
            a = core.std.BlankClip(format=vs.YUV420P8, width=32, height=32, length=3, color=[55, 11, 22])
            b = core.std.BlankClip(format=vs.YUV420P8, width=32, height=32, length=3, color=[99, 144, 33])
            out = core.api3test.MultiClipAndInvoke(clips=[a, b])
            f = out.get_frame(1)
            self.assertEqual(f[0][0, 0], 55)   # shared from a plane 0
            self.assertEqual(f[1][0, 0], 144)  # shared from b plane 1
            self.assertEqual(f[2][0, 0], 200)  # copied from hidden BlankClip plane 2
            self.assertNotIn("_StaleProp", f.props)  # cleared by copyFrameProps!
            self.assertEqual(f.props["_MultiClipDone"], 1)

    def test_linear_source_catchup(self) -> None:
        with self._new_core() as core:
            src = core.api3test.LinearSource(length=16)
            f0 = src.get_frame(0)
            self.assertEqual(f0[0][0, 0], 0)
            f4 = src.get_frame(4)
            self.assertEqual(f4[0][0, 0], 4)
            self.assertEqual(f4.props["_FrameNum"], 4)
            self.assertEqual(f4.props["_LinearSeqOk"], 1)

    def test_variable_format_and_dimensions(self) -> None:
        with self._new_core() as core:
            v = core.api3test.VariableClip()
            f_even = v.get_frame(0)
            self.assertEqual((f_even.width, f_even.height), (32, 32))
            self.assertEqual(f_even.format.id, vs.GRAY8)
            self.assertEqual(f_even[0][0, 0], 77)

            f_odd = v.get_frame(1)
            self.assertEqual((f_odd.width, f_odd.height), (64, 48))
            self.assertEqual(f_odd.format.id, vs.YUV420P8)
            self.assertEqual(f_odd[0][0, 0], 100)
            self.assertEqual(f_odd[2][0, 0], 120)

    def test_multi_output_and_single_free(self) -> None:
        with self._new_core() as core:
            import gc
            before = core.api3test.GetCounters()["multi_free"]
            base = core.std.BlankClip(format=vs.GRAY8, width=32, height=32, length=3, color=[50])
            outs = core.api3test.MultiOutput(clip=base)
            self.assertEqual(len(outs), 2)
            c0, c1 = outs
            del outs
            f0 = c0.get_frame(0)
            f1 = c1.get_frame(0)
            self.assertEqual(f0[0][0, 0], 60)
            self.assertEqual(f0.props["_OutIdx"], 0)
            self.assertEqual(f1[0][0, 0], 70)
            self.assertEqual(f1.props["_OutIdx"], 1)
            del f0, f1, c0
            gc.collect()
            mid = core.api3test.GetCounters()["multi_free"]
            self.assertEqual(mid, before)  # Still alive while c1 exists
            del c1
            gc.collect()
            after = core.api3test.GetCounters()["multi_free"]
            self.assertEqual(after - before, 1)  # Freed exactly once!

    def test_sync_and_async(self) -> None:
        with self._new_core() as core:
            base = core.std.BlankClip(format=vs.GRAY8, width=16, height=16, length=2, color=[123])
            res = core.api3test.SyncAndAsync(clip=base)
            self.assertEqual(res["ok"], 1)
            self.assertEqual(res["pixel"], 123)

    def test_errors_and_ar_error(self) -> None:
        with self._new_core() as core:
            base = core.std.BlankClip(format=vs.GRAY8, width=16, height=16, length=2, color=[10])
            with self.assertRaisesRegex(vs.Error, "intentional public function error"):
                core.api3test.ErrorTest(stage=0)
            with self.assertRaisesRegex(vs.Error, "intentional filter init error"):
                core.api3test.ErrorTest(clip=base, stage=1)
            bad = core.api3test.ErrorTest(clip=base, stage=2)
            with self.assertRaisesRegex(vs.Error, "intentional getFrame error"):
                bad.get_frame(0)
            downstream = core.api3test.ErrorTest(clip=bad, stage=3)
            with self.assertRaisesRegex(vs.Error, "arError|intentional getFrame error"):
                downstream.get_frame(0)

    def test_logging_handlers(self) -> None:
        with self._new_core() as core:
            res = core.api3test.LogTest()
            self.assertEqual(res["ok"], 1)
            self.assertEqual(res["legacy_saw"], 1)

    def test_multithreaded_stress(self) -> None:
        with self._new_core() as core:
            base = core.std.BlankClip(format=vs.YUV420P8, width=64, height=64, length=120, color=[42, 128, 128])
            c = core.api3test.FilterModes(clip=base, mode=0)
            t = core.api3test.TemporalBlend(clip=c)

            def render_idx(i: int) -> int:
                f = t.get_frame(i)
                return int(f[0][0, 0])

            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
                vals = list(ex.map(render_idx, range(120)))
            self.assertTrue(all(v == 47 for v in vals))


if __name__ == "__main__":
    unittest.main(verbosity=2)
