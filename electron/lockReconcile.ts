// electron/lockReconcile.ts
//
// Launch-time healing against the lock (pythonLock.ts): one rule instead of a
// pin per incident. When an installed package differs from the lock this
// release ships, or is missing, it is moved to the locked version. That covers
// a package a release adds or raises, and also lowers one a fresh install
// once got too new (vsjetpack 3.0), and it works in reverse: a user who goes
// back to an older release gets that release's environment back.
//
// It runs in three stages so a failure leaves the environment as it was:
//   1. fetch the changed packages into a staging folder as wheels (pip
//      wheel); a network failure stops here, before anything is touched. A
//      package published only as source (tensorrt-cu13 11.5 is a 17 kB
//      sdist) is built into a wheel here, while the index is still in
//      reach: building needs its build requirements (setuptools), which an
//      offline install cannot fetch;
//   2. install them from the staging folder only (--no-index, --no-deps: the
//      lock is complete, so every dependency is either already at its locked
//      version or in the same batch);
//   3. a smoke check - VapourSynth imports and reports the pinned core. If it
//      fails, the old versions go back, and launch tries again in a day.
//
// Torch, torchvision and everything torch requires are left as installed.
// Moving them is a multi-GB download, torch pins its CUDA libraries exactly,
// and the two bundled scripts that use it run on any recent build; a
// Reinstall brings them to the locked versions. A torch that is missing is
// installed like anything else.
//
// Packages that are installed but not in the lock (a filter the user added
// through Get More Filters) are not touched. Neither are the ones the user
// changed, when they asked for that in Settings (pythonEnv/keptPackages.ts).

import * as fs from 'fs/promises';
import * as path from 'path';
import { createHash } from 'crypto';
import { normalizePackageName } from './packageNames';

/** name (PEP 503 normalized) -> exact version, from a lock file. */
export function parseLock(text: string): Map<string, string> {
  const pins = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('==');
    if (at <= 0) continue;
    pins.set(normalizePackageName(line.slice(0, at)), line.slice(at + 2).trim());
  }
  return pins;
}

export function lockId(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);
}

/**
 * Whether two version strings name the same release: case, a leading "v",
 * and trailing zero release segments do not count ("1.0" is "1.0.0"). The
 * installed side comes from a dist-info folder name, the lock side from uv,
 * and a spelling difference must not reinstall a package on every launch.
 */
export function sameVersion(a: string, b: string): boolean {
  const canonical = (version: string) => {
    const [main, local] = version.trim().toLowerCase().replace(/^v/, '').split('+', 2);
    const match = /^(\d+(?:\.\d+)*)(.*)$/.exec(main);
    if (!match) return version.trim().toLowerCase();
    const release = match[1].split('.').map(Number);
    while (release.length > 1 && release[release.length - 1] === 0) release.pop();
    return `${release.join('.')}${match[2]}${local ? `+${local}` : ''}`;
  };
  return canonical(a) === canonical(b);
}

export interface PackageChange {
  name: string;
  /** The installed version, or undefined when the package is missing. */
  from?: string;
  to: string;
}

/** What has to move for the environment to match the lock. */
export function planReconcile(
  lock: Map<string, string>,
  installed: Map<string, string>,
  leaveAsInstalled: Set<string>,
): PackageChange[] {
  const changes: PackageChange[] = [];
  for (const [name, version] of lock) {
    const current = installed.get(name);
    if (current !== undefined && sameVersion(current, version)) continue;
    if (current !== undefined && leaveAsInstalled.has(name)) continue;
    changes.push({ name, from: current, to: version });
  }
  return changes.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The installed packages that are off the lock because the user moved them:
 * not at the locked version, and not at the one Vapourkit last put in place
 * (`placed`), which an app update that raises the lock leaves behind. Without
 * that record every difference counts as the user's.
 */
export function userChangedPackages(
  lock: Map<string, string>,
  installed: Map<string, string>,
  placed: Map<string, string> | undefined,
): Set<string> {
  const changed = new Set<string>();
  for (const [name, version] of lock) {
    const current = installed.get(name);
    if (current === undefined || sameVersion(current, version)) continue;
    const ours = placed?.get(name);
    if (ours !== undefined && sameVersion(current, ours)) continue;
    changed.add(name);
  }
  return changed;
}

const REQUIRES_DIST = /^Requires-Dist:\s*([A-Za-z0-9][A-Za-z0-9._-]*)/;

/** Project names a METADATA file requires, markers ignored (so: every one it might). */
export function requiredNames(metadata: string): string[] {
  const names: string[] = [];
  for (const line of metadata.split(/\r?\n/)) {
    if (line.trim() === '') break; // headers end at the first blank line
    const match = REQUIRES_DIST.exec(line);
    if (match) names.push(normalizePackageName(match[1]));
  }
  return names;
}

/** torch, torchvision and their requirements, when torch is installed. */
export async function torchClosure(sitePackages: string, installed: Map<string, string>): Promise<Set<string>> {
  const roots = ['torch', 'torchvision'].filter(name => installed.has(name));
  const closure = new Set<string>(roots);
  if (roots.length === 0) return closure;
  let entries: string[] = [];
  try {
    entries = await fs.readdir(sitePackages);
  } catch {
    return closure;
  }
  for (const root of roots) {
    const distInfo = entries.find(entry =>
      entry.toLowerCase().endsWith('.dist-info') && normalizePackageName(entry.slice(0, entry.indexOf('-'))) === root);
    if (!distInfo) continue;
    try {
      const metadata = await fs.readFile(path.join(sitePackages, distInfo, 'METADATA'), 'utf8');
      for (const name of requiredNames(metadata)) closure.add(name);
    } catch {
      // No METADATA: the root alone is left as installed.
    }
  }
  return closure;
}

/** Index flags that reach every locked package: the plugin install's plus torch's own. */
export function reconcileIndexArgs(pluginIndexArgs: string[], torchArgs: string[]): string[] {
  const args = [...pluginIndexArgs];
  const torchIndex = torchArgs.indexOf('--index-url');
  if (torchIndex >= 0) args.push('--extra-index-url', torchArgs[torchIndex + 1]);
  return args;
}

/**
 * Stage 1's pip arguments. `pip wheel` rather than `pip download`: it saves a
 * published wheel as it is and builds a source-only release into one, so the
 * staging folder holds only wheels and stage 2 never has to build. 2.2.0's
 * `pip download` staged tensorrt-cu13's sdist, and the offline install then
 * failed on its build requirement ("No matching distribution found for
 * setuptools>=61.0") on every launch.
 */
export function stagingWheelArgs(pins: string[], stagingDir: string, cacheDir: string, indexArgs: string[]): string[] {
  return ['-m', 'pip', 'wheel', '--no-deps', '--cache-dir', cacheDir, '-w', stagingDir, ...indexArgs, ...pins];
}

/** Files in the staging folder that are not wheels: what stage 2 would have to build. */
export async function unbuiltArchives(stagingDir: string): Promise<string[]> {
  const entries = await fs.readdir(stagingDir, { withFileTypes: true });
  return entries.filter(entry => entry.isFile() && !entry.name.toLowerCase().endsWith('.whl')).map(entry => entry.name).sort();
}

export interface ReconcileRunner {
  download(pins: string[], stagingDir: string): Promise<void>;
  installFromStaging(pins: string[], stagingDir: string): Promise<void>;
  reinstall(pins: string[]): Promise<void>;
  smokeCheck(): Promise<void>;
}

export type ReconcileOutcome =
  | { status: 'unchanged' }
  | { status: 'applied'; changes: PackageChange[] }
  | { status: 'failed'; stage: 'download' | 'install' | 'smoke'; error: unknown; rolledBack: boolean };

/** Applies `changes` through the three stages; never throws. */
export async function applyChanges(changes: PackageChange[], stagingDir: string, run: ReconcileRunner): Promise<ReconcileOutcome> {
  if (changes.length === 0) return { status: 'unchanged' };
  const pins = changes.map(change => `${change.name}==${change.to}`);
  await fs.rm(stagingDir, { recursive: true, force: true });
  await fs.mkdir(stagingDir, { recursive: true });
  try {
    try {
      await run.download(pins, stagingDir);
    } catch (error) {
      return { status: 'failed', stage: 'download', error, rolledBack: false };
    }
    let stage: 'install' | 'smoke' = 'install';
    try {
      await run.installFromStaging(pins, stagingDir);
      stage = 'smoke';
      await run.smokeCheck();
      return { status: 'applied', changes };
    } catch (error) {
      // Put back what was there; packages that were missing stay installed,
      // as nothing needed them gone.
      const previous = changes.filter(change => change.from !== undefined).map(change => `${change.name}==${change.from}`);
      let rolledBack = previous.length === 0;
      if (previous.length > 0) {
        try {
          await run.reinstall(previous);
          rolledBack = true;
        } catch {
          rolledBack = false;
        }
      }
      return { status: 'failed', stage, error, rolledBack };
    }
  } finally {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}
