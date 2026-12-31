// electron/legacyCleanup.ts
import * as path from 'path';
import * as fs from 'fs-extra';
import { logger } from './logger';
import { isolateMacModelPlugins } from './machoSymbols';
import { PATHS } from './constants';
import { hostPlatform, sharedLib } from './platform/types';
import { API3_COMPAT_DIRNAME, API3_TARGET_EXT, dropFromManifest, inspectPeVapourSynthApiFile, syncApi3Bridge, syncExternalApi3Plugin } from './api3Bridge';
import { inspectElfVapourSynthApiFile } from './elfPluginApi';
import type { GpuVendor } from './gpuDetection';
import { HOST } from './platform/host';

/**
 * Bundled plugin DLLs superseded by PyPI wheels that install under a DIFFERENT
 * filename (e.g. bundled libmvtools.dll vs pip mvtools.dll, or a per-plugin
 * subfolder). Both copies would autoload and the alphabetically-first one wins,
 * so the stale bundled copy must be removed.
 *
 * IMPORTANT: never list a name a pip wheel installs at the same path
 * (case-insensitively) — that would delete the pip-managed file on reinstall
 * runs. Same-named files (fmtconv.dll, cas.dll, wnnm.dll, ...) self-heal
 * instead: the bundle is extracted with skip-existing semantics and pip
 * overwrites bundled copies when it installs, so the pip version always wins.
 */
export const SUPERSEDED_PLUGIN_FILES: string[] = [
  // vs-mlrt (pip installs into ort/, ort-cuda/, trt/ subfolders)
  'vsort.dll',
  'vsort',
  'vstrt.dll',
  'vsmlrt-cuda',
  // BestSource (pip: libbestsource.dll)
  'bestsource.dll',
  // pip wheels using per-plugin subfolders
  'akarin.dll',
  'vszip.dll',
  'zsmooth.dll',
  'manipmv.dll',
  'hysteresis.dll',
  'dfttest2_cuda.dll',
  'bm3dcuda_rtc.dll',
  'BilateralGPU_RTC.dll',
  'adaptivegrain_rs.dll',
  // pip wheels using a different root filename
  'libfillborders.dll',
  'vsznedi3.dll',
  'libsangnom.dll',
  'libawarpsharp2.dll',
  'libresize2.dll',
  'EEDI3m.dll',
  'libmvtools.dll',
  'libscxvid.dll',
  // Replaced by PyPI vs-grain (which uses vszipcu)
  'fgrain_cuda.dll',
];

// Defined beside the script sources, which must never install these either.
export { SUPERSEDED_SCRIPT_MODULES } from './scriptSources';
import { SUPERSEDED_SCRIPT_MODULES } from './scriptSources';

/**
 * Files and folders from the old VapourSynth R72 portable zip that used to live
 * at the root of the vapoursynth-portable folder. The runtime now comes from the
 * VapourSynth wheel in site-packages, so these must go — a stale vapoursynth.dll
 * or VSScript.dll on PATH could otherwise be picked up over the pip-managed one.
 */
const LEGACY_PORTABLE_ENTRIES: string[] = [
  'VSPipe.exe',
  'vspipe.exe',
  'VapourSynth.dll',
  'vapoursynth.dll',
  'VSScript.dll',
  'vsscript.dll',
  'VSVFW.dll',
  'vsvfw.dll',
  'VSScriptPython38.dll',
  'portable.vs',
  'wheel',
  'sdk',
  'doc',
  'vapoursynth64',
  'vs-plugins',
  '7z.exe',
  '7z.dll',
  'VapourSynth.chm',
  'vsrepo.py',
];

async function removeEntries(baseDir: string, entries: string[], label: string): Promise<void> {
  if (!await fs.pathExists(baseDir)) {
    return;
  }

  let removedCount = 0;
  for (const entry of entries) {
    const target = path.join(baseDir, entry);
    if (await fs.pathExists(target)) {
      try {
        await fs.remove(target);
        removedCount++;
        logger.info(`Removed superseded ${label}: ${entry}`);
      } catch (error) {
        logger.warn(`Failed to remove superseded ${label} ${entry}:`, error);
      }
    }
  }

  if (removedCount > 0) {
    logger.info(`Removed ${removedCount} superseded ${label} entr${removedCount === 1 ? 'y' : 'ies'} from ${baseDir}`);
  }
}

/**
 * Removes old plugin DLLs that PyPI wheels now provide. Runs against the
 * autoload plugins directory after the bundled plugins.7z is extracted, so only
 * plugins without a PyPI counterpart (mvtools, fft3dfilter, TCanny, ...) remain.
 */
export async function removeSupersededPlugins(pluginsDir: string = PATHS.PLUGINS): Promise<void> {
  await removeEntries(pluginsDir, SUPERSEDED_PLUGIN_FILES, 'plugin');
}

/**
 * Removes old script modules that PyPI packages now provide, plus stale bytecode.
 */
export async function removeSupersededScripts(scriptsDir: string = PATHS.SCRIPTS): Promise<void> {
  await removeEntries(scriptsDir, SUPERSEDED_SCRIPT_MODULES, 'script module');
  // Stale bytecode from removed modules; regenerated on demand for the rest.
  await removeEntries(scriptsDir, ['__pycache__'], 'script cache');
}

/**
 * Bundled plugin builds that crash the pip-installed VapourSynth (R79) outright.
 * API3 plugins generally still load through VapourSynth's compat bridge with a
 * deprecation warning, but these specific builds contain their own "v3 bridge"
 * guard that calls abort() when the core can't hand out an API3 VSAPI
 * ("v3bdg: unable to acquire api3 VSAPI, abort"), killing vspipe entirely.
 */
const CRASHING_PLUGIN_FILES: string[] = [
  'fft3dfilter.dll',
];

/**
 * Plugin folders that vendor their own ROCm stack, removed on Linux.
 *
 * bm3dhip and dfttest2's hip and hiprtc builds each bundle amdhip64,
 * amd_comgr, libclang-cpp and libLLVM under auditwheel-hashed names, so the
 * loader keeps every copy. ELF symbol interposition then has a second
 * libclang-cpp register its analyses into the first one's registry, and LLVM
 * aborts the whole process: "LLVM ERROR: support is already registered for
 * analysis: AnalysisName(PointerFlowAnalysisResult)". bm3dhip collides with
 * dfttest2's copy, and dfttest2's collides with the system ROCm that the
 * MIGraphX backend loads, so no bundled stack can stay. Windows DLLs do not
 * interpose, which is why this only shows on Linux.
 *
 * vsjetpack's [amd] extra installs all three. Nothing is lost that has no
 * fallback: no shipped filter uses BM3D, BM3D through vsjetpack has bm3dcpu,
 * and dfttest2 falls back to dfttest2_cpu. dfttest2_hip did not even load on
 * the machine that reported this (its bundled librocfft is not page-aligned).
 */
const LINUX_BUNDLED_ROCM_PLUGINS: string[] = ['bm3dhip', 'dfttest2_hip', 'dfttest2_hiprtc'];

/**
 * Post-install plugin compatibility fixes:
 *
 * 1. Removes bundled plugin builds known to abort VapourSynth at autoload,
 *    and on Linux the HIP plugins whose bundled ROCm stacks collide.
 * 2. Resolves the vs-mlrt ONNX Runtime duplicate for the machine's GPU vendor.
 *    Both vapoursynth-mlrt-ort (CPU/DirectML) and vapoursynth-mlrt-ort-cuda
 *    ship a vsort.dll, and autoload walks alphabetically, so whichever folder
 *    sorts first wins and the other is skipped as a duplicate:
 *      - nvidia: keep ort-cuda (a strict superset — it bundles DirectML too)
 *        and drop the plain "ort" folder that would otherwise win the race.
 *      - everything else: drop an orphaned ort-cuda folder left over from a
 *        previous CUDA-flavored install so the plain "ort" build — the only
 *        DirectML build actually installed on these vendors — survives.
 *    pip reinstalls restore the folders, which is fine: this runs after every
 *    install.
 * 3. On macOS, keeps the ONNX copies inside the vs-mlrt plugins apart
 *    (machoSymbols.ts).
 *
 * Callers MUST pass the real vendor. The 'nvidia' default only exists so
 * pre-existing behavior is preserved for configs that predate vendor tracking;
 * calling it without a vendor on an AMD machine would delete the ort folder
 * that machine needs.
 */
export async function applyPluginCompatibilityFixes(
  vendor: GpuVendor = 'nvidia',
  pluginsDir: string = PATHS.PLUGINS,
  platform: NodeJS.Platform = HOST,
): Promise<void> {
  await removeEntries(pluginsDir, CRASHING_PLUGIN_FILES, 'crashing plugin');

  if (platform === 'darwin') await isolateMacModelPlugins(pluginsDir);

  if (platform === 'linux') {
    // Bridge the API 3 plugins the Linux wheels still ship, then drop any the
    // bridge could not take (all of them, without the bridge binaries).
    const bridged = await syncApi3Bridge(pluginsDir, { platform, crashingFiles: CRASHING_PLUGIN_FILES });
    if (bridged.wrapped.length > 0) {
      logger.info(`Bridged ${bridged.wrapped.length} API 3 plugin(s): ${bridged.wrapped.join(', ')}`);
    }
    await removeLinuxApi3Plugins(pluginsDir);
    for (const name of LINUX_BUNDLED_ROCM_PLUGINS) {
      const dir = path.join(pluginsDir, name);
      if (!await fs.pathExists(dir)) continue;
      try {
        await fs.remove(dir);
        logger.info(`Removed the ${name} plugin folder: its bundled ROCm stack aborts VapourSynth ` +
          'alongside another ROCm on Linux');
      } catch (error) {
        logger.warn(`Failed to remove the ${name} plugin folder:`, error);
      }
    }
  }

  const ortCudaPlugin = path.join(pluginsDir, 'ort-cuda', sharedLib(hostPlatform(platform), 'vsort'));
  const ortCudaDir = path.join(pluginsDir, 'ort-cuda');
  const ortDir = path.join(pluginsDir, 'ort');

  if (vendor === 'nvidia') {
    if (await fs.pathExists(ortCudaPlugin) && await fs.pathExists(ortDir)) {
      try {
        await fs.remove(ortDir);
        logger.info('Removed duplicate CPU-only ort plugin folder (ort-cuda build takes precedence)');
      } catch (error) {
        logger.warn('Failed to remove duplicate ort plugin folder:', error);
      }
    }
  } else {
    if (await fs.pathExists(ortCudaDir)) {
      try {
        await fs.remove(ortCudaDir);
        logger.info(`Removed leftover CUDA ort plugin folder (GPU vendor: ${vendor}; the DirectML "ort" build takes precedence)`);
      } catch (error) {
        logger.warn('Failed to remove leftover ort-cuda plugin folder:', error);
      }
    }

    // Off NVIDIA, vapoursynth-nlm-cuda is not installed to overwrite the bundled
    // API 3 vsnlm_cuda.dll from plugins.7z; drop it rather than bridging a CUDA DLL.
    if (platform === 'win32') {
      const nlmCuda = path.join(pluginsDir, 'vsnlm_cuda.dll');
      if (await fs.pathExists(nlmCuda) && await inspectPeVapourSynthApiFile(nlmCuda) === 'api3') {
        await fs.remove(nlmCuda).catch(() => {});
      }
    }
  }

  if (platform === 'win32') {
    // MIGraphX is no longer offered on Windows (see its descriptor): the
    // runtime 2.2.0 downloaded (383 MB) goes, with its API 3 bridge entry.
    const migxDir = path.join(pluginsDir, 'migx');
    if (await fs.pathExists(migxDir)) {
      try {
        await fs.remove(migxDir);
        logger.info('Removed the Windows MIGraphX runtime (MIGraphX is not available on Windows)');
      } catch (error) {
        logger.warn('Failed to remove the Windows MIGraphX runtime:', error);
      }
    }
    if (await fs.pathExists(path.join(pluginsDir, API3_COMPAT_DIRNAME, `vsmigx${API3_TARGET_EXT}`))) {
      await syncExternalApi3Plugin(pluginsDir, path.join(migxDir, 'vsmigx.dll'), 'vsmigx', { platform });
    }
    const bridged = await syncApi3Bridge(pluginsDir, { platform, crashingFiles: CRASHING_PLUGIN_FILES });
    if (bridged.wrapped.length > 0) {
      logger.info(`Bridged ${bridged.wrapped.length} API 3 plugin(s): ${bridged.wrapped.join(', ')}`);
    }
  }
}

/**
 * Every shared object under `dir`, recursively (`.so` and versioned `.so.N`),
 * except inside api3_compat/, whose targets are API 3 on purpose.
 */
async function listSharedObjects(dir: string): Promise<string[]> {
  const found: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === API3_COMPAT_DIRNAME) continue;
      found.push(...await listSharedObjects(full));
    } else if (entry.isFile() && /\.so(\.|$)/.test(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

/**
 * Removes Linux plugins that only export VapourSynth API 3 and were left
 * outside the bridge.
 *
 * Several PyPI wheels still ship API 3 Linux builds (vsjetpack's
 * bm3dcpu/bm3dcuda/bilateralgpu dependencies, and wnnm/nlm-cuda). R80+
 * refuses them; applyPluginCompatibilityFixes first wraps them with the API 3
 * bridge, and this removes whatever is still loose: everything, when the
 * bridge binaries were not built (a dev checkout that has not run
 * scripts/buildApi3Bridge.ts). Left in place they print "uses API 3, which is
 * no longer supported" on every vspipe start, and the error handlers read
 * that line as the cause of whatever failed: every Linux processing or
 * preview error was reported as "a VapourSynth newer than R82 is installed".
 * pip restores the files on a reinstall, which is fine: this runs after every
 * install.
 */
export async function removeLinuxApi3Plugins(pluginsDir: string = PATHS.PLUGINS): Promise<string[]> {
  const removed: string[] = [];
  for (const file of await listSharedObjects(pluginsDir)) {
    if (await inspectElfVapourSynthApiFile(file) !== 'api3') continue;
    try {
      await fs.remove(file);
      removed.push(path.relative(pluginsDir, file));
      // Or the core reports "Failed to load ... No such file" on every start.
      await dropFromManifest(path.dirname(file), pluginsDir, path.basename(file).replace(/\.so(\..*)?$/, ''));
    } catch (error) {
      logger.warn(`Failed to remove API 3 plugin ${file}:`, error);
    }
  }
  if (removed.length > 0) {
    logger.info(`Removed ${removed.length} API 3 plugin(s) VapourSynth R80+ cannot load on Linux: ${removed.join(', ')}`);
  }
  return removed;
}

/**
 * Migrates an install from the old zip-based layout (VapourSynth R72 portable +
 * vs-plugins DLL folder) to the pip-based layout. Detects the old layout by the
 * portable zip's root-level artifacts and removes them; the plugin install phase
 * re-provides everything from PyPI and the bundled archives.
 */
export async function migrateLegacyPortableLayout(): Promise<void> {
  const legacyMarkers = [
    path.join(PATHS.VS, 'portable.vs'),
    path.join(PATHS.VS, 'VSPipe.exe'),
    path.join(PATHS.VS, 'vs-plugins'),
  ];

  let isLegacy = false;
  for (const marker of legacyMarkers) {
    if (await fs.pathExists(marker)) {
      isLegacy = true;
      break;
    }
  }

  if (!isLegacy) {
    return;
  }

  logger.info('Old zip-based VapourSynth layout detected — migrating to the pip-based layout');
  await removeEntries(PATHS.VS, LEGACY_PORTABLE_ENTRIES, 'legacy portable file');
  await removeSupersededScripts();
  logger.info('Legacy portable layout migration complete');
}
