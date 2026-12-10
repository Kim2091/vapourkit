// Updating a 2.2.0-RC1 or RC2 portable build to this one.
//
// The version updated from runs the swap, and those two shipped a script
// (electron/__fixtures__/swap-2.2.0-rc2.ps1, byte for byte the SWAP_SCRIPT of
// b9a2b24; RC1's is the same) that moves everything beside the exe except
// data\ into backup\ and deletes backup\ once the new version confirms. This
// version moves the user's entries back out first (rescueFromOldSwap).
//
// Off Windows there is no PowerShell 5.1 to run that script, so
// runRc2Swap below does what it does, step for step; the first test pins
// the script's lines it copies. On Windows the drill runs the real script.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { HOST } from './platform/host';
import {
  APP_ENTRIES,
  SWAP_DIR_NAME,
  SWAP_SCRIPT,
  cleanSwapLeftovers,
  isOldScriptSwap,
  type OldSwapRescue,
  rescueFromOldSwap,
  swapLogTime,
  swapPaths,
} from './portableSwap';

const RC2_SCRIPT = fs.readFileSync(path.join(__dirname, '__fixtures__', 'swap-2.2.0-rc2.ps1'), 'utf8');
const EXE = 'Vapourkit.exe';
// Local time, as the swap scripts write it: 07:30:00 on the clock in any time zone.
const NOW = new Date(2026, 11, 10, 7, 30, 0);

const temps: string[] = [];
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-rc2-swap-'));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  // Windows keeps a folder busy for a moment after a process in it exits.
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const read = (file: string) => fs.readFileSync(file, 'utf8');
const workDirOf = (installDir: string) => path.join(installDir, SWAP_DIR_NAME);

/**
 * An RC2 portable install with the user's things beside the exe, and the new
 * build staged, as RC2's updater leaves them just before its script runs.
 */
function rc2Install(options: { newShips?: string[] } = {}) {
  const installDir = tempDir();
  const workDir = workDirOf(installDir);
  write(path.join(installDir, EXE), 'rc2 exe');
  write(path.join(installDir, 'resources', 'app.asar'), 'rc2');
  write(path.join(installDir, 'locales', 'en-US.pak'), 'rc2');
  for (const name of ['chrome_100_percent.pak', 'ffmpeg.dll', 'icudtl.dat', 'LICENSE.electron.txt']) write(path.join(installDir, name), 'rc2');
  write(path.join(installDir, 'data', 'config', 'app-config.json'), '{"keep":true}');
  // The user's own:
  write(path.join(installDir, 'models', 'mine.onnx'), 'my model');
  write(path.join(installDir, 'output', 'done.mkv'), 'my video');
  write(path.join(installDir, 'my video.mkv'), 'my video');
  write(path.join(installDir, 'notes.txt'), 'my notes');
  const staged = path.join(workDir, 'staging', 'Vapourkit-2.2.0');
  write(path.join(staged, EXE), 'new exe');
  write(path.join(staged, 'resources', 'app.asar'), 'new');
  write(path.join(staged, 'locales', 'en-US.pak'), 'new');
  for (const name of ['chrome_100_percent.pak', 'ffmpeg.dll', 'icudtl.dat', 'LICENSE.electron.txt']) write(path.join(staged, name), 'new');
  for (const name of options.newShips ?? []) write(path.join(staged, name), 'shipped by the new build');
  // What RC2's swapPortable writes before starting the script: no plan.
  write(path.join(workDir, 'swap.ps1'), RC2_SCRIPT);
  write(path.join(workDir, 'pending.json'), JSON.stringify({ version: '2.2.0', from: '2.2.0-RC2' }));
  return { installDir, workDir, staged };
}

/**
 * What RC2's script does, in its order (see the fixture): move everything
 * but data\ and its own folder into backup\, move the staged files in,
 * start the new version and wait for `confirmed`. Confirmed: delete
 * `confirmed`, backup\ and staging\. Not confirmed: undo both moves.
 */
async function runRc2Swap(installDir: string, stagedRoot: string, startNewVersion: () => Promise<void> | void): Promise<'updated' | 'rolled-back'> {
  const workDir = workDirOf(installDir);
  const backup = path.join(workDir, 'backup');
  const confirm = path.join(workDir, 'confirmed');
  const keep = ['data', SWAP_DIR_NAME].map(name => name.toLowerCase());
  const out: string[] = [];
  const into: string[] = [];
  fs.mkdirSync(backup, { recursive: true });
  for (const name of fs.readdirSync(installDir)) {
    if (keep.includes(name.toLowerCase())) continue;
    fs.renameSync(path.join(installDir, name), path.join(backup, name));
    out.push(name);
  }
  for (const name of fs.readdirSync(stagedRoot)) {
    fs.renameSync(path.join(stagedRoot, name), path.join(installDir, name));
    into.push(name);
  }
  fs.rmSync(confirm, { force: true });
  await startNewVersion();
  if (fs.existsSync(confirm)) {
    fs.rmSync(confirm, { force: true });
    fs.rmSync(backup, { recursive: true, force: true });
    fs.rmSync(path.join(workDir, 'staging'), { recursive: true, force: true });
    fs.rmSync(path.join(workDir, 'pending.json'), { force: true });
    return 'updated';
  }
  for (const name of [...into].reverse()) {
    if (fs.existsSync(path.join(installDir, name))) fs.renameSync(path.join(installDir, name), path.join(stagedRoot, name));
  }
  for (const name of [...out].reverse()) {
    if (fs.existsSync(path.join(backup, name))) fs.renameSync(path.join(backup, name), path.join(installDir, name));
  }
  fs.rmSync(path.join(workDir, 'pending.json'), { force: true });
  return 'rolled-back';
}

/** What this build does when the swap starts it (settlePortableSwap): rescue, then confirm if that is safe. */
function newVersionStarts(installDir: string, fsOps?: Parameters<typeof rescueFromOldSwap>[4]) {
  const log: string[] = [];
  expect(isOldScriptSwap(installDir)).toBe(true);
  const rescue = rescueFromOldSwap(installDir, EXE, message => log.push(message), NOW, fsOps);
  if (rescue.safeToConfirm) write(path.join(workDirOf(installDir), 'confirmed'), 'ok');
  return { rescue, log };
}

describe('updating from 2.2.0-RC1/RC2', () => {
  it('copies the fixture script faithfully: what it keeps, moves and deletes', () => {
    expect(RC2_SCRIPT).toContain("$keep = @('data', (Split-Path -Leaf $WorkDir))");
    expect(RC2_SCRIPT).toContain('Move-Children $InstallDir $backup $keep $out');
    expect(RC2_SCRIPT).toContain('Move-Children $StagedRoot $InstallDir @() $in');
    // On confirm it deletes backup\ and staging\ by name, and nothing else recursively.
    const recursive = RC2_SCRIPT.split('\n').filter(line => line.includes('-Recurse'));
    expect(recursive.map(line => line.trim())).toEqual([
      'Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue',
      "Remove-Item -LiteralPath (Join-Path $WorkDir 'staging') -Recurse -Force -ErrorAction SilentlyContinue",
    ]);
    expect(RC2_SCRIPT).toContain("$backup = Join-Path $WorkDir 'backup'");
    // It reads no plan, which is how this build tells it from its own.
    expect(RC2_SCRIPT).not.toContain('plan.json');
    expect(SWAP_SCRIPT).toContain('plan.json');
  });

  it('loses the user\'s files without the rescue (the bug)', async () => {
    const { installDir, staged } = rc2Install();
    const outcome = await runRc2Swap(installDir, staged, () => write(path.join(workDirOf(installDir), 'confirmed'), 'ok'));
    expect(outcome).toBe('updated');
    expect(fs.existsSync(path.join(installDir, 'models'))).toBe(false);
    expect(fs.existsSync(path.join(installDir, 'my video.mkv'))).toBe(false);
  });

  it('puts the user\'s files back before confirming, so the old script deletes only its own', async () => {
    const { installDir, workDir, staged } = rc2Install({ newShips: ['notes.txt'] });
    const seen: { rescue?: OldSwapRescue } = {};
    const outcome = await runRc2Swap(installDir, staged, () => { seen.rescue = newVersionStarts(installDir).rescue; });
    expect(outcome).toBe('updated');

    expect(read(path.join(installDir, 'models', 'mine.onnx'))).toBe('my model');
    expect(read(path.join(installDir, 'output', 'done.mkv'))).toBe('my video');
    expect(read(path.join(installDir, 'my video.mkv'))).toBe('my video');
    // The new build has a notes.txt: the user's sits beside it, renamed.
    expect(read(path.join(installDir, 'notes.txt'))).toBe('shipped by the new build');
    expect(read(path.join(installDir, 'notes (before update).txt'))).toBe('my notes');
    // The new version is in place, data untouched, and the old app's files are gone.
    expect(read(path.join(installDir, EXE))).toBe('new exe');
    expect(read(path.join(installDir, 'resources', 'app.asar'))).toBe('new');
    expect(read(path.join(installDir, 'data', 'config', 'app-config.json'))).toBe('{"keep":true}');
    expect(fs.existsSync(path.join(workDir, 'backup'))).toBe(false);
    expect(fs.existsSync(path.join(workDir, 'staging'))).toBe(false);

    expect(seen.rescue!.report).toEqual({
      folder: installDir,
      restored: expect.arrayContaining(['models', 'output', 'my video.mkv']),
      renamed: [{ name: 'notes.txt', as: 'notes (before update).txt' }],
      kept: [],
      keptIn: null,
      backupKeptIn: null,
    });
    expect(seen.rescue!.report!.restored).toHaveLength(3);
    // Every move is in the swap log, beside the old script's lines, in the
    // local time the scripts write (Get-Date -Format 'yyyy-MM-dd HH:mm:ss').
    const swapLog = read(path.join(workDir, 'swap.log'));
    expect(swapLog).toContain('[2026-12-10 07:30:00] put back models\r\n');
    expect(swapLog).toContain('[2026-12-10 07:30:00] put back notes.txt as notes (before update).txt\r\n');
  });

  it('writes swap.log times and kept-folder names in local time, as the scripts do', () => {
    expect(RC2_SCRIPT).toContain("Get-Date -Format 'yyyy-MM-dd HH:mm:ss'");
    expect(SWAP_SCRIPT).toContain("Get-Date -Format 'yyyy-MM-dd HH:mm:ss'");
    expect(swapLogTime(new Date(2026, 0, 2, 3, 4, 5))).toBe('2026-01-02 03:04:05');
    expect(swapLogTime(new Date(2026, 11, 31, 23, 59, 59))).toBe('2026-12-31 23:59:59');
    // Not UTC: an instant shown in the local clock's hours.
    const instant = new Date(Date.UTC(2026, 11, 10, 15, 14, 0));
    expect(swapLogTime(instant).slice(11, 13)).toBe(String(instant.getHours()).padStart(2, '0'));
  });

  it('never overwrites: a name taken since gets the next free "(before update)" name', () => {
    const { installDir, workDir } = rc2Install();
    write(path.join(workDir, 'backup', 'clip.mkv'), 'mine');
    write(path.join(workDir, 'backup', EXE), 'rc2 exe');
    write(path.join(installDir, 'clip.mkv'), 'appeared meanwhile');
    write(path.join(installDir, 'clip (before update).mkv'), 'also taken');
    const rescue = rescueFromOldSwap(installDir, EXE, () => undefined, NOW);
    expect(rescue.report?.renamed).toEqual([{ name: 'clip.mkv', as: 'clip (before update 2).mkv' }]);
    expect(read(path.join(installDir, 'clip.mkv'))).toBe('appeared meanwhile');
    expect(read(path.join(installDir, 'clip (before update 2).mkv'))).toBe('mine');
    // The old exe is the app's own: left for the old script.
    expect(fs.existsSync(path.join(workDir, 'backup', EXE))).toBe(true);
  });

  it('leaves every entry of the RC2 build for the old script, and says nothing when nothing of the user\'s was moved', () => {
    const installDir = tempDir();
    const backup = path.join(workDirOf(installDir), 'backup');
    for (const name of [...APP_ENTRIES, EXE]) write(path.join(backup, name), 'rc2');
    write(path.join(workDirOf(installDir), 'swap.ps1'), RC2_SCRIPT);
    write(path.join(installDir, EXE), 'new');
    const rescue = rescueFromOldSwap(installDir, EXE, () => undefined, NOW);
    expect(rescue).toEqual({ report: null, safeToConfirm: true });
    expect(fs.readdirSync(backup).sort()).toEqual([...APP_ENTRIES, EXE].sort());
  });

  it('moves what cannot go back beside the exe into a kept folder the old script does not delete', async () => {
    const { installDir, workDir, staged } = rc2Install();
    const failInto = (name: string) => ({
      rename: (from: string, to: string) => {
        if (path.basename(from) === name && path.dirname(to) === installDir) throw new Error('EPERM: in use');
        fs.renameSync(from, to);
      },
      exists: fs.existsSync,
    });
    const seen: { rescue?: OldSwapRescue } = {};
    const outcome = await runRc2Swap(installDir, staged, () => { seen.rescue = newVersionStarts(installDir, failInto('models')).rescue; });
    expect(outcome).toBe('updated');
    const keptIn = path.join(workDir, 'kept-2026-12-10-07-30-00');
    expect(seen.rescue!.report).toMatchObject({ kept: ['models'], keptIn, backupKeptIn: null });
    expect(read(path.join(keptIn, 'models', 'mine.onnx'))).toBe('my model');
    expect(read(path.join(installDir, 'output', 'done.mkv'))).toBe('my video');
  });

  it('keeps the whole backup folder when a file cannot be moved out of it at all', async () => {
    const { installDir, workDir, staged } = rc2Install();
    const stuckOnModels = {
      rename: (from: string, to: string) => {
        if (path.basename(from) === 'models') throw new Error('EBUSY: locked');
        fs.renameSync(from, to);
      },
      exists: fs.existsSync,
    };
    const seen: { rescue?: OldSwapRescue } = {};
    const outcome = await runRc2Swap(installDir, staged, () => { seen.rescue = newVersionStarts(installDir, stuckOnModels).rescue; });
    expect(outcome).toBe('updated');
    const backupKeptIn = path.join(workDir, 'kept-2026-12-10-07-30-00-backup');
    expect(seen.rescue!.report).toMatchObject({ kept: [], backupKeptIn });
    expect(read(path.join(backupKeptIn, 'models', 'mine.onnx'))).toBe('my model');
    expect(read(path.join(installDir, 'my video.mkv'))).toBe('my video');
  });

  it('does not confirm when nothing can be moved, so the old script undoes the update with every file', async () => {
    const { installDir, staged } = rc2Install();
    const nothingMoves = { rename: () => { throw new Error('EACCES'); }, exists: fs.existsSync };
    const seen: { rescue?: OldSwapRescue } = {};
    const outcome = await runRc2Swap(installDir, staged, () => { seen.rescue = newVersionStarts(installDir, nothingMoves).rescue; });
    expect(seen.rescue!.safeToConfirm).toBe(false);
    expect(outcome).toBe('rolled-back');
    expect(read(path.join(installDir, EXE))).toBe('rc2 exe');
    expect(read(path.join(installDir, 'models', 'mine.onnx'))).toBe('my model');
    expect(read(path.join(installDir, 'notes.txt'))).toBe('my notes');
  });

  it('tells its own swap from the old one', () => {
    const { installDir, workDir } = rc2Install();
    expect(isOldScriptSwap(installDir)).toBe(false); // no backup\ yet
    fs.mkdirSync(path.join(workDir, 'backup'));
    expect(isOldScriptSwap(installDir)).toBe(true);
    write(path.join(workDir, 'swap.ps1'), SWAP_SCRIPT);
    expect(isOldScriptSwap(installDir)).toBe(false);
    fs.rmSync(path.join(workDir, 'swap.ps1'));
    expect(isOldScriptSwap(installDir)).toBe(true);
    write(path.join(workDir, 'plan.json'), '{"moveOut":[],"keepAside":[]}');
    expect(isOldScriptSwap(installDir)).toBe(false);
  });
});

describe('after a rolled-back update', () => {
  it('removes staging\\ and an empty backup\\ at the next start, and nothing while a swap is pending', () => {
    const installDir = tempDir();
    const workDir = workDirOf(installDir);
    write(path.join(workDir, 'staging', 'Vapourkit-2.2.0', EXE), 'new');
    fs.mkdirSync(path.join(workDir, 'backup'));
    write(path.join(workDir, 'swap.log'), 'log');
    write(path.join(workDir, 'pending.json'), '{}');
    cleanSwapLeftovers(installDir, () => undefined);
    expect(fs.existsSync(path.join(workDir, 'staging'))).toBe(true);

    fs.rmSync(path.join(workDir, 'pending.json'));
    const log: string[] = [];
    cleanSwapLeftovers(installDir, message => log.push(message));
    expect(fs.existsSync(path.join(workDir, 'staging'))).toBe(false);
    expect(fs.existsSync(path.join(workDir, 'backup'))).toBe(false);
    expect(read(path.join(workDir, 'swap.log'))).toBe('log');
    expect(log.join('\n')).toMatch(/staging/);
  });

  it('leaves a backup\\ that still holds something', () => {
    const installDir = tempDir();
    const workDir = workDirOf(installDir);
    write(path.join(workDir, 'backup', 'models', 'mine.onnx'), 'mine');
    cleanSwapLeftovers(installDir, () => undefined);
    expect(read(path.join(workDir, 'backup', 'models', 'mine.onnx'))).toBe('mine');
  });
});

// The real RC2 script under Windows PowerShell 5.1. The fake new version is
// a batch file that only stays running; the test does what this build does
// on start (the rescue), then writes `confirmed`, and the script finishes.
describe.runIf(HOST === 'win32')('RC2 script drill (Windows)', () => {
  it('runs the real RC2 script and the user\'s files survive', async () => {
    const { installDir, workDir, staged } = rc2Install({ newShips: ['notes.txt'] });
    // The fake exe: a batch file that marks it started and runs until the
    // test writes `stop` (it runs in the install folder, which Windows will
    // not delete while it does).
    const app = 'app.cmd';
    write(path.join(staged, app), [
      '@echo off',
      'echo started> "%~dp0new-started"',
      'for /l %%i in (1,1,240) do (',
      '  if exist "%~dp0stop" exit /b 0',
      '  ping -n 2 127.0.0.1 >nul',
      ')',
      '',
    ].join('\r\n'));
    const paths = swapPaths(installDir);
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(workDir, 'swap.ps1'),
      '-InstallDir', installDir, '-WorkDir', workDir, '-StagedRoot', staged, '-Exe', app, '-WaitPid', '0', '-ConfirmSeconds', '60',
    ], { stdio: 'ignore' });
    const exited = new Promise<number | null>(resolve => child.on('exit', resolve));
    const started = path.join(installDir, 'new-started');
    for (let i = 0; i < 120 && !fs.existsSync(started); i++) await new Promise(r => setTimeout(r, 250));
    expect(fs.existsSync(started)).toBe(true);

    const rescue = rescueFromOldSwap(installDir, EXE, () => undefined);
    expect(rescue.safeToConfirm).toBe(true);
    write(path.join(workDir, 'confirmed'), 'ok');
    expect(await exited).toBe(0);
    // Let the fake app see `stop` (it checks every second) before cleanup.
    write(path.join(installDir, 'stop'), 'stop');
    await new Promise(r => setTimeout(r, 2500));

    expect(read(path.join(installDir, 'models', 'mine.onnx'))).toBe('my model');
    expect(read(path.join(installDir, 'output', 'done.mkv'))).toBe('my video');
    expect(read(path.join(installDir, 'my video.mkv'))).toBe('my video');
    expect(read(path.join(installDir, 'notes (before update).txt'))).toBe('my notes');
    expect(fs.existsSync(path.join(workDir, 'backup'))).toBe(false);
    expect(read(paths.result)).toMatch(/updated/);
  }, 180_000);
});
