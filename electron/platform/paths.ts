// electron/platform/paths.ts
//
// Every file and folder the app uses, for a given platform and data folder.
// A pure function: no Electron, no process.platform, and the separators come
// from the target platform (path.win32 / path.posix), so a test on Linux can
// build Windows paths and the reverse. constants.ts builds the production
// instance (PATHS) from it.
//
// The VapourSynth runtime is installed from PyPI into the Python environment's
// site-packages: vspipe and the core libraries live in site-packages/vapoursynth,
// and plugins autoload from site-packages/vapoursynth/plugins (pip plugin wheels
// install into per-plugin subfolders there; bundled extra DLLs go in its root).

import * as path from 'path';
import { exe, sharedLib, type Platform } from './types';

export interface PathsOptions {
  /**
   * Linux only: the venv's site-packages, which follows its base Python's
   * X.Y. Production asks the interpreter (constants.ts); without it this is
   * lib/python<fallbackPythonXY>/site-packages.
   */
  linuxSitePackages?: (vsPath: string) => string;
  fallbackPythonXY?: string;
}

/** What decides the data folder (dataDirFor). */
export interface DataDirInputs {
  /** VAPOURKIT_DATA_DIR replaces everything; --self-test sets it. */
  override?: string;
  isPackaged: boolean;
  appPath: string;
  exePath: string;
  userDataPath: string;
}

/**
 * The data folder. Windows keeps its portable data folder beside the
 * executable. AppImages are mounted read-only and a Mac app must not write
 * into its own bundle, so packaged Linux and macOS builds use Electron's writable per-user data directory instead. A development run
 * keeps it in the checkout.
 */
export function dataDirFor(platform: Platform, inputs: DataDirInputs): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (inputs.override) return p.resolve(inputs.override);
  if (!inputs.isPackaged) return p.join(inputs.appPath, 'data');
  return platform === 'win32'
    ? p.join(p.dirname(inputs.exePath), 'data')
    : p.join(inputs.userDataPath, 'data');
}

export function createPaths(platform: Platform, dataDir: string, options: PathsOptions = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const win = platform === 'win32';
  const vs = p.join(dataDir, 'vapoursynth-portable');
  const linuxSitePackages = options.linuxSitePackages
    ?? ((vsPath: string) => p.join(vsPath, 'lib', `python${options.fallbackPythonXY ?? '3.13'}`, 'site-packages'));
  const ffmpegDir = p.join(dataDir, 'ffmpeg');
  const videoCompare = p.join(dataDir, 'video-compare');

  return {
    PLATFORM: platform,
    APP_DATA: dataDir,
    VS: vs,
    get SITE_PACKAGES(): string {
      return win ? p.join(vs, 'Lib', 'site-packages') : linuxSitePackages(vs);
    },
    get PLUGINS(): string { return p.join(this.SITE_PACKAGES, 'vapoursynth', 'plugins'); },
    AVS_PLUGINS: p.join(dataDir, 'avs-plugins'),
    SCRIPTS: p.join(vs, 'vs-scripts'),
    MODELS: p.join(dataDir, 'models'),
    // vsmlrt.py model zoo (RIFE/DPIR for the bundled filter templates). App-owned
    // so pip reinstalls can't remove it; generated scripts point
    // vsmlrt.models_path here (the pip vs-mlrt wheels ship no models folder).
    VSMLRT_MODELS: p.join(dataDir, 'vsmlrt-models'),
    CONFIG: p.join(dataDir, 'config'),
    VIDEO_COMPARE: videoCompare,
    FILTER_TEMPLATES: p.join(dataDir, 'config', 'filter-templates'),
    PIP_CACHE: p.join(dataDir, 'pip-cache'),
    // Where pip keeps its downloads while it runs on Linux (withPipTemp in pip.ts)
    PIP_TEMP: p.join(dataDir, 'pip-temp'),
    // trtexec shim written by trtexecShim.ts. vsmlrt.py builds TensorRT engines
    // at runtime by spawning trtexec, which the TensorRT pip wheels don't ship;
    // generated scripts point vsmlrt.trtexec_path here and the shim forwards the
    // trtexec-style arguments to the app's own Python API engine builder.
    TRTEXEC_SHIM: p.join(dataDir, win ? 'trtexec.cmd' : 'trtexec'),

    // Executables
    get VSPIPE(): string { return p.join(this.SITE_PACKAGES, 'vapoursynth', exe(platform, 'vspipe')); },
    PYTHON: win ? p.join(vs, 'python.exe') : p.join(vs, 'bin', 'python3'),
    // Video Compare only ships an official Windows binary. Linux uses a
    // distribution-installed `video-compare` command when the user has it.
    VIDEO_COMPARE_EXE: win ? p.join(videoCompare, 'video-compare.exe') : 'video-compare',
    // pip console-script launcher (entry point `vsview = vsview.cli:main`)
    VSVIEW_EXE: win ? p.join(vs, 'Scripts', 'vsview.exe') : p.join(vs, 'bin', 'vsview'),

    // Key pip-installed plugin/package locations used for install health checks.
    // The plain "ort" folder is removed post-install when the CUDA build is
    // present (see applyPluginCompatibilityFixes), so ORT checks must accept both.
    // (BestSource keeps its lib prefix on Windows too.)
    get BESTSOURCE_DLL(): string { return p.join(this.PLUGINS, win ? 'libbestsource.dll' : sharedLib(platform, 'bestsource')); },
    get ORT_PLUGIN_DLL(): string { return p.join(this.PLUGINS, 'ort', sharedLib(platform, 'vsort')); },
    get ORT_CUDA_PLUGIN_DLL(): string { return p.join(this.PLUGINS, 'ort-cuda', sharedLib(platform, 'vsort')); },
    get NCNN_PLUGIN_DLL(): string { return p.join(this.PLUGINS, sharedLib(platform, 'vsncnn')); },
    get TRT_PLUGIN_DLL(): string { return p.join(this.PLUGINS, 'trt', sharedLib(platform, 'vstrt')); },
    // Windows: app-installed from the GitHub release into plugins\migx, beside the
    // vsmlrt-hip runtime folder vsmigx.dll preloads from. Linux: the pip wheel
    // drops libvsmigx.so straight into the plugins root.
    get MIGX_PLUGIN_DIR(): string { return p.join(this.PLUGINS, 'migx'); },
    get MIGX_PLUGIN_DLL(): string {
      return win ? p.join(this.MIGX_PLUGIN_DIR, 'vsmigx.dll') : p.join(this.PLUGINS, 'libvsmigx.so');
    },
    // Windows-only, so always the embedded runtime's Lib\site-packages layout.
    MIGX_DRIVER_WIN: p.join(vs, 'Lib', 'site-packages', 'vapoursynth', 'plugins', 'migx', 'vsmlrt-hip', 'migraphx-driver.exe'),
    get TENSORRT_PACKAGE(): string { return p.join(this.SITE_PACKAGES, 'tensorrt'); },

    // FFmpeg
    FFMPEG_DIR: ffmpegDir,
    FFMPEG: p.join(ffmpegDir, 'bin', exe(platform, 'ffmpeg')),
    FFPROBE: p.join(ffmpegDir, 'bin', exe(platform, 'ffprobe')),
  };
}

export type Paths = ReturnType<typeof createPaths>;
