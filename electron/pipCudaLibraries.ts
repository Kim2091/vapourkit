// electron/pipCudaLibraries.ts
//
// NVIDIA's pip wheels (nvidia-cuda-nvrtc, nvidia-cublas, ...) unpack their
// shared libraries under site-packages/nvidia/<pkg>/lib. Plugins find the
// first library themselves (vszipcu and dfttest2_nvrtc dlopen libnvrtc.so.13
// by path), but that library then loads its own companions by soname:
// libnvrtc.so.13 asks for libnvrtc-builtins.so.13.0, and the wheels carry no
// RUNPATH, so the loader only searches the system directories. On Linux every
// NVRTC kernel compile failed with "failed to open libnvrtc-builtins.so.13.0"
// (FGrain, and anything else built on vszipcu or dfttest2_nvrtc).
//
// Windows resolves DLL companions from the loading DLL's folder, so this is
// Linux only.

import * as fs from 'fs';
import * as path from 'path';
import { prependLibraryPath } from './rocmEnvironment';
import { HOST } from './platform/host';

/** The site-packages/nvidia/<pkg>/lib folders that exist, sorted. */
export function pipCudaLibraryDirs(
  sitePackages: string,
  listDir: (dir: string) => string[] = dir => fs.readdirSync(dir),
  exists: (dir: string) => boolean = fs.existsSync,
): string[] {
  // Linux only (LD_LIBRARY_PATH), so POSIX paths whatever the host.
  const root = path.posix.join(sitePackages, 'nvidia');
  let entries: string[];
  try {
    entries = listDir(root);
  } catch {
    return [];
  }
  return entries
    .map(entry => path.posix.join(root, entry, 'lib'))
    .filter(dir => exists(dir))
    .sort();
}

/**
 * Puts the pip CUDA library folders on LD_LIBRARY_PATH, in place. Appended
 * after a ROCm root or anything else already first, but ahead of the
 * inherited path so a system CUDA of another version cannot win.
 */
export function applyPipCudaLibraryPath(
  env: NodeJS.ProcessEnv,
  sitePackages: string,
  platform: NodeJS.Platform = HOST,
  dirs: string[] = platform === 'linux' ? pipCudaLibraryDirs(sitePackages) : [],
): NodeJS.ProcessEnv {
  if (platform !== 'linux') return env;
  for (const dir of [...dirs].reverse()) {
    env['LD_LIBRARY_PATH'] = prependLibraryPath(env['LD_LIBRARY_PATH'], dir);
  }
  return env;
}
