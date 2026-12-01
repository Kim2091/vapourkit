# vs-api3-bridge

Generic C++20 compatibility bridge enabling legacy **VapourSynth API 3** plugins (`VapourSynthPluginInit`) to load and run cleanly inside **VapourSynth R80+ (API 4)** cores.

> VapourSynth R80 removed the built-in API 3 plugin loader and `getVapourSynthAPI(3)`. `vs_api3_bridge` restores compatibility for legacy closed-source or unmaintained API 3 plugins without recompiling them.

## Architecture

Public VapourSynth API 4 allows only one `configPlugin()` call per shared library loaded by the core, so a single bridge binary cannot register multiple plugin namespaces (`core.retinex`, `core.motionmask`, `core.mvsf`, etc.) directly.

Instead, `vs-api3-bridge` splits the bridge into two small binaries:

1. **`vs_api3_bridge.dll` / `vs_api3_bridge.so`**:
   - Implements the complete VapourSynth 3.6 `VSAPI` table (all 77 function pointers) on top of API 4 (`VapourSynth4.h`, targeting `VS_MAKE_VERSION(4, 0)` for R55–R82+ compatibility).
   - Translates filter lifecycle calls (`createFilter` / `setVideoInfo` -> `createVideoFilter2`), `activationReason`, `nfNoCache` / `nfMakeLinear` catch-up caching, canonical `VSFormat` / `VSVideoInfo` tables, variable-format & variable-dimension clips, multi-output filters (`getOutputIndex`), thread-local dynamic dependency tracking across internal `invoke()` calls, and API 3 -> API 4 `format` ID remapping.
2. **`vs_api3_shim.dll` / `vs_api3_shim.so`** (~14 KB):
   - Copied once per wrapped API 3 plugin (e.g. `api3_compat/Retinex.dll`) alongside an empty `manifest.vs` so VapourSynth's loader treats the folder as isolated proxy plugins.
   - On `VapourSynthPluginInit2`, it resolves the real API 3 target in `targets/<name>.dll` (or via a `<stem>.api3target` sidecar path for out-of-place targets), loads it, and invokes its `VapourSynthPluginInit` entry point with the bridge's `VSConfigPlugin` and `VSRegisterFunction` callbacks.

The first time a script calls a bridged plugin, the bridge logs a warning on that core, once per plugin namespace: `API 3 plugin in use: <namespace> (<name>). It runs through Vapourkit's compatibility bridge and may not work correctly; ...`. Vapourkit reads it from vspipe and preview output (`electron/api3UseWarning.ts`) to tell the user.

```
api3_compat/
├── manifest.vs
├── vs_api3_bridge.dll       # Shared bridge runtime
├── Retinex.dll              # Copy of vs_api3_shim.dll
├── vsmigx.dll               # Copy of vs_api3_shim.dll
├── vsmigx.api3target        # Sidecar: ..\migx\vsmigx.dll
└── targets/
    └── Retinex.dll          # Real unmodified API 3 binary (and optional asset files)
```

## CLI Tool (`tools/vs_api3_wrap.py`)

Zero-dependency Python 3 utility for PE (Windows) and ELF64 (Linux) inspection and wrapping:

```bash
# Inspect binaries to classify API 4 vs bridgeable API 3 vs direct getVapourSynthAPI importers
python tools/vs_api3_wrap.py inspect path/to/*.dll

# Wrap API 3 plugins into an api3_compat directory (copies bridge, shim, and targets)
python tools/vs_api3_wrap.py wrap path/to/Retinex.dll path/to/EEDI2.dll -o ./api3_compat -b ./build

# Or reference target in-place via <stem>.api3target instead of copying the target binary
python tools/vs_api3_wrap.py wrap path/to/vsmigx.dll -o ./api3_compat -b ./build --sidecar-only

# Remove a wrapped shim (and its sidecar or targets/ copy)
python tools/vs_api3_wrap.py unwrap ./api3_compat/Retinex.dll
```

## Building

Requires a C++20 compiler, Meson, and Ninja.

### Windows (x64, Visual Studio 2022 Developer Command Prompt)

```bat
meson setup build --buildtype=release -Dbuild_tests=true
ninja -C build
```

### Linux (x86_64, GCC / Clang)

```bash
meson setup build --buildtype=release -Dbuild_tests=true
ninja -C build
```

Outputs: `build/vs_api3_bridge.{dll,so}`, `build/vs_api3_shim.{dll,so}`, and (when `-Dbuild_tests=true`) `build/api3_conformance_plugin.{dll,so}`.

## Verification

### 1. Synthetic API 3 Conformance Suite (`tests/test_conformance.py`)

`tests/api3_conformance_plugin.cpp` compiles solely against the unmodified VapourSynth R79 C header (`tests/vendor/VapourSynth_R79.h`) and runs on VapourSynth R82 with `ENABLE_FRAME_REF_DEBUG | DISABLE_AUTO_LOADING`:

- **15 / 15 tests passing** on Linux x86_64 (`VapourSynth R82`, zero frame-ref leaks), run by Vapourkit's CI on every push; the original 14 also pass on Windows x64:
  - Core info pointer stability (`getCoreInfo`, `getCoreInfo2`), plugin/function enumeration (`getPlugins`, `getFunctions`, `getPluginById`, `getPluginByNs`, `getPluginPath`), dynamic `registerFunction`
  - Format presets & custom `registerFormat` caching + validation
  - Full `VSMap` / frame property coverage (`paReplace`, `paAppend`, `paTouch`, int/float arrays, binary data, `error=nullptr` reads, `peUnset`/`peType`/`peIndex` normalization)
  - `createFunc` / `cloneFuncRef` / `callFunc` / `freeFunc` lifecycle
  - All 4 `VSFilterMode`s (`fmParallel`, `fmParallelRequests`, `fmUnordered`, `fmSerial`) + `nfNoCache`
  - Temporal neighbor requests (`requestFrameFilter`, `getFrameFilter`, `releaseFrameEarly`)
  - Multi-clip (`clip[]`) + internal `invoke()` dynamic dependency tracking + `newVideoFrame2` + `copyFrameProps`
  - Dependency-free `nfMakeLinear` sequential catch-up source
  - Variable-format (`format=nullptr`) & variable-dimension (`width=0, height=0`) clips
  - Multi-output (`numOutputs=2`, `getOutputIndex`) with single `VSFilterFree` on final release
  - Synchronous `getFrame` and asynchronous `getFrameAsync`
  - Error propagation (`setError`, `setFilterError`, `arError`) & log handlers (`addMessageHandler`, `removeMessageHandler`, legacy `setMessageHandler`)
  - 120-frame multi-threaded stress test
  - `getVideoInfo` on an optional clip that was not passed answers `NULL` (BilateralGPU asks before checking)
  - Calling a bridged plugin logs one "API 3 plugin in use" warning per core, again on a new core at a reused address

### 2. Real-World API 3 Plugin Suite (`tests/test_realworld_plugins.py`)

Tested locally on Windows x64 against VapourSynth R82 (`ENABLE_FRAME_REF_DEBUG | DISABLE_AUTO_LOADING`) across **all 24 API 3 plugins** from VapourKit's legacy plugin bundle:

| Category | Plugins | Status on R82 |
| --- | --- | --- |
| Unreplaced legacy plugins (6) | `libmotionmask.dll`, `Retinex.dll`, `EEDI2.dll`, `neo-f3kdb.dll`, `libmvtools_sf_em64t.dll`, `libtedgemask.dll` | **6 / 6 load + render frames** |
| CPU API 3 plugins (14) | `adaptivegrain_rs.dll`, `autocrop.dll`, `BM3D.dll`, `CAS.dll`, `dctfilter.dll`, `dfttest2_cpu.dll`, `libawarpsharp2.dll`, `libfillborders.dll`, `libmvtools.dll`, `libsangnom.dll`, `libscxvid.dll`, `vsnlm_ispc.dll`, `vsznedi3.dll`, `wnnm.dll` | **14 / 14 load + render frames** |
| CUDA API 3 plugins (4) | `BilateralGPU_RTC.dll`, `bm3dcuda_rtc.dll`, `fgrain_cuda.dll`, `vsnlm_cuda.dll` | **4 / 4 load + register namespaces** (GPU execution requires NVIDIA CUDA GPU) |

> The real-world suite needs the Windows plugin bundle, so it runs by hand. On Linux, Vapourkit bridges the API 3 plugins it installs (see `electron/api3Bridge.ts`).

## Known Limitations

- **Direct `getVapourSynthAPI(3)` importers**: Plugins that statically import `getVapourSynthAPI` from `VapourSynth.dll` / `libvapoursynth.so` (rather than using the `VSAPI *` pointer passed to `VSPublicFunction` / `VSFilterGetFrame`) cannot be intercepted by shim loading. `tools/vs_api3_wrap.py inspect` flags these upfront as `api3_direct_core_import`.
- **Legacy compatibility pixel formats**: API 3 `cmCompat` (`pfCompatBGR32`, `pfCompatYUY2`) formats were removed in API 4 and are rejected cleanly (`nullptr`).
- **`arFrameReady` / `queryCompletedFrame`**: VapourSynth API 4 coalesces frame readiness to `arAllFramesReady`; filters relying on incremental per-dependency `arFrameReady` callbacks receive `arAllFramesReady` once all requested frames are ready (`queryCompletedFrame` returns `nullptr` / `-1`).

## License

GNU Lesser General Public License v2.1 (LGPL-2.1). See [LICENSE](LICENSE). Bundled VapourSynth C headers are Copyright (c) Fredrik Mellbin under LGPL-2.1.
