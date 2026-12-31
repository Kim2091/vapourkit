// electron/vendorPackages.ts
//
// Everything vendor-specific about the Python package install that is NOT a
// backend. The inference backends themselves stay the source of truth for their
// own wheels (electron/providers/*/pipPackages()); this module only decides
// WHICH backends a machine gets (getBackendsForVendor) plus the torch flavor,
// the vsjetpack extras, the CUDA-only extras, the check-name list, and the
// purge of packages belonging to a different vendor.
//
// Pure functions only — no electron API calls at call time, so the install,
// check and uninstall paths can all share (and tests can exercise) them.

import { PYPI_EXTRA_INDEX_ARGS, VAPOURSYNTH_PIP_SPEC, VSVIEW_MIN_VERSION } from './constants';
import type { GpuVendor } from './gpuDetection';
import { getProvider, type BackendId } from './providers/registry';

import { normalizePackageName } from './packageNames';
import { ONNXRUNTIME_PIP_SPECS } from './onnxruntimePin';
import { HOST } from './platform/host';

export { normalizePackageName };

/** Normalized distribution name of a pip requirement spec ("vsjetpack[full]>=1" → "vsjetpack"). */
function distNameOf(spec: string): string {
  return normalizePackageName(spec.split(/[[<>=!~;\s]/)[0]);
}

/**
 * The bridge to the provider registry: which inference backends this vendor
 * gets installed. When another provider lands, extending vendor support is a
 * one-array edit here.
 */
export function getBackendsForVendor(vendor: GpuVendor, platform: NodeJS.Platform = HOST): BackendId[] {
  if (platform === 'linux') {
    // DirectML is Windows-only. NCNN/Vulkan is the Linux default for AMD and
    // everything else, and AMD users also get MIGraphX as an option (it needs
    // a system ROCm install, so never default). NVIDIA defaults to TensorRT,
    // as on Windows: NCNN's ONNX import cannot load 7 of the 12 bundled
    // models (TSPAN, FDAT/TFDAT, AnimeSharpV4, AnimeJaNai V2 and animefilm v3
    // fail to load or crash vspipe), while TensorRT builds and runs them.
    if (vendor === 'nvidia') return ['tensorrt', 'ncnn'];
    if (vendor === 'amd') return ['ncnn', 'migraphx'];
    return ['ncnn'];
  }
  if (platform === 'win32') {
    // NCNN is also available on Windows, giving every Windows GPU vendor a
    // Vulkan option alongside DirectML. NVIDIA retains TensorRT as its fastest
    // backend. MIGraphX is Linux-only (see its descriptor); leaving it out here
    // also stops the Windows runtime download and removes an installed one.
    if (vendor === 'nvidia') return ['tensorrt', 'directml', 'ncnn'];
    return ['directml', 'ncnn'];
  }
  // No NCNN on macOS: libvsncnn and libvsort each carry their own ONNX and
  // protobuf, macOS merges the exported C++ symbols of the two, and vsort then
  // crashes inside vsncnn's copy when it reads a model (SIGSEGV in
  // TensorShapeProto::CopyFrom, vs-mlrt 17.1.1). VapourSynth loads every
  // plugin it finds, so having the wheel installed is enough to break CoreML.
  if (platform === 'darwin') return ['coreml'];
  // Other platforms are not supported; never treat them as Linux.
  return [];
}

/** pip specs for every backend this vendor gets (composed from the providers). */
export function getBackendPipPackages(vendor: GpuVendor, platform: NodeJS.Platform = HOST): string[] {
  return getBackendsForVendor(vendor, platform).flatMap(id => getProvider(id).pipPackages(platform));
}

export interface TorchInstall {
  packages: string[];
  extraArgs: string[];
}

/**
 * PyTorch is only needed by the bundled (non-PyPI) vs_deepdeinterlace and
 * vs_grainsynth scripts.
 * NVIDIA gets the CUDA wheels; every other vendor gets CPU wheels — slow but
 * importable, which keeps the bundled filter templates working instead of
 * silently breaking them. On Windows the default PyPI torch is the CPU build;
 * on Linux it is the CUDA one, which drags in ~2 GB of nvidia-* and triton
 * wheels, so Linux takes the CPU index explicitly.
 */
export function getTorchInstall(vendor: GpuVendor, platform: NodeJS.Platform = HOST): TorchInstall {
  let extraArgs: string[] = [];
  if (vendor === 'nvidia') {
    extraArgs = ['--index-url', 'https://download.pytorch.org/whl/cu130'];
  } else if (platform === 'linux') {
    extraArgs = ['--index-url', 'https://download.pytorch.org/whl/cpu'];
  }
  return { packages: ['torch', 'torchvision'], extraArgs };
}

// 2.3.0 removed num_streams and 2.3.x carries the workaround for 50-series
// GPUs on TensorRT 11.2: with bicubic on compute 12.x, 2.2.0 caps the build
// workspace at 6GB and no tactic fits, so the engine never builds. A floor
// rather than a bare name so an install still sitting on 2.2.0 is upgraded.
const VS_UNDISTORT_SPEC = 'vs_undistort>=2.3.1';

/**
 * Packages installed with --no-deps for this vendor, after getPypiPackages.
 *
 * vs_undistort declares tensorrt-cu13 (a 3.8 GB wheel), cuda-python and
 * vapoursynth-mlrt-trt as hard requirements, but imports them only inside its
 * TensorRT backend. Off NVIDIA only the PyTorch backend can run, so its
 * dependencies are left out: they filled a Linux AMD user's disk mid-install,
 * and the vendor purge removes that stack on every reinstall anyway.
 */
export function getNoDepsPackages(vendor: GpuVendor): string[] {
  return vendor === 'nvidia' ? [] : [VS_UNDISTORT_SPEC];
}

/**
 * vsjetpack extras per vendor. `[full,nvidia]` pulls the CUDA plugin builds;
 * `[full,amd]` transitively includes gpu/cl/vulkan plus the HIP denoise
 * plugins; `[full,cl,vulkan]` is the vendor-neutral baseline (DirectML
 * inference still works — the directml provider pins mlrt-ort explicitly).
 * On a Mac the vulkan extra is left out, because it also installs the NCNN
 * plugin that crashes CoreML; getPypiPackages lists its other two plugins.
 */
function getVsJetpackSpec(vendor: GpuVendor): string {
  switch (vendor) {
    case 'nvidia':
      return `vsjetpack[full,nvidia]${VSJETPACK_CAP}`;
    case 'amd':
      return `vsjetpack[full,amd]${VSJETPACK_CAP}`;
    case 'apple':
      return `vsjetpack[full,cl]${VSJETPACK_CAP}`;
    default:
      return `vsjetpack[full,cl,vulkan]${VSJETPACK_CAP}`;
  }
}

/**
 * vsjetpack 3.0 (2026-11-06) changed APIs the bundled templates call: the
 * nl_means ISPC backend is gone (NLM Denoise), QTGMC's sharpen() lost
 * `clamp` (QTGMC _New_), and its denoise extras moved to
 * vapoursynth-mvutensils 10, whose AnalyseMany no longer takes the `fields`
 * argument vs_temporalfix passes (TemporalFix _Classic_). Every fresh install
 * since then got 3.0. The 2.x line keeps mvutensils < 10 and nlm-ispc.
 * Lift this once the templates are ported to 3.0. Launch reconciliation
 * reads the `<` bound, so an install that already took 3.0 is moved back.
 */
const VSJETPACK_CAP = '<3';

/**
 * The VapourSynth ecosystem installed from PyPI, minus the inference backend
 * wheels (those come from getBackendPipPackages, so the vs-mlrt pins live in
 * the provider modules only).
 */
export function getPypiPackages(vendor: GpuVendor, platform: NodeJS.Platform = HOST): string[] {
  const isNvidia = vendor === 'nvidia';
  const isLinux = platform === 'linux';
  const isMac = platform === 'darwin';
  return [
    VAPOURSYNTH_PIP_SPEC,
    // Included in launch-time requirement reconciliation as well as fresh installs.
    ...(isNvidia ? ONNXRUNTIME_PIP_SPECS : []),
    getVsJetpackSpec(vendor),
    `vsview[full]>=${VSVIEW_MIN_VERSION}`,
    'vs_temporalfix',
    // Off NVIDIA it is installed without its TensorRT dependencies instead;
    // see getNoDepsPackages.
    ...(isNvidia ? [VS_UNDISTORT_SPEC] : []),
    // Needs vapoursynth-vszipcu, which has no Mac build
    ...(isMac ? [] : ['vs_grain']),
    // vsjetpack's vulkan extra without vapoursynth-mlrt-ncnn; see getVsJetpackSpec
    ...(isMac ? ['vapoursynth-eedi3vk2', 'vapoursynth-nnedi3vk'] : []),
    // Only a .dev release exists on PyPI so far; a bare name would not match it
    'vs_tiletools>=1.0.0.dev0',
    // The tensorrt extra is CUDA-only; the plain package works everywhere else
    isNvidia ? 'vs_colorfix[tensorrt]' : 'vs_colorfix',
    // API4 rebuilds of plugins whose bundled copies were API3-only —
    // VapourSynth R79 aborts on API3 plugins, so these come from PyPI now
    'vapoursynth-mvtools',
    'vapoursynth-cas',
    'vapoursynth-adaptivegrain',
    // wnnm and nlm-cuda only publish API 3 Linux builds, which R80+ refuses
    // and Linux has no bridge for (see removeLinuxApi3Plugins). No bundled
    // Linux template uses either.
    ...(isLinux || isMac ? [] : ['vapoursynth-wnnm']),
    // KNLMeansCL's CUDA build. Off NVIDIA the "NLM Denoise" template runs on
    // nlm-ispc (shipped by vsjetpack 2.x's denoise extra, part of [full]); only
    // the "NLM Denoise _CUDA_" template is NVIDIA-only, and Windows-only.
    ...(isNvidia && !isLinux ? ['vapoursynth-nlm-cuda'] : []),
    'vapoursynth-scxvid',
    'vapoursynth-dctfilter',
    // Applies 3D LUTs for the "Apply LUT" template. Without it that filter
    // still works, but falls back to a table built out of akarin.Expr which
    // has to carry the table as a companion clip the size of the picture.
    // Measured, per 24 frames:
    //
    //          timecube            akarin fallback     no LUT step
    //   1080p  185 fps  +524MB      43 fps  +1060MB     +523MB
    //   4K      43 fps +2091MB      10 fps  +4192MB    +2089MB
    //
    // So timecube costs nothing over the pipeline's own baseline, where the
    // fallback doubles it. Both agree to 1.2e-7 on the same cube, because
    // timecube's default interpolation is trilinear like ours; its interp=1
    // is tetrahedral and deliberately not used, or the render would change
    // depending on which plugin happened to be installed.
    // No Mac build: Apply LUT uses its akarin fallback there.
    ...(isMac ? [] : ['vapoursynth-timecube']),
    // Needed by the bundled (non-PyPI) vs_deepdeinterlace scripts
    'positional-encodings',
    'einops',
    'timm',
  ];
}

export interface PipInstallStep {
  id: 'torch' | 'ecosystem' | 'no-deps';
  packages: string[];
  /** pip install arguments besides the packages. */
  args: string[];
}

/**
 * The pip runs of a plugin install, in order. pluginInstaller runs exactly
 * these, and the weekly canary (.github/workflows/canary.yml) resolves them
 * for every platform and vendor, so the two cannot drift apart.
 */
export function getPluginInstallSteps(vendor: GpuVendor, platform: NodeJS.Platform = HOST): PipInstallStep[] {
  const torch = getTorchInstall(vendor, platform);
  const noDeps = getNoDepsPackages(vendor);
  return [
    { id: 'torch', packages: torch.packages, args: torch.extraArgs },
    {
      id: 'ecosystem',
      packages: [...getPypiPackages(vendor, platform), ...getBackendPipPackages(vendor, platform)],
      args: ['--upgrade', ...PYPI_EXTRA_INDEX_ARGS],
    },
    ...(noDeps.length > 0
      ? [{ id: 'no-deps' as const, packages: noDeps, args: ['--upgrade', '--no-deps', ...PYPI_EXTRA_INDEX_ARGS] }]
      : []),
  ];
}

/**
 * Package names that must be present for this vendor's install to count as
 * complete, normalized (PEP 503) for comparison against `pip list` output:
 * every top-level package the plugin install asks pip for. The backend
 * wheels come from the providers, so moving an AMD install to an NVIDIA
 * machine reads as not-installed (the TRT wheel is missing) and offers a
 * reinstall.
 */
export function getCheckPackageNames(vendor: GpuVendor, platform: NodeJS.Platform = HOST): string[] {
  return [...new Set([
    ...getTorchInstall(vendor, platform).packages,
    ...getPypiPackages(vendor, platform),
    ...getNoDepsPackages(vendor),
    ...getBackendPipPackages(vendor, platform),
  ].map(distNameOf))];
}

/**
 * Packages uninstallDependencies removes. Deliberately NOT vendor-branched:
 * every name here is a vendor-neutral distribution name (extras like
 * `[full,nvidia]` never change the dist name pip sees), and `pip uninstall -y`
 * skips absent packages with a warning and exit code 0. So the one shared list
 * is correct for every vendor and removes exactly the same top-level set it
 * always has. Please don't "fix" this by adding vendor branches.
 *
 * The core runtime (vapoursynth, vapoursynth-bestsource, vs-mlrt) is
 * intentionally left installed so the app itself keeps working.
 */
export const UNINSTALL_PACKAGE_NAMES: string[] = [
  'torch', 'torchvision', 'positional-encodings', 'einops', 'timm',
  'vsjetpack', 'vsview',
  'vs-temporalfix', 'vs-undistort', 'vs-colorfix', 'vs-grain', 'vs-tiletools',
];

export type InstallStateReason = 'ok' | 'missing-packages' | 'vendor-mismatch' | 'legacy-non-nvidia';

export interface InstallState {
  installed: boolean;
  /** When set, the caller should persist this as the installed set's vendor. */
  backfillVendor?: GpuVendor;
  reason: InstallStateReason;
}

/**
 * The decision core of checkInstalled, extracted so the mismatch/backfill rules
 * are testable without spawning pip.
 *
 * `pluginsGpuVendor === undefined` means the install predates vendor tracking.
 * Every 0.17.0 install was CUDA-flavored, so an NVIDIA machine is grandfathered
 * in (backfill, no forced reinstall) while amd/intel/unknown deliberately read
 * as not-installed: their package set genuinely mismatches the machine and a
 * reinstall is the remediation they need. On AMD every name in the check list
 * passes, so this rule is the only thing that catches those users.
 */
export function evaluateInstallState(
  vendor: GpuVendor,
  pluginsGpuVendor: GpuVendor | undefined,
  missingNames: string[]
): InstallState {
  if (missingNames.length > 0) {
    return { installed: false, reason: 'missing-packages' };
  }

  if (pluginsGpuVendor === undefined) {
    if (vendor === 'nvidia') {
      return { installed: true, backfillVendor: 'nvidia', reason: 'ok' };
    }
    return { installed: false, reason: 'legacy-non-nvidia' };
  }

  if (pluginsGpuVendor !== vendor) {
    return { installed: false, reason: 'vendor-mismatch' };
  }

  return { installed: true, reason: 'ok' };
}

/**
 * Installed-package name prefixes belonging to the CUDA/TensorRT stack.
 *
 * Prefix matching is deliberate: it covers `tensorrt-cu13`, `tensorrt-rtx-cu13`,
 * `nvidia-cudnn-cu13`, ... without hardcoding every dist name. The match
 * direction is installedName.startsWith(prefix), which is what makes
 * `vapoursynth-mlrt-ort-cuda` safe to list — plain `vapoursynth-mlrt-ort` is
 * shorter than the prefix and therefore never matches it.
 */
const NVIDIA_ONLY_PREFIXES: string[] = [
  'tensorrt',
  'nvidia-',
  'vapoursynth-mlrt-trt',
  'vapoursynth-mlrt-ort-cuda',
  'vapoursynth-bm3dcuda',
  'vapoursynth-bilateralgpu',
  'vapoursynth-vszipcu',
  'vapoursynth-nlm-cuda',
  'vapoursynth-dfttest2-cuda',
  // cuda-python, cuda-bindings, cuda-pathfinder: vs_undistort's TensorRT path
  'cuda-',
  // Only the Linux CUDA torch wheel pulls this
  'triton',
];

/** ROCm/HIP plugin prefixes only an AMD install should carry. */
const AMD_ONLY_PREFIXES: string[] = [
  'vapoursynth-bm3dhip',
  // also covers vapoursynth-dfttest2-hiprtc
  'vapoursynth-dfttest2-hip',
  'vapoursynth-mlrt-migx',
];

export interface InstalledPackage {
  name: string;
  version: string;
}

/**
 * Installed packages that belong to a different GPU vendor than `vendor`,
 * computed fresh from `pip list` on every install run (never from stored
 * state). Removing them is not optional: pip treats `torch 2.x+cu130` as
 * satisfying `torch` so the flavor switch would never happen, a leftover
 * ort-cuda plugin folder wins the autoload race over plain ort, and the
 * CUDA/TensorRT stack is multi-GB of dead weight off NVIDIA.
 */
export function computeVendorPurge(
  vendor: GpuVendor,
  installed: InstalledPackage[],
  platform: NodeJS.Platform = HOST,
): string[] {
  const prefixes: string[] = [];
  if (vendor !== 'nvidia') {
    prefixes.push(...NVIDIA_ONLY_PREFIXES);
  }
  if (vendor !== 'amd') {
    prefixes.push(...AMD_ONLY_PREFIXES);
  }

  const purge: string[] = [];
  const seen = new Set<string>();
  const add = (name: string) => {
    if (!seen.has(name)) {
      seen.add(name);
      purge.push(name);
    }
  };

  for (const pkg of installed) {
    const name = normalizePackageName(pkg.name);
    if (prefixes.some(prefix => name.startsWith(prefix))) {
      add(name);
    }
  }

  // Torch flavor rule: a CUDA build on a non-NVIDIA machine (or a CPU build
  // on an NVIDIA one) must be uninstalled before the correct flavor can be
  // installed, because pip considers both to satisfy "torch". The CUDA index
  // tags its wheels +cuXXX; on Linux the plain PyPI wheel is CUDA too, and
  // only the CPU index's +cpu tag marks a CPU build there.
  const torch = installed.find(pkg => normalizePackageName(pkg.name) === 'torch');
  const torchIsCuda = (version: string) => version.includes('+cu')
    || (platform === 'linux' && !version.includes('+cpu'));
  if (torch && torchIsCuda(torch.version) !== (vendor === 'nvidia')) {
    add('torch');
    add('torchvision');
  }

  return purge;
}
