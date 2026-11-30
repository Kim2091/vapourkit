import * as path from 'path';
import { spawnSync } from 'child_process';
import { app } from 'electron';
import { VAPOURSYNTH_VERSION } from './vapoursynthCore';
import { createPaths, type Paths } from './platform/paths';
import { hostPlatform } from './platform/types';

// The core VapourSynth pin lives in vapoursynthCore.ts, which imports nothing,
// so error formatting can name it without pulling in Electron.
export { VAPOURSYNTH_VERSION };
export const VAPOURSYNTH_PIP_SPEC = `vapoursynth==${VAPOURSYNTH_VERSION}`;

// Current vapoursynth-mlrt-trt / vapoursynth-mlrt-ort PyPI version (API 4).
// Update this when upgrading vs-mlrt; a change prompts users to rebuild engines.
export const VS_MLRT_VERSION = '17.1.1';

// NCNN is released on the same 17.1.1 API 4 build from Ichunjo/vs-mlrt.
export const VS_MLRT_NCNN_VERSION = '17.1.1';

// MIGraphX (AMD) ships as a PyPI wheel on Linux x86_64 only (API 4); it links
// against the system ROCm install.
export const VS_MLRT_MIGX_VERSION = '17.0';

// On Windows MIGraphX is not on any pip index: it comes from the vs-mlrt GitHub
// release as VSMIGX-Windows-x64 (the plugin) plus vsmlrt-hip (the HIP and
// MIGraphX runtime, 68 MB download / 383 MB unpacked). Upstream v15.16 still
// exports API 3 (`VapourSynthPluginInit`), so MigxRuntimeManager bridges it
// through `api3_compat/` on R82.
export const VS_MLRT_MIGX_WINDOWS_RELEASE = 'v15.16';

// Minimum vsview version the app requires (named preview outputs rely on its
// set_output API). The vs-view launch path upgrades older installs to satisfy
// this floor; the main plugin install already runs pip with --upgrade.
export const VSVIEW_MIN_VERSION = '0.10.0';

// Extra package indexes required by the PyPI install:
// - pypi.nvidia.com hosts the TensorRT (tensorrt-cu13*) wheels
// - the JET vs-wheels index hosts vapoursynth-* plugin wheels not on PyPI
export const PYPI_EXTRA_INDEX_ARGS = [
  '--extra-index-url', 'https://pypi.nvidia.com/',
  '--extra-index-url', 'https://jaded-encoding-thaumaturgy.github.io/vs-wheels/simple',
];

// Network flags for the install-time pip runs (setup, plugin install, the
// VapourSynth pin). pip's socket timeout defaults to 15 s, and pypi.nvidia.com
// in particular goes quiet for longer than that mid-way through a 2 GB torch
// or TensorRT wheel on a slow link, which fails the whole install. 30 s rides
// that out without leaving a dead connection hanging for minutes. --retries is
// pip's default (5 connection attempts) written out, so a future pip changing
// its default cannot quietly make installs less patient; resuming a download
// cut off mid-body is pip's --resume-retries, whose default (5 in pip 26) is
// already what we want. The launch-time top-up keeps its own shorter figures
// so an offline launch is not held up (see ensurePackageRequirements).
//
// --progress-bar off: output is piped, and pip 26 already draws no bar when
// it is not a terminal (none appears in the logs), so nothing reads it; the
// flag keeps it that way, since a redrawn bar would fill the captured output
// the error classifier reads from.
export const PIP_NETWORK_ARGS = ['--retries', '5', '--timeout', '30', '--progress-bar', 'off'];

// The host's platform. New code should take a Platform parameter instead
// (electron/platform/), so both platforms' behaviour can be tested anywhere.
export const IS_WINDOWS = process.platform === 'win32';

// Embedded Python version installed by the Windows bootstrap. This is also the
// first supported Linux ABI; the actual Linux site-packages path is queried
// from its venv interpreter below.
export const PYTHON_VERSION = '3.13.0';
const PYTHON_XY = PYTHON_VERSION.split('.').slice(0, 2).join('.');

/**
 * The data folder. Windows keeps its portable data folder beside the
 * executable. AppImages are mounted read-only, so packaged Linux builds use
 * Electron's writable per-user data directory instead. VAPOURKIT_DATA_DIR
 * replaces all of that; --self-test sets it so a verification run never
 * touches a real install.
 *
 * Read on first use of PATHS, not at import, so a module can import this file
 * for its other constants without Electron being ready (or present).
 */
function resolveDataDir(): string {
  if (process.env.VAPOURKIT_DATA_DIR) return path.resolve(process.env.VAPOURKIT_DATA_DIR);
  if (!app.isPackaged) return path.join(app.getAppPath(), 'data');
  return IS_WINDOWS
    ? path.join(path.dirname(app.getPath('exe')), 'data')
    : path.join(app.getPath('userData'), 'data');
}

/**
 * A Linux venv follows the host interpreter's Python X.Y, which may differ
 * from the Windows embedded runtime. Ask the venv interpreter for its exact
 * site-packages directory rather than inferring it from the filesystem.
 */
const linuxSitePackageCache = new Map<string, string>();
/** Forgets resolved site-packages paths; call after the venv is removed or rebuilt. */
export function clearLinuxSitePackagesCache(): void {
  linuxSitePackageCache.clear();
}
export function resolveLinuxSitePackages(vsPath: string = PATHS.VS): string {
  const cached = linuxSitePackageCache.get(vsPath);
  if (cached) return cached;
  const pythonPath = path.join(vsPath, 'bin', 'python3');
  const result = spawnSync(
    pythonPath,
    ['-c', 'import site; print(site.getsitepackages()[0])'],
    { encoding: 'utf8', windowsHide: true },
  );
  const sitePackages = result.status === 0 ? result.stdout.trim() : '';
  if (sitePackages) {
    linuxSitePackageCache.set(vsPath, sitePackages);
    return sitePackages;
  }
  // The venv has not been created yet. This fallback is only used during its
  // bootstrap; the next PATHS.SITE_PACKAGES access queries the interpreter.
  const libDir = path.join(vsPath, 'lib');
  return path.join(libDir, `python${PYTHON_XY}`, 'site-packages');
}

let productionPaths: Paths | null = null;
function production(): Paths {
  productionPaths ??= createPaths(hostPlatform(), resolveDataDir(), {
    linuxSitePackages: vsPath => resolveLinuxSitePackages(vsPath),
    fallbackPythonXY: PYTHON_XY,
  });
  return productionPaths;
}

/**
 * This install's paths: createPaths (electron/platform/paths.ts) for the host
 * and the data folder, built on first use. To get another platform's paths,
 * or paths under another folder, call createPaths directly.
 */
export const PATHS: Paths = new Proxy({} as Paths, {
  get: (_target, key) => Reflect.get(production(), key),
  has: (_target, key) => key in production(),
  ownKeys: () => Reflect.ownKeys(production()),
  getOwnPropertyDescriptor: (_target, key) => {
    const descriptor = Reflect.getOwnPropertyDescriptor(production(), key);
    return descriptor ? { ...descriptor, configurable: true } : undefined;
  },
});
