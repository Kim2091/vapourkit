// scripts/printInstallPlan.ts
//
// Prints, as JSON, the pip runs a fresh install makes on one platform for one
// GPU vendor: the core setup's VapourSynth + BestSource, then the plugin
// install's steps from getPluginInstallSteps. The weekly canary
// (.github/workflows/canary.yml) resolves exactly these.
//
//   npx tsx scripts/printInstallPlan.ts --platform linux --vendor nvidia --out plan.json
//   ... --lock include/python-env/lock/linux-nvidia-py3.14.txt   (the steps as a locked install runs them)
//
// It writes to a file because the logger these modules load prints to stdout.
//
// The package lists live in modules that also load the logger and read
// Electron's `app` at import time, so a stand-in `electron` module is
// registered before anything else loads, and the data folder points at a
// throwaway directory.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { GpuVendor } from '../electron/gpuDetection';

const stubRoot = path.join(os.tmpdir(), `vk-install-plan-${process.pid}`);
process.env.VAPOURKIT_DATA_DIR ??= stubRoot;
const electronStub = {
  app: {
    isPackaged: false,
    getPath: () => stubRoot,
    getAppPath: () => path.resolve(__dirname, '..'),
    getVersion: () => '0.0.0',
  },
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Module = require('module') as { _resolveFilename: (request: string, ...rest: unknown[]) => string };
const resolve = Module._resolveFilename;
Module._resolveFilename = (request, ...rest) => (request === 'electron' ? 'electron-stub' : resolve(request, ...rest));
require.cache['electron-stub'] = { id: 'electron-stub', filename: 'electron-stub', loaded: true, exports: electronStub } as NodeJS.Module;

function optionalArg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function arg(name: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) {
    console.error(`usage: printInstallPlan.ts --platform <win32|linux|darwin> --vendor <nvidia|amd|intel|apple|unknown> --out <file>`);
    process.exit(2);
  }
  return value;
}

async function main() {
  const platform = arg('platform') as NodeJS.Platform;
  const vendor = arg('vendor');
  const out = arg('out');
  const { VAPOURSYNTH_PIP_SPEC } = await import('../electron/constants');
  const { getPluginInstallSteps } = await import('../electron/vendorPackages');
  const { applyLock } = await import('../electron/pythonLock');
  const lock = optionalArg('lock');
  if (!['nvidia', 'amd', 'intel', 'apple', 'unknown'].includes(vendor) || !['win32', 'linux', 'darwin'].includes(platform)) {
    console.error(`unknown platform or vendor: ${platform} ${vendor}`);
    process.exit(2);
  }
  const plan = [
    // dependencyManager's core setup
    { id: 'core', packages: [VAPOURSYNTH_PIP_SPEC, 'vapoursynth-bestsource'], args: ['--upgrade'] },
    ...applyLock(getPluginInstallSteps(vendor as GpuVendor, platform), lock ? path.resolve(lock) : null),
  ];
  fs.writeFileSync(out, `${JSON.stringify(plan, null, 2)}\n`);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
