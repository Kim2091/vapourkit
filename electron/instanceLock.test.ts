import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { SWAP_LOCK_WAIT_MS, acquireInstanceLock, startedBySwap, withUserDataAt } from './instanceLock';
import { SWAP_SCRIPT, swapPaths } from './portableSwap';

/** A clock that moves only when the lock waits. */
function fakeDeps(attempts: boolean[]) {
  let time = 0;
  const log: string[] = [];
  let calls = 0;
  return {
    deps: {
      request: () => attempts[Math.min(calls++, attempts.length - 1)],
      sleep: async (ms: number) => { time += ms; },
      now: () => time,
      log: (message: string) => log.push(message),
    },
    log,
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

  it('is known by the files the swap leaves: pending.json for the new version, result.json after a rollback', () => {
    const installDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-swap-start-'));
    temps.push(installDir);
    const paths = swapPaths(installDir);
    const workDir = path.join(installDir, '.vapourkit-update');
    fs.mkdirSync(workDir);
    expect(startedBySwap(workDir)).toBe(false);
    fs.writeFileSync(path.join(workDir, path.win32.basename(paths.pending)), '{}');
    expect(startedBySwap(workDir)).toBe(true);
    fs.rmSync(path.join(workDir, 'pending.json'));
    fs.writeFileSync(path.join(workDir, path.win32.basename(paths.result)), '{}');
    expect(startedBySwap(workDir)).toBe(true);
    // Both scripts remove pending.json only as they finish, after the
    // result is written, and start the old version after that.
    expect(SWAP_SCRIPT).toMatch(/Finish 'rolled-back' \$why\r?\nStart-App/);
  });
});
