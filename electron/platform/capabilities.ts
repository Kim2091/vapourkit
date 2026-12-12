// electron/platform/capabilities.ts
//
// What this build can do, for the renderer. The renderer asks "are paths
// case-sensitive?" or "is the runtime a venv?" rather than "is this
// Linux?", so each answer is decided once, here, beside the platform module.
//
// The preload bundles this file (scripts/bundlePreload.mjs), so it may only
// import modules that import nothing of their own.

import { getBackendsForPlatform, getDefaultBackendForPlatform, getWithdrawnBackends, type BackendId } from '../providers/descriptors';
import type { Platform } from './types';

export interface Capabilities {
  /** File names that differ only in case name different files. */
  pathsCaseSensitive: boolean;
  /** The inference backends this build offers, and the one a setting it cannot run falls back to. */
  backends: BackendId[];
  defaultBackend: BackendId;
  /** Backends this platform no longer offers: what a saved one moves to, and why (for the picker). */
  withdrawnBackends: Array<{ id: BackendId; label: string; fallback: BackendId; reason: string }>;
  /** The runtime is a virtual environment (built on the Python uv installs) rather than an unpacked embedded Python. */
  pythonVenv: boolean;
  /** Setup installs the video-compare tool; elsewhere it is found on PATH. */
  bundledVideoCompare: boolean;
}

export function capabilitiesFor(platform: Platform): Capabilities {
  const windows = platform === 'win32';
  return {
    pathsCaseSensitive: !windows,
    backends: getBackendsForPlatform(platform).map(backend => backend.id),
    defaultBackend: getDefaultBackendForPlatform(platform),
    withdrawnBackends: getWithdrawnBackends(platform),
    pythonVenv: !windows,
    bundledVideoCompare: windows,
  };
}
