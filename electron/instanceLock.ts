// electron/instanceLock.ts — one Vapourkit per data folder.
//
// Two copies running on one data folder each keep their own settings, queue
// and timeline in memory, and whichever saves last wins: the other's edits
// are lost. So a second start on the same data folder hands over to the
// running one (which comes to the front) and exits.
//
// Electron's lock (app.requestSingleInstanceLock) is scoped by the userData
// folder at the moment it is taken. That is not the data folder everywhere:
// a development run keeps its data in the checkout but its userData under
// ~/.config, as an AppImage does, and VAPOURKIT_DATA_DIR moves the data
// folder alone. So the lock is taken with userData pointed, for that one
// call, at a folder inside the data folder, and put back before anything
// else reads it. Two portable copies, or a development run beside an
// installed one, still run side by side.
//
// The portable update hands over between processes: the swap script waits
// for the old version to exit, starts the new one, and on a rollback starts
// the old one again. A process that is still shutting down can hold the lock
// for a moment after that, so a version the swap started waits for the lock
// instead of giving up (which the script would take for a failed start and
// roll back).

import * as fs from 'fs';
import * as path from 'path';

/** The folder the lock lives in, inside the data folder. */
export const LOCK_DIR_NAME = 'instance-lock';

export interface InstanceLockDeps {
  /** One attempt at the lock (app.requestSingleInstanceLock under the lock's userData). */
  request: () => boolean;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (message: string) => void;
}

/**
 * Takes the lock. `waitMs` > 0 (a start by the update's swap) keeps trying
 * that long while the previous process lets go. Each failed attempt also
 * brings the running instance to the front, which is harmless while it
 * is shutting down.
 */
export async function acquireInstanceLock(deps: InstanceLockDeps, waitMs: number, retryMs = 500): Promise<boolean> {
  if (deps.request()) return true;
  if (waitMs <= 0) return false;
  deps.log(`Another Vapourkit still holds this data folder; waiting up to ${Math.round(waitMs / 1000)} s for it to close (started by an update)`);
  const deadline = deps.now() + waitMs;
  while (deps.now() < deadline) {
    await deps.sleep(retryMs);
    if (deps.request()) {
      deps.log('The other Vapourkit closed; continuing');
      return true;
    }
  }
  return false;
}

/**
 * Runs `take` with userData pointed at `lockDir`, then puts it back, so the
 * lock follows the data folder while the profile (local storage, caches)
 * stays where it always was.
 */
export function withUserDataAt<T>(
  app: { getPath: (name: 'userData') => string; setPath: (name: 'userData', value: string) => void },
  lockDir: string,
  take: () => T,
): T {
  const userData = app.getPath('userData');
  if (path.resolve(userData) === path.resolve(lockDir)) return take();
  fs.mkdirSync(lockDir, { recursive: true });
  app.setPath('userData', lockDir);
  try {
    return take();
  } finally {
    app.setPath('userData', userData);
  }
}

/**
 * Whether the portable update's swap started this process: as the new
 * version (pending.json is there until the swap finishes) or as the old one
 * again after a rollback or a failed swap (result.json is there until this
 * start reads it). Either script, this version's or 2.2.0-RC1/RC2's.
 */
export function startedBySwap(workDir: string, exists: (file: string) => boolean = fs.existsSync): boolean {
  return exists(path.join(workDir, 'pending.json')) || exists(path.join(workDir, 'result.json'));
}

/** How long a start by the swap waits for the lock. The swap allows 120 s for the whole start. */
export const SWAP_LOCK_WAIT_MS = 30_000;
