import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { SWAP_FILE_FRESH_MS, SWAP_LOCK_WAIT_MS, acquireInstanceLock, isLockRetry, startedBySwap, withUserDataAt } from './instanceLock';
import { SWAP_SCRIPT, swapPaths } from './portableSwap';

/** A clock that moves only when the lock waits. */
function fakeDeps(attempts: boolean[]) {
  let time = 0;
  const log: string[] = [];
  const retries: boolean[] = [];
  let calls = 0;
  return {
    deps: {
      request: (retry: boolean) => {
        retries.push(retry);
        return attempts[Math.min(calls++, attempts.length - 1)];
      },
      sleep: async (ms: number) => { time += ms; },
      now: () => time,
      log: (message: string) => log.push(message),
    },
    log,
    retries,
    calls: () => calls,
    elapsed: () => time,
  };
}

describe('the data folder lock', () => {
  it('is taken at once when nothing else holds it', async () => {
    const fake = fakeDeps([true]);
    expect(await acquireInstanceLock(fake.deps, SWAP_LOCK_WAIT_MS)).toBe(true);
    expect(fake.calls()).toBe(1);
    expect(fake.log).toEqual([]);
  });

  it('gives up at once on a normal second start, so the running one is shown instead', async () => {
    const fake = fakeDeps([false]);
    expect(await acquireInstanceLock(fake.deps, 0)).toBe(false);
    expect(fake.calls()).toBe(1);
    expect(fake.elapsed()).toBe(0);
  });

  it('waits for an old version that is still shutting down when the update started this one', async () => {
    // The old process lets go after about 3 s.
    const fake = fakeDeps([false, false, false, false, false, false, true]);
    expect(await acquireInstanceLock(fake.deps, SWAP_LOCK_WAIT_MS)).toBe(true);
    expect(fake.elapsed()).toBe(3000);
    expect(fake.log.join('\n')).toMatch(/waiting up to 30 s/);
  });

  it('brings the running window to the front on the first attempt only', async () => {
    const fake = fakeDeps([false]);
    await acquireInstanceLock(fake.deps, SWAP_LOCK_WAIT_MS);
    expect(fake.retries.length).toBe(SWAP_LOCK_WAIT_MS / 500 + 1);
    expect(fake.retries.filter(retry => !retry)).toEqual([false]);
    expect(fake.retries[0]).toBe(false);
    // What the running instance receives as additionalData.
    expect(isLockRetry({ vapourkitLockRetry: true })).toBe(true);
    expect(isLockRetry({ vapourkitLockRetry: false })).toBe(false);
    // A start by a version without this (or anything else) is always shown.
    expect(isLockRetry(undefined)).toBe(false);
    expect(isLockRetry(null)).toBe(false);
    expect(isLockRetry({})).toBe(false);
  });

  it('stops waiting in time for the swap to see the start fail and roll back', async () => {
    const fake = fakeDeps([false]);
    expect(await acquireInstanceLock(fake.deps, SWAP_LOCK_WAIT_MS)).toBe(false);
    expect(fake.elapsed()).toBe(SWAP_LOCK_WAIT_MS);
    // The swap waits up to ConfirmSeconds (120 by default) for the new
    // version to confirm; the wait leaves most of that for the start itself.
    expect(SWAP_SCRIPT).toContain('[int]$ConfirmSeconds = 120');
    expect(SWAP_LOCK_WAIT_MS).toBeLessThanOrEqual(60_000);
  });
});

describe('the lock\'s scope', () => {
  const temps: string[] = [];
  afterEach(() => { for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

  it('is taken under the data folder and userData is put back, even when taking it throws', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-lock-'));
    temps.push(dir);
    let userData = path.join(dir, 'profile');
    const app = { getPath: () => userData, setPath: (_: 'userData', value: string) => { userData = value; } };
    const lockDir = path.join(dir, 'data', 'instance-lock');
    const seen = withUserDataAt(app, lockDir, () => app.getPath());
    expect(seen).toBe(lockDir);
    expect(fs.existsSync(lockDir)).toBe(true);
    expect(userData).toBe(path.join(dir, 'profile'));
    expect(() => withUserDataAt(app, lockDir, () => { throw new Error('no'); })).toThrow('no');
    expect(userData).toBe(path.join(dir, 'profile'));
  });

  it('leaves userData alone when it already is the lock folder', () => {
    const calls: string[] = [];
    const app = { getPath: () => '/data/instance-lock', setPath: (_: 'userData', value: string) => { calls.push(value); } };
    expect(withUserDataAt(app, '/data/instance-lock', () => 1)).toBe(1);
    expect(calls).toEqual([]);
  });
});

describe('a start by the update', () => {
  const temps: string[] = [];
  afterEach(() => { for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

  /** The work folder's files as the swap leaves them, `age` ms old. */
  function swapFiles(files: Record<string, { age: number; text?: string }>, now = 1_000_000_000) {
    return {
      mtime: (file: string) => {
        const entry = files[path.basename(file)];
        return entry ? now - entry.age : null;
      },
      read: (file: string) => {
        const entry = files[path.basename(file)];
        if (!entry) throw new Error('ENOENT');
        return entry.text ?? '';
      },
      now: () => now,
    };
  }
  const result = (outcome: string) => `\uFEFF${JSON.stringify({ outcome, detail: '', version: '2.2.0' })}`;
  const workDir = path.join('install', '.vapourkit-update');

  it('is known by pending.json while the new version starts', () => {
    expect(startedBySwap(workDir, swapFiles({}))).toBe(false);
    expect(startedBySwap(workDir, swapFiles({ 'pending.json': { age: 3 * 60_000, text: '{}' } }))).toBe(true);
  });

  it('is known by a rolled-back or failed result, which the script writes just before it starts the old version', () => {
    expect(startedBySwap(workDir, swapFiles({ 'result.json': { age: 2000, text: result('rolled-back') } }))).toBe(true);
    expect(startedBySwap(workDir, swapFiles({ 'result.json': { age: 2000, text: result('failed') } }))).toBe(true);
    // Half written or unreadable: still a moment old, so it counts.
    expect(startedBySwap(workDir, swapFiles({ 'result.json': { age: 2000, text: '{' } }))).toBe(true);
    // Both scripts remove pending.json only as they finish, after the
    // result is written, and start the old version after that.
    expect(SWAP_SCRIPT).toMatch(/Finish 'rolled-back' \$why\r?\nStart-App/);
    expect(SWAP_SCRIPT).toMatch(/Finish 'failed' [^\n]*\r?\n\s*Start-App/);
  });

  it('is not a later start after a confirmed update, whose result stays until the next start reads it', () => {
    // The tester's case: every second start after an update waited 30 s.
    expect(startedBySwap(workDir, swapFiles({ 'result.json': { age: 1000, text: result('updated') } }))).toBe(false);
    expect(startedBySwap(workDir, swapFiles({ 'result.json': { age: 60 * 60_000, text: result('updated') } }))).toBe(false);
    // The script starts nothing after a confirmed swap.
    expect(SWAP_SCRIPT).toMatch(/Finish 'updated' ''\r?\n\s*exit 0/);
  });

  it('is not a start long after a swap whose files were left behind', () => {
    const old = SWAP_FILE_FRESH_MS + 1000;
    expect(startedBySwap(workDir, swapFiles({ 'result.json': { age: old, text: result('rolled-back') } }))).toBe(false);
    expect(startedBySwap(workDir, swapFiles({ 'pending.json': { age: old, text: '{}' } }))).toBe(false);
  });

  it('reads the real files', () => {
    const installDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-swap-start-'));
    temps.push(installDir);
    const paths = swapPaths(installDir);
    const dir = path.join(installDir, '.vapourkit-update');
    fs.mkdirSync(dir);
    expect(startedBySwap(dir)).toBe(false);
    fs.writeFileSync(path.join(dir, path.win32.basename(paths.result)), result('updated'));
    expect(startedBySwap(dir)).toBe(false);
    fs.writeFileSync(path.join(dir, path.win32.basename(paths.result)), result('rolled-back'));
    expect(startedBySwap(dir)).toBe(true);
    fs.rmSync(path.join(dir, 'result.json'));
    fs.writeFileSync(path.join(dir, path.win32.basename(paths.pending)), '{}');
    expect(startedBySwap(dir)).toBe(true);
  });
});
