// electron/pythonEnv/version.ts
//
// Which Python the plugin environment runs, and so which lock pins it. On
// Windows that is the embedded runtime Vapourkit ships (PYTHON_VERSION); on
// Linux it is the Python the venv was made from (the managed one, or the
// host's for venvs made before it or when it could not be had), read off its
// site-packages folder.

import { PYTHON_VERSION } from '../constants';
import type { GpuVendor } from '../gpuDetection';
import { pythonVersionFromSitePackages } from '../launchRequirements';
import { HOST } from '../platform/host';
import { findLock } from '../pythonLock';
import { getBundledBasePath } from '../utils';

/**
 * The environment's Python version, for evaluating package markers: X.Y.Z
 * for the embedded runtime, X.Y for a venv, undefined when unreadable.
 */
export function environmentPythonVersion(sitePackages: string, platform: NodeJS.Platform = HOST): string | undefined {
  return platform === 'win32' ? PYTHON_VERSION : pythonVersionFromSitePackages(sitePackages);
}

/** The environment's Python X.Y and the lock for it and `vendor`, or null when none ships. */
export function lockForEnvironment(
  vendor: GpuVendor,
  sitePackages: string,
  platform: NodeJS.Platform = HOST,
): { pythonVersion: string | undefined; lockFile: string | null } {
  const pythonVersion = environmentPythonVersion(sitePackages, platform)?.split('.').slice(0, 2).join('.');
  return { pythonVersion, lockFile: findLock(getBundledBasePath(), platform, vendor, pythonVersion) };
}
