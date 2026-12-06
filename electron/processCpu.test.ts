// Per-process CPU for a profile run: /proc on Linux, the bundled Python's
// GetProcessTimes helper on Windows (its output format only; the helper
// itself has not run on Windows).

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { busyThreads, parseHelperLine, parseProcStat, ProcessCpuSampler, treeSeconds } from './processCpu';

const STAT = '4242 (vspipe (x) y) S 1 4242 4242 0 -1 4194560 1234 0 0 0 250 50 0 0 20 0 33 0 100 1000 100 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 3 0 0 0 0 0';

describe('parseProcStat', () => {
  it('adds user and system time, past a command name with spaces and parentheses', () => {
    expect(parseProcStat(STAT)).toBe(3);
  });

  it('has nothing for text that is not a stat line', () => {
    expect(parseProcStat('')).toBeNull();
    expect(parseProcStat('1 (x) S')).toBeNull();
  });

  it.skipIf(process.platform !== 'linux')('reads this process', () => {
    expect(parseProcStat(fs.readFileSync('/proc/self/stat', 'utf8'))).toBeGreaterThanOrEqual(0);
  });

  it.skipIf(process.platform !== 'linux')('reads a busy child under a launcher', async () => {
    // The launcher itself sleeps in wait(); all the work is its child's.
    const launcher = spawn('/bin/sh', ['-c', `"${process.execPath}" -e "const end = Date.now() + 3000; while (Date.now() < end) {}"; true`]);
    const sampler = new ProcessCpuSampler({ platform: 'linux', intervalMs: 200 });
    const started = Date.now();
    sampler.start({ vspipe: launcher.pid });
    await new Promise(resolve => setTimeout(resolve, 2000));
    sampler.read();
    sampler.stop();
    launcher.kill();
    const [vspipe] = sampler.summary(started, Date.now());
    // Well above what the launcher alone would show (0.0), even on a loaded machine.
    expect(vspipe.threads).toBeGreaterThan(0.15);
  });
});

describe('treeSeconds', () => {
  const stat = (pid: number, ppid: number, ticks: number) => `${pid} (p ${pid}) S ${ppid} 1 1 0 -1 0 0 0 0 0 ${ticks} 0 0 0 20 0 1 0 1 1 1`;

  it('adds the process and everything under it, as the venv\'s vspipe launcher runs the real one as a child', () => {
    const stats = new Map([[10, stat(10, 1, 5)], [11, stat(11, 10, 300)], [12, stat(12, 11, 50)], [13, stat(13, 1, 900)]]);
    expect(treeSeconds(10, stats)).toBeCloseTo(3.55);
    expect(treeSeconds(13, stats)).toBe(9);
  });

  it('has nothing for a process that has gone', () => {
    expect(treeSeconds(10, new Map([[11, stat(11, 10, 300)]]))).toBeNull();
  });
});

describe('parseHelperLine', () => {
  it('reads the helper\'s seconds per PID', () => {
    expect(parseHelperLine('{"4242": 12.5, "77": 0.25}')).toEqual(new Map([[4242, 12.5], [77, 0.25]]));
  });

  it('skips what is not a line of it', () => {
    expect(parseHelperLine('Traceback (most recent call last):')).toBeNull();
    expect(parseHelperLine('[1, 2]')).toBeNull();
    expect(parseHelperLine('{"x": 1, "5": "a"}')).toEqual(new Map());
  });
});

describe('busyThreads', () => {
  const readings = [{ at: 0, seconds: 1 }, { at: 500, seconds: 3 }, { at: 1000, seconds: 5 }, { at: 1500, seconds: 9 }];

  it('is CPU seconds over wall seconds inside the window', () => {
    expect(busyThreads(readings, 0, 1000)).toBe(4);
    expect(busyThreads(readings, 400, 2000)).toBeCloseTo(6);
  });

  it('has nothing from one reading or readings too close together', () => {
    expect(busyThreads(readings, 1400, 2000)).toBeNull();
    expect(busyThreads([{ at: 0, seconds: 1 }, { at: 100, seconds: 2 }], 0, 100)).toBeNull();
  });
});

describe('ProcessCpuSampler', () => {
  it('reads each named process at start, on request and on its timer', () => {
    let now = 0;
    let ticks = 100;
    const sampler = new ProcessCpuSampler({ platform: 'linux', now: () => now, intervalMs: 1_000_000, readStats: () => new Map([[4242, STAT.replace(' 250 50 ', ` ${ticks} 0 `)]]) });
    sampler.start({ vspipe: 4242, ffmpeg: undefined });
    now = 1000; ticks = 500; sampler.read();
    now = 2000; ticks = 900; sampler.read();
    sampler.stop();
    expect(sampler.summary(0, 2000)).toEqual([{ name: 'vspipe', threads: 4 }]);
  });

  it('skips a process that has gone', () => {
    const sampler = new ProcessCpuSampler({ platform: 'linux', intervalMs: 1_000_000, readStats: () => new Map() });
    sampler.start({ vspipe: 1 });
    sampler.read();
    sampler.stop();
    expect(sampler.summary(0, Date.now())).toEqual([{ name: 'vspipe', threads: null }]);
  });

  const python = path.resolve(__dirname, '..', 'data', 'vapoursynth-portable', 'bin', 'python');
  it.skipIf(process.platform !== 'linux' || !fs.existsSync(python))('runs the helper the Windows path uses, here on /proc', async () => {
    const busy = spawn(process.execPath, ['-e', 'const end = Date.now() + 1500; while (Date.now() < end) {}']);
    const sampler = new ProcessCpuSampler({
      platform: 'win32',
      intervalMs: 200,
      python: { executable: python, script: path.resolve(__dirname, '..', 'include', 'vk_profile.py') },
    });
    const started = Date.now();
    sampler.start({ vspipe: busy.pid });
    await new Promise(resolve => busy.on('close', resolve));
    const ended = Date.now();
    await new Promise(resolve => setTimeout(resolve, 400));
    sampler.stop();
    const [vspipe] = sampler.summary(started, ended);
    expect(vspipe.name).toBe('vspipe');
    // One busy thread, give or take start-up and a loaded machine.
    expect(vspipe.threads).toBeGreaterThan(0.3);
    expect(vspipe.threads).toBeLessThan(1.5);
  });
});
