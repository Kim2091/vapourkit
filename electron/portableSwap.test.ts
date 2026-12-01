import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { HOST } from './platform/host';
import {
  SWAP_DIR_NAME,
  SWAP_SCRIPT,
  pendingSwapFor,
  stagedRoot,
  swapPaths,
  swapScriptArgs,
  takeSwapResult,
} from './portableSwap';

const dirent = (name: string, dir: boolean) => ({ name, isDirectory: () => dir }) as fs.Dirent;

describe('portable swap', () => {
  const temps: string[] = [];
  const tempDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-swap-'));
    temps.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('works inside the install folder, so every move stays on one volume', () => {
    const paths = swapPaths('C:\\Apps\\Vapourkit');
    for (const value of Object.values(paths)) expect(value.startsWith('C:\\Apps\\Vapourkit')).toBe(true);
    expect(paths.staging.startsWith(paths.workDir)).toBe(true);
  });

  it('finds the app at the archive root or in its only folder, and nowhere else', () => {
    const staging = 'C:\\x\\staging';
    expect(stagedRoot(staging, 'Vapourkit.exe', f => f === `${staging}\\Vapourkit.exe`, () => [])).toBe(staging);
    expect(stagedRoot(staging, 'Vapourkit.exe', f => f === `${staging}\\Vapourkit-2.2.0\\Vapourkit.exe`, () => [dirent('Vapourkit-2.2.0', true)]))
      .toBe(`${staging}\\Vapourkit-2.2.0`);
    expect(stagedRoot(staging, 'Vapourkit.exe', () => false, () => [dirent('a', true), dirent('b', true)])).toBeNull();
    expect(stagedRoot(staging, 'Vapourkit.exe', () => false, () => [dirent('readme.txt', false)])).toBeNull();
  });

  it('passes the script everything it needs, the PID it waits for included', () => {
    const paths = swapPaths('C:\\Apps\\Vapourkit');
    const args = swapScriptArgs(paths, { stagedRoot: paths.staging, exe: 'Vapourkit.exe', waitPid: 4242 });
    expect(args).toEqual(expect.arrayContaining(['-File', paths.script, '-WaitPid', '4242', '-Exe', 'Vapourkit.exe', '-StagedRoot', paths.staging]));
    // Every parameter the script declares as mandatory is given.
    for (const name of ['InstallDir', 'WorkDir', 'StagedRoot', 'Exe']) {
      expect(SWAP_SCRIPT).toContain(`[string]$${name}`);
      expect(args).toContain(`-${name}`);
    }
  });

  it('never moves data or its own folder', () => {
    expect(SWAP_SCRIPT).toMatch(/\$keep = @\('data', \(Split-Path -Leaf \$WorkDir\)\)/);
    expect(SWAP_DIR_NAME.startsWith('.')).toBe(true);
  });

  it('reads a finished result once, and not while a swap is pending', () => {
    const dir = tempDir();
    const paths = { ...swapPaths(dir), pending: path.join(dir, 'pending.json'), result: path.join(dir, 'result.json') };
    fs.writeFileSync(paths.result, '\uFEFF{"outcome":"rolled-back","detail":"it closed","version":"2.2.0"}');
    fs.writeFileSync(paths.pending, '{"version":"2.2.0","from":"2.1.0"}');
    expect(takeSwapResult(paths)).toBeNull();
    expect(pendingSwapFor(paths, '2.2.0')).toEqual({ version: '2.2.0', from: '2.1.0' });
    expect(pendingSwapFor(paths, '2.1.0')).toBeNull();
    fs.rmSync(paths.pending);
    expect(takeSwapResult(paths)).toEqual({ outcome: 'rolled-back', detail: 'it closed', version: '2.2.0' });
    expect(takeSwapResult(paths)).toBeNull();
  });

  // The rollback drill: the real script, against a fake install whose
  // "executable" is a batch file that either confirms like the app does or
  // does not.
  describe.runIf(HOST === 'win32')('drill (Windows)', () => {
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    const launcher = (marker: string, confirm: boolean) => [
      '@echo off',
      `echo started> "%~dp0${marker}"`,
      confirm ? `echo ok> "%~dp0${SWAP_DIR_NAME}\\confirmed"` : 'exit /b 3',
    ].join('\r\n');

    function setUp(newConfirms: boolean) {
      const installDir = tempDir();
      write(path.join(installDir, 'app.cmd'), launcher('old-started', true));
      write(path.join(installDir, 'resources', 'version.txt'), 'old');
      write(path.join(installDir, 'data', 'models', 'model.onnx'), 'keep me');
      const paths = swapPaths(installDir);
      write(path.join(paths.staging, 'app.cmd'), launcher('new-started', newConfirms));
      write(path.join(paths.staging, 'resources', 'version.txt'), 'new');
      write(path.join(paths.staging, 'resources', 'added.txt'), 'new file');
      write(paths.script, SWAP_SCRIPT);
      write(paths.pending, JSON.stringify({ version: '9.9.9', from: '1.0.0' }));
      return paths;
    }

    const run = (paths: ReturnType<typeof swapPaths>) => spawnSync('powershell.exe', swapScriptArgs(paths, {
      stagedRoot: paths.staging, exe: 'app.cmd', waitPid: 0, confirmSeconds: 20,
    }), { encoding: 'utf8', timeout: 120_000 });

    const waitFor = async (file: string) => {
      for (let i = 0; i < 40 && !fs.existsSync(file); i++) await new Promise(r => setTimeout(r, 250));
      return fs.existsSync(file);
    };

    it('swaps in the new version and cleans up once it confirms', async () => {
      const paths = setUp(true);
      const result = run(paths);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const dir = paths.installDir;
      expect(fs.readFileSync(path.join(dir, 'resources', 'version.txt'), 'utf8')).toBe('new');
      expect(fs.existsSync(path.join(dir, 'resources', 'added.txt'))).toBe(true);
      expect(fs.readFileSync(path.join(dir, 'data', 'models', 'model.onnx'), 'utf8')).toBe('keep me');
      expect(fs.existsSync(path.join(paths.workDir, 'backup'))).toBe(false);
      expect(fs.existsSync(paths.staging)).toBe(false);
      expect(takeSwapResult(paths)?.outcome).toBe('updated');
    }, 150_000);

    it('puts the old version back and starts it when the new one does not confirm', async () => {
      const paths = setUp(false);
      const result = run(paths);
      expect(result.status, result.stdout + result.stderr).toBe(2);
      const dir = paths.installDir;
      expect(fs.readFileSync(path.join(dir, 'resources', 'version.txt'), 'utf8')).toBe('old');
      expect(fs.existsSync(path.join(dir, 'resources', 'added.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(dir, 'data', 'models', 'model.onnx'), 'utf8')).toBe('keep me');
      expect(await waitFor(path.join(dir, 'old-started'))).toBe(true);
      const outcome = takeSwapResult(paths);
      expect(outcome?.outcome).toBe('rolled-back');
      expect(outcome?.detail).toMatch(/closed \(exit code 3\)/);
      expect(outcome?.version).toBe('9.9.9');
    }, 150_000);
  });
});
