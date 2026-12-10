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
import { stripBom } from './textFile';

/** The folder the lock lives in, inside the data folder. */
export const LOCK_DIR_NAME = 'instance-lock';

export interface InstanceLockDeps {
  /**
   * One attempt at the lock (app.requestSingleInstanceLock under the lock's
   * userData). `retry` is false for the first attempt only; the running
   * instance comes to the front for that one (LockRequest).
   */
  request: (retry: boolean) => boolean;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (message: string) => void;
}

/**
 * What a start sends the running instance with each attempt at the lock
 * (the additionalData of app.requestSingleInstanceLock). A retry only asks
 * a quitting instance to let go; the window comes to the front once.
 */
export interface LockRequest {
  vapourkitLockRetry: boolean;
}

/** Whether a second-instance message is a retry by a start that already brought the window to the front. */
export function isLockRetry(additionalData: unknown): boolean {
  return typeof additionalData === 'object' && additionalData !== null
    && (additionalData as Partial<LockRequest>).vapourkitLockRetry === true;
}

/**
 * Takes the lock. `waitMs` > 0 (a start by the update's swap) keeps trying
 * that long while the previous process lets go. Only the first attempt
 * brings the running instance to the front; the retries are marked so it
 * does not do it again (an instance that is quitting lets go on any of them).
 */
export async function acquireInstanceLock(deps: InstanceLockDeps, waitMs: number, retryMs = 500): Promise<boolean> {
  if (deps.request(false)) return true;
  if (waitMs <= 0) return false;
  deps.log(`Another Vapourkit still holds this data folder; waiting up to ${Math.round(waitMs / 1000)} s for it to close (started by an update)`);
  const deadline = deps.now() + waitMs;
  while (deps.now() < deadline) {
    await deps.sleep(retryMs);
    if (deps.request(true)) {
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
 * How old the swap's files may be for a start to count as one the swap just
 * made. pending.json is written as the old version quits; the script waits
 * up to 120 s for it to exit, retries the moves for about 30 s and then
 * starts the new version. result.json is written just before the script
 * starts the old version again. Anything older is left over.
 */
export const SWAP_FILE_FRESH_MS = 10 * 60_000;

export interface SwapFileAccess {
  /** Modification time in ms, or null when the file is not there. */
  mtime: (file: string) => number | null;
  read: (file: string) => string;
  now: () => number;
}

const realSwapFiles: SwapFileAccess = {
  mtime: file => {
    try {
      return fs.statSync(file).mtimeMs;
    } catch {
      return null;
    }
  },
  read: file => fs.readFileSync(file, 'utf8'),
  now: () => Date.now(),
};

/**
 * Whether the portable update's swap just started this process, so it waits
 * for the previous one to let go of the data folder:
 *  - as the new version: pending.json is there until the swap finishes;
 *  - as the old version again after a rollback or a failed swap: the script
 *    writes result.json (outcome rolled-back or failed), then starts it.
 * A confirmed swap (outcome updated) starts nothing after writing its
 * result, which stays until the next start reads it, so that one never
 * counts; nor does either file once it is older than SWAP_FILE_FRESH_MS.
 * Both scripts (this version's and 2.2.0-RC1/RC2's) write these files the
 * same way.
 */
export function startedBySwap(workDir: string, files: SwapFileAccess = realSwapFiles): boolean {
  const fresh = (mtime: number | null) => mtime !== null && files.now() - mtime < SWAP_FILE_FRESH_MS;
  if (fresh(files.mtime(path.join(workDir, 'pending.json')))) return true;
  const result = path.join(workDir, 'result.json');
  if (!fresh(files.mtime(result))) return false;
  try {
    const outcome = (JSON.parse(stripBom(files.read(result))) as { outcome?: unknown }).outcome;
    return outcome !== 'updated';
  } catch {
    // Unreadable, but written by the swap a moment ago all the same.
    return true;
  }
}

/** How long a start by the swap waits for the lock. The swap allows 120 s for the whole start. */
export const SWAP_LOCK_WAIT_MS = 30_000;
