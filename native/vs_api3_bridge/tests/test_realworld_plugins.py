#!/usr/bin/env python3
"""
Real-world VapourSynth API 3 plugin regression suite running on VapourSynth R80+.

Gated on VS_API3_REALWORLD_DIR pointing to a directory containing API 3 plugins
(and any support libraries such as libfftw3*.dll / libzstd.dll). When unset,
the suite skips cleanly so standard CI runs without third-party binaries.
"""

from __future__ import annotations

import contextlib
import gc
import os
import pathlib
import shutil
import sys
import tempfile
import threading
import unittest
from typing import Callable, Iterator

import vapoursynth as vs

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "tools"))
import vs_api3_wrap  # noqa: E402


class _RealworldPolicy(vs.EnvironmentPolicy):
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

    def create_isolated_env(self) -> tuple[vs.EnvironmentData, vs.Environment]:
        flags = int(vs.CoreCreationFlags.ENABLE_FRAME_REF_DEBUG) | int(vs.CoreCreationFlags.DISABLE_AUTO_LOADING)
        ed = self.api.create_environment(flags)
        self.live.add(ed)
        return ed, self.api.wrap_environment(ed)

    def destroy_isolated_env(self, ed: vs.EnvironmentData) -> None:
        if ed in self.live:
            self.live.remove(ed)
            if getattr(self.local, "current", None) is ed:
                self.local.current = None
            self.api.destroy_environment(ed)


_POLICY = _RealworldPolicy()


def _ensure_policy() -> None:
    if not vs.has_policy():
        vs.register_policy(_POLICY)


def resolve_build_dir() -> pathlib.Path:
    env = os.environ.get("VS_BRIDGE_BUILD_DIR")
    if env:
        return pathlib.Path(env).resolve()
    return (REPO_ROOT / "build").resolve()


def _gradient_clip(core: vs._CoreProxy, fmt: vs.PresetVideoFormat = vs.YUV420P8, length: int = 5) -> vs.VideoNode:
    base = core.std.BlankClip(format=fmt, width=64, height=64, length=length, color=[64, 128, 128] if "YUV" in fmt.name else [64])
    return core.std.Expr(base, ["x 2 *"])


class RealWorldApi3PluginTests(unittest.TestCase):
    realworld_dir: pathlib.Path
    build_dir: pathlib.Path
    ext: str
    shared_tmp: tempfile.TemporaryDirectory[str]
    compat_dir: pathlib.Path
    wrapped_by_name: dict[str, pathlib.Path]
    support_libs: list[pathlib.Path]

    @classmethod
    def setUpClass(cls) -> None:
        raw_dir = os.environ.get("VS_API3_REALWORLD_DIR", "").strip()
        if not raw_dir or not pathlib.Path(raw_dir).is_dir():
            raise unittest.SkipTest("VS_API3_REALWORLD_DIR not set; skipping real-world API 3 plugin regression tests")

        _ensure_policy()
        cls.realworld_dir = pathlib.Path(raw_dir).resolve()
        cls.build_dir = resolve_build_dir()
        cls.ext = vs_api3_wrap.lib_ext()

        dlls = sorted(cls.realworld_dir.rglob(f"*{cls.ext}"))
        api3_bins = [p for p in dlls if vs_api3_wrap.inspect_binary(p).status == "api3_bridgeable"]
        cls.support_libs = [p for p in dlls if vs_api3_wrap.inspect_binary(p).status == "support_library"]

        cls.shared_tmp = tempfile.TemporaryDirectory(prefix="vs_bridge_rw_", ignore_cleanup_errors=True)
        cls.compat_dir = pathlib.Path(cls.shared_tmp.name) / "api3_compat"
        shimmed = vs_api3_wrap.wrap_plugins(api3_bins, cls.compat_dir, cls.build_dir, copy_targets=True)
        for sup in cls.support_libs:
            shutil.copy2(sup, cls.compat_dir / sup.name)
            shutil.copy2(sup, cls.compat_dir / "targets" / sup.name)
        for asset in sorted(cls.realworld_dir.rglob("*.bin")):
            shutil.copy2(asset, cls.compat_dir / "targets" / asset.name)

        if hasattr(os, "add_dll_directory"):
            os.add_dll_directory(str(cls.compat_dir))
            os.add_dll_directory(str(cls.compat_dir / "targets"))

        cls.wrapped_by_name = {p.name: p for p in shimmed}

    @classmethod
    def tearDownClass(cls) -> None:
        if hasattr(cls, "shared_tmp"):
            cls.shared_tmp.cleanup()

    @contextlib.contextmanager
    def _core_with(self, *plugin_names: str) -> Iterator[vs._CoreProxy]:
        ed, env = _POLICY.create_isolated_env()
        try:
            with env.use():
                core = vs.core
                for name in plugin_names:
                    self.assertIn(name, self.wrapped_by_name, f"Missing API 3 plugin {name} in {self.realworld_dir}")
                    core.std.LoadPlugin(path=str(self.wrapped_by_name[name]))
                yield core
        finally:
            gc.collect()
            _POLICY.destroy_isolated_env(ed)

    def _run_plugin_case(
        self,
        plugin_name: str,
        build_clip: Callable[[vs._CoreProxy], vs.VideoNode],
        frames: tuple[int, ...] = (0, 1, 2),
        check_props_only: bool = False,
    ) -> None:
        if plugin_name not in self.wrapped_by_name:
            self.skipTest(f"{plugin_name} not present in {self.realworld_dir}")
        with self._core_with(plugin_name) as core:
            out = build_clip(core)
            for idx in frames:
                f = out.get_frame(idx)
                self.assertGreater(f.width, 0)
                self.assertGreater(f.height, 0)
                if not check_props_only:
                    _ = int(f[0][0, 0])
                del f
            del out

    # --- The 6 unreplaced VapourKit API 3 plugins ---

    def test_libmotionmask(self) -> None:
        self._run_plugin_case(
            "libmotionmask.dll",
            lambda c: c.motionmask.MotionMask(clip=_gradient_clip(c, vs.YUV420P8)),
        )

    def test_retinex(self) -> None:
        self._run_plugin_case(
            "Retinex.dll",
            lambda c: c.retinex.MSRCP(input=_gradient_clip(c, vs.YUV444P8)),
        )

    def test_eedi2(self) -> None:
        self._run_plugin_case(
            "EEDI2.dll",
            lambda c: c.eedi2.EEDI2(clip=_gradient_clip(c, vs.YUV420P8), field=1),
        )

    def test_neo_f3kdb(self) -> None:
        self._run_plugin_case(
            "neo-f3kdb.dll",
            lambda c: c.neo_f3kdb.Deband(clip=_gradient_clip(c, vs.YUV420P8)),
        )

    def test_libmvtools_sf_em64t(self) -> None:
        def _build(c: vs._CoreProxy) -> vs.VideoNode:
            clip = c.std.BlankClip(format=vs.YUV420PS, width=64, height=64, length=5, color=[0.5, 0.0, 0.0])
            sup = c.mvsf.Super(clip=clip)
            bv = c.mvsf.Analyse(super=sup, isb=True)
            fv = c.mvsf.Analyse(super=sup, isb=False)
            return c.mvsf.Degrain1(clip=clip, super=sup, mvbw=bv, mvfw=fv)

        self._run_plugin_case("libmvtools_sf_em64t.dll", _build)

    def test_libtedgemask(self) -> None:
        self._run_plugin_case(
            "libtedgemask.dll",
            lambda c: c.tedgemask.TEdgeMask(clip=_gradient_clip(c, vs.YUV420P8)),
        )

    # --- CPU-capable API 3 plugins (PyPI-replaced in VapourKit, still valid bridge test coverage) ---

    def test_adaptivegrain_rs(self) -> None:
        self._run_plugin_case(
            "adaptivegrain_rs.dll",
            lambda c: c.adg.Mask(clip=c.std.PlaneStats(_gradient_clip(c, vs.YUV420P8))),
        )

    def test_autocrop(self) -> None:
        def _build(c: vs._CoreProxy) -> vs.VideoNode:
            clip = _gradient_clip(c, vs.YUV420P8)
            return c.acrop.CropValues(clip=clip)

        with self._core_with("autocrop.dll") as core:
            out = _build(core)
            f = out.get_frame(0)
            self.assertIn("CropBottomValue", f.props)
            del f, out

    def test_bm3d_cpu(self) -> None:
        def _build(c: vs._CoreProxy) -> vs.VideoNode:
            clip = c.std.BlankClip(format=vs.YUV444PS, width=64, height=64, length=3, color=[0.4, 0.0, 0.0])
            return c.bm3d.Basic(input=clip, sigma=[3.0, 0.0, 0.0])

        self._run_plugin_case("BM3D.dll", _build, frames=(0, 1))

    def test_cas(self) -> None:
        self._run_plugin_case(
            "CAS.dll",
            lambda c: c.cas.CAS(clip=_gradient_clip(c, vs.YUV420P8), sharpness=0.5),
        )

    def test_dctfilter(self) -> None:
        self._run_plugin_case(
            "dctfilter.dll",
            lambda c: c.dctf.DCTFilter(clip=_gradient_clip(c, vs.YUV420P8), factors=[1.0] * 8),
        )

    def test_dfttest2_cpu(self) -> None:
        def _build(c: vs._CoreProxy) -> vs.VideoNode:
            clip = c.std.BlankClip(format=vs.YUV420P8, width=64, height=64, length=3, color=[80, 128, 128])
            return c.dfttest2_cpu.DFTTest(
                clip=clip,
                window=[1.0] * 256,
                window_freq=[1.0] * 144,
                sigma=[1.0] * 144,
                sigma2=1.0,
                pmin=0.0,
                pmax=1.0,
                filter_type=0,
                block_size=16,
                block_step=8,
            )

        self._run_plugin_case("dfttest2_cpu.dll", _build, frames=(0, 1))

    def test_libawarpsharp2(self) -> None:
        self._run_plugin_case(
            "libawarpsharp2.dll",
            lambda c: c.warp.AWarpSharp2(clip=_gradient_clip(c, vs.YUV420P8)),
        )

    def test_libfillborders(self) -> None:
        self._run_plugin_case(
            "libfillborders.dll",
            lambda c: c.fb.FillBorders(clip=_gradient_clip(c, vs.YUV420P8), left=2, right=2, top=2, bottom=2),
        )

    def test_libmvtools(self) -> None:
        def _build(c: vs._CoreProxy) -> vs.VideoNode:
            clip = _gradient_clip(c, vs.YUV420P8)
            sup = c.mv.Super(clip=clip)
            bv = c.mv.Analyse(super=sup, isb=True)
            fv = c.mv.Analyse(super=sup, isb=False)
            return c.mv.Degrain1(clip=clip, super=sup, mvbw=bv, mvfw=fv)

        self._run_plugin_case("libmvtools.dll", _build)

    def test_libsangnom(self) -> None:
        self._run_plugin_case(
            "libsangnom.dll",
            lambda c: c.sangnom.SangNom(clip=_gradient_clip(c, vs.YUV420P8)),
        )

    def test_libscxvid(self) -> None:
        self._run_plugin_case(
            "libscxvid.dll",
            lambda c: c.scxvid.Scxvid(clip=_gradient_clip(c, vs.YUV420P8)),
        )

    def test_vsnlm_ispc(self) -> None:
        self._run_plugin_case(
            "vsnlm_ispc.dll",
            lambda c: c.nlm_ispc.NLMeans(clip=_gradient_clip(c, vs.YUV420P8)),
            frames=(0, 1),
        )

    def test_vsznedi3(self) -> None:
        weights_bin = self.compat_dir / "targets" / "nnedi3_weights.bin"
        self._run_plugin_case(
            "vsznedi3.dll",
            lambda c: c.znedi3.nnedi3(
                clip=_gradient_clip(c, vs.YUV420P8),
                field=1,
                x_nnedi3_weights_bin=str(weights_bin),
            ),
            frames=(0, 1),
        )

    def test_wnnm(self) -> None:
        def _build(c: vs._CoreProxy) -> vs.VideoNode:
            clip = c.std.BlankClip(format=vs.YUV420PS, width=64, height=64, length=3, color=[0.4, 0.0, 0.0])
            return c.wnnm.WNNM(clip=clip, sigma=[3.0, 0.0, 0.0])

        self._run_plugin_case("wnnm.dll", _build, frames=(0, 1))

    # --- GPU/CUDA API 3 plugins: verify load + namespace registration (rendering requires NVIDIA CUDA GPU) ---

    def test_cuda_plugins_load_namespaces(self) -> None:
        expected_ns = {
            "BilateralGPU_RTC.dll": "bilateralgpu_rtc",
            "bm3dcuda_rtc.dll": "bm3dcuda_rtc",
            "fgrain_cuda.dll": "fgrain_cuda",
            "vsnlm_cuda.dll": "nlm_cuda",
        }
        present = [k for k in expected_ns if k in self.wrapped_by_name]
        if not present:
            self.skipTest("No CUDA API 3 DLLs present")
        with self._core_with(*present) as core:
            namespaces = {p.namespace for p in core.plugins()}
            for name in present:
                self.assertIn(expected_ns[name], namespaces)


if __name__ == "__main__":
    unittest.main(verbosity=2)
