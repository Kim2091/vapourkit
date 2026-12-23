// electron/pythonEnv/keptPackages.ts
//
// The "Keep package versions I changed" setting. Launch normally moves every
// package back to the version this release was tested with (lockReconcile.ts,
// repair.ts), which undoes an upgrade the user made on purpose at every start.
// With the setting on, the packages the user changed stay as installed.
//
// Only those: the ledger holds the versions Vapourkit last put in place
// (packageVersions), so a package still at that version was not touched by
// the user and moves with the release as always. An app update that raises
// TensorRT, say, still reaches someone who only upgraded vsjetpack.

import * as fs from 'fs-extra';
import { configManager } from '../configManager';
import { PATHS, VAPOURSYNTH_VERSION } from '../constants';
import { readLedger } from '../installLedger';
import type { ChangedPackage, PackageVersionsResult } from '../ipc/types';
import { readInstalledProjects } from '../launchRequirements';
import { parseLock, planReconcile, torchClosure, userChangedPackages } from '../lockReconcile';
import { isNewerThanPin, readInstalledVapourSynthVersion } from '../vapoursynthPin';
import { lockForEnvironment } from './version';

interface LockState {
  lock: Map<string, string>;
  installed: Map<string, string>;
  /** torch and what it requires: left as installed whatever the setting. */
  torch: Set<string>;
  /** The installed packages the user moved off Vapourkit's version. */
  changed: Set<string>;
}

/** The environment against this release's lock, or null when there is no lock or no installed plugin set. */
async function readLockState(): Promise<LockState | null> {
  const vendor = configManager.getPluginsGpuVendor();
  const installed = await readInstalledProjects(PATHS.SITE_PACKAGES);
  if (!vendor || !installed.has('vsjetpack')) return null;
  const { lockFile } = lockForEnvironment(vendor, PATHS.SITE_PACKAGES);
  if (!lockFile) return null;
  const lock = parseLock(await fs.readFile(lockFile, 'utf8'));
  const { packageVersions } = await readLedger();
  return {
    lock,
    installed,
    torch: await torchClosure(PATHS.SITE_PACKAGES, installed),
    changed: userChangedPackages(lock, installed, packageVersions && new Map(Object.entries(packageVersions))),
  };
}

/** The packages no install of ours may move: what the user changed while the setting is on, otherwise none. */
export async function keptPackages(): Promise<Set<string>> {
  if (!configManager.getKeepChangedPackages()) return new Set();
  return (await readLockState())?.changed ?? new Set();
}

/** The VapourSynth version an install has to hold: the pin, or the newer core the user keeps. */
export async function heldVapourSynthVersion(): Promise<string> {
  if (!configManager.getKeepChangedPackages()) return VAPOURSYNTH_VERSION;
  const installed = await readInstalledVapourSynthVersion(PATHS.SITE_PACKAGES).catch(() => null);
  return installed && isNewerThanPin(installed) ? installed : VAPOURSYNTH_VERSION;
}

/** "vsjetpack 3.0.0 (tested: 2.2.7), ..." for the log, which is what a bug report brings along. */
export function describeChangedPackages(changed: readonly ChangedPackage[]): string {
  return changed.map(({ name, installed, tested }) => `${name} ${installed} (tested: ${tested})`).join(', ');
}

/**
 * The setting, and the packages it concerns right now: the ones kept while it
 * is on, the ones the next start puts back while it is off.
 */
export async function packageVersions(): Promise<PackageVersionsResult> {
  const keep = configManager.getKeepChangedPackages();
  const state = await readLockState();
  if (!state) return { keep, changed: [] };
  const { lock, installed, torch, changed } = state;
  return {
    keep,
    changed: planReconcile(lock, installed, torch)
      .filter(change => change.from !== undefined && (!keep || changed.has(change.name)))
      .map(change => ({ name: change.name, installed: change.from!, tested: change.to })),
  };
}
