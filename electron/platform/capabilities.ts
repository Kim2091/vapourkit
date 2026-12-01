// electron/platform/capabilities.ts
//
// What this build can do, for the renderer. The renderer asks "are paths
// case-sensitive?" or "does FFmpeg come from the host?" rather than "is this
// Linux?", so each answer is decided once, here, beside the platform module.
//
// The preload bundles this file (scripts/bundlePreload.mjs), so it may only
// import modules that import nothing of their own.

import { getBackendsForPlatform, getDefaultBackendForPlatform, type BackendId } from '../providers/descriptors';
import type { Platform } from './types';

export interface Capabilities {
  /** File names that differ only in case name different files. */
  pathsCaseSensitive: boolean;
  /** The inference backends this build offers, and the one a setting it cannot run falls back to. */
  backends: BackendId[];
  defaultBackend: BackendId;
  /** The runtime is a virtual environment (built on the Python uv installs) rather than an unpacked embedded Python. */
  pythonVenv: boolean;
  /** FFmpeg is a host prerequisite (the distribution's package) rather than downloaded. */
  hostFfmpeg: boolean;
  /** Setup installs the video-compare tool; elsewhere it is found on PATH. */
  bundledVideoCompare: boolean;
}

export function capabilitiesFor(platform: Platform): Capabilities {
  const windows = platform === 'win32';
  return {
    pathsCaseSensitive: !windows,
    backends: getBackendsForPlatform(platform).map(backend => backend.id),
    defaultBackend: getDefaultBackendForPlatform(platform),
    pythonVenv: !windows,
    hostFfmpeg: !windows,
    bundledVideoCompare: windows,
  };
}
