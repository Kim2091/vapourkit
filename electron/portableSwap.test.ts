import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { HOST } from './platform/host';
import {
  APP_ENTRIES,
  SWAP_DIR_NAME,
  SWAP_SCRIPT,
  pendingSwapFor,
  planSwap,
  readInstalledList,
  writeSwapPlan,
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

  // The RC2 portable 7z's top level, as built.
  const SHIPPED = ['chrome_100_percent.pak', 'chrome_200_percent.pak', 'd3dcompiler_47.dll', 'dxcompiler.dll',
    'electron_wer.dll', 'ffmpeg.dll', 'icudtl.dat', 'LICENSE.electron.txt', 'LICENSES.chromium.html', 'locales',
    'resources', 'resources.pak', 'snapshot_blob.bin', 'v8_context_snapshot.bin', 'Vapourkit.exe',
    'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll'];

  it('knows every entry the portable build ships', () => {
    for (const name of SHIPPED.filter(n => n !== 'Vapourkit.exe')) expect(APP_ENTRIES).toContain(name);
  });

  it('moves out only the app\'s own entries, and leaves the user\'s where they are', () => {
    const install = [...SHIPPED, 'data', SWAP_DIR_NAME, 'models', 'output', 'my video.mkv', 'notes.txt'];
    const plan = planSwap(install, SHIPPED, [], 'Vapourkit.exe');
    expect(plan.moveOut.sort()).toEqual([...SHIPPED].sort());
    expect(plan.keepAside).toEqual([]);
  });

  it('moves out what an older build shipped and the new one does not', () => {
    const install = ['Vapourkit.exe', 'resources', 'libEGL.dll', 'old-only.dll', 'models'];
    const plan = planSwap(install, ['Vapourkit.exe', 'resources'], ['Vapourkit.exe', 'resources', 'old-only.dll'], 'Vapourkit.exe');
    expect(plan.moveOut).toEqual(['Vapourkit.exe', 'resources', 'libEGL.dll', 'old-only.dll']);
    expect(plan.keepAside).toEqual([]);
  });

  it('keeps a user\'s entry that the new build takes the name of, renamed beside it', () => {
    const install = ['Vapourkit.exe', 'resources', 'models', 'README.txt', 'README (before update).txt'];
    const staged = ['Vapourkit.exe', 'resources', 'models', 'readme.TXT'];
    const plan = planSwap(install, staged, [], 'Vapourkit.exe');
    expect(plan.moveOut).toEqual(['Vapourkit.exe', 'resources', 'models', 'README.txt']);
    expect(plan.keepAside).toEqual([
      { name: 'models', as: 'models (before update)' },
      { name: 'README.txt', as: 'README (before update 2).txt' },
    ]);
  });

  it('compares names without case and never plans to move data or its own folder', () => {
    const plan = planSwap(['RESOURCES', 'Data', SWAP_DIR_NAME, 'vapourkit.EXE'], ['resources', 'data', SWAP_DIR_NAME, 'Vapourkit.exe'], [], 'Vapourkit.exe');
    expect(plan.moveOut).toEqual(['RESOURCES', 'vapourkit.EXE']);
    expect(plan.keepAside).toEqual([]);
  });

  it('plans against a real folder and reads back what the last swap installed', () => {
    const installDir = tempDir();
    const paths = swapPaths(installDir);
    // swapPaths joins with Windows separators; on Linux the work folder is its own name.
    const local = { ...paths, workDir: path.join(installDir, SWAP_DIR_NAME), plan: path.join(installDir, SWAP_DIR_NAME, 'plan.json'), installed: path.join(installDir, SWAP_DIR_NAME, 'installed.txt') };
    const staging = path.join(local.workDir, 'staging');
    for (const name of ['locales', 'resources', 'models', 'output']) fs.mkdirSync(path.join(installDir, name), { recursive: true });
    fs.writeFileSync(path.join(installDir, 'Vapourkit.exe'), 'old');
    fs.writeFileSync(path.join(installDir, 'gone.dll'), 'old');
    fs.writeFileSync(path.join(installDir, 'my video.mkv'), 'mine');
    fs.mkdirSync(path.join(installDir, 'data', 'models'), { recursive: true });
    for (const name of ['locales', 'resources']) fs.mkdirSync(path.join(staging, name), { recursive: true });
    fs.writeFileSync(path.join(staging, 'Vapourkit.exe'), 'new');
    fs.writeFileSync(local.installed, '﻿Vapourkit.exe\r\ngone.dll\r\nlocales\r\nresources\r\n');
    expect(readInstalledList(local)).toEqual(['Vapourkit.exe', 'gone.dll', 'locales', 'resources']);
    const plan = writeSwapPlan(local, staging, 'Vapourkit.exe');
    expect([...plan.moveOut].sort()).toEqual(['Vapourkit.exe', 'gone.dll', 'locales', 'resources']);
    expect(JSON.parse(fs.readFileSync(local.plan, 'utf8'))).toEqual(plan);
    fs.rmSync(local.installed);
    expect(readInstalledList(local)).toEqual([]);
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
      // The user's own things beside the exe, one of them named like a file the new build ships.
      write(path.join(installDir, 'models', 'mine.onnx'), 'mine');
      write(path.join(installDir, 'output', 'done.mkv'), 'mine');
      write(path.join(installDir, 'my video.mkv'), 'mine');
      write(path.join(installDir, 'notes.txt'), 'my notes');
      const paths = swapPaths(installDir);
      write(path.join(paths.staging, 'app.cmd'), launcher('new-started', newConfirms));
      write(path.join(paths.staging, 'resources', 'version.txt'), 'new');
      write(path.join(paths.staging, 'resources', 'added.txt'), 'new file');
      write(path.join(paths.staging, 'notes.txt'), 'release notes');
      writeSwapPlan(paths, paths.staging, 'app.cmd');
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
      // The user's things are where they were; the one the new build took the name of sits beside it.
      expect(fs.readFileSync(path.join(dir, 'models', 'mine.onnx'), 'utf8')).toBe('mine');
      expect(fs.readFileSync(path.join(dir, 'output', 'done.mkv'), 'utf8')).toBe('mine');
      expect(fs.readFileSync(path.join(dir, 'my video.mkv'), 'utf8')).toBe('mine');
      expect(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8')).toBe('release notes');
      expect(fs.readFileSync(path.join(dir, 'notes (before update).txt'), 'utf8')).toBe('my notes');
      expect(readInstalledList(paths).sort()).toEqual(['app.cmd', 'notes.txt', 'resources']);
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
      expect(fs.readFileSync(path.join(dir, 'models', 'mine.onnx'), 'utf8')).toBe('mine');
      expect(fs.readFileSync(path.join(dir, 'my video.mkv'), 'utf8')).toBe('mine');
      expect(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8')).toBe('my notes');
      expect(fs.existsSync(path.join(dir, 'notes (before update).txt'))).toBe(false);
      const outcome = takeSwapResult(paths);
      expect(outcome?.outcome).toBe('rolled-back');
      expect(outcome?.detail).toMatch(/closed \(exit code 3\)/);
      expect(outcome?.version).toBe('9.9.9');
    }, 150_000);
  });
});
