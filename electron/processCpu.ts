// electron/processCpu.ts
//
// How much CPU vspipe and ffmpeg used over a profile run, as the average
// number of threads each kept busy.
//
// Linux reads /proc/<pid>/stat (user and system time in clock ticks). Windows
// has no such file; a small helper in the bundled Python
// (include/vk_profile.py cpu) calls GetProcessTimes through ctypes on the
// PIDs every 500 ms and prints a line each time, so no wmic or PowerShell is
// spawned per sample. The Windows path has not been run on Windows.

import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import { HOST } from './platform/host';
import type { Platform } from './platform/types';

/**
 * Linux reports /proc times in USER_HZ, which the kernel fixes at 100 for
 * userspace on every architecture it supports.
 */
const USER_HZ = 100;

/** The parent and the user plus system seconds of a /proc/<pid>/stat line, or null when it does not read as one. */
export function parseProcStatLine(text: string): { ppid: number; seconds: number } | null {
  // The command name is in parentheses and may hold spaces or parentheses itself.
  const end = text.lastIndexOf(')');
  if (end < 0) return null;
  const fields = text.slice(end + 2).trim().split(/\s+/);
  // After the name: state is field 3 of the file, ppid 4, utime 14 and stime 15.
  const ppid = Number.parseInt(fields[1], 10);
  const utime = Number.parseInt(fields[11], 10);
  const stime = Number.parseInt(fields[12], 10);
  if (!Number.isFinite(ppid) || !Number.isFinite(utime) || !Number.isFinite(stime)) return null;
  return { ppid, seconds: (utime + stime) / USER_HZ };
}

/** User plus system seconds from a /proc/<pid>/stat line, or null when it does not read as one. */
export function parseProcStat(text: string): number | null {
  return parseProcStatLine(text)?.seconds ?? null;
}

/**
 * The CPU seconds of a process and everything under it. On Linux the app's
 * vspipe is the venv's Python launcher, which runs the real vspipe as its
 * child, so the process alone would read as idle.
 */
export function treeSeconds(root: number, stats: Map<number, string>): number | null {
  const parsed = new Map<number, { ppid: number; seconds: number }>();
  for (const [pid, text] of stats) {
    const line = parseProcStatLine(text);
    if (line) parsed.set(pid, line);
  }
  if (!parsed.has(root)) return null;
  const children = new Map<number, number[]>();
  for (const [pid, { ppid }] of parsed) (children.get(ppid) ?? children.set(ppid, []).get(ppid)!).push(pid);
  let total = 0;
  const stack = [root];
  const seen = new Set<number>();
  while (stack.length > 0) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    total += parsed.get(pid)!.seconds;
    stack.push(...(children.get(pid) ?? []));
  }
  return total;
}

/** Every process's stat line, from /proc. */
function readAllStats(): Map<number, string> {
  const stats = new Map<number, string>();
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      stats.set(Number(entry), fs.readFileSync(`/proc/${entry}/stat`, 'utf8'));
    } catch {
      // Gone between the listing and the read.
    }
  }
  return stats;
}

/** One line of the Windows helper: `{"pid": seconds, ...}`, seconds of CPU so far. */
export function parseHelperLine(line: string): Map<number, number> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const times = new Map<number, number>();
    for (const [pid, seconds] of Object.entries(parsed as Record<string, unknown>)) {
      if (/^\d+$/.test(pid) && typeof seconds === 'number' && Number.isFinite(seconds)) times.set(Number(pid), seconds);
    }
    return times;
  } catch {
    return null;
  }
}

export interface CpuReading {
  at: number;
  seconds: number;
}

/**
 * Average busy threads between the first reading at or after `from` and the
 * last at or before `to`. Null with fewer than two readings, or when they are
 * too close together to mean anything.
 */
export function busyThreads(readings: CpuReading[], from: number, to: number, minimumMs = 200): number | null {
  const inside = readings.filter(reading => reading.at >= from && reading.at <= to);
  if (inside.length < 2) return null;
  const first = inside[0];
  const last = inside[inside.length - 1];
  const wall = (last.at - first.at) / 1000;
  if (wall * 1000 < minimumMs) return null;
  return Math.max(0, (last.seconds - first.seconds) / wall);
}

export interface ProcessCpu {
  name: string;
  /** Average threads the process kept busy from the first frame to the end of the run; null when too short to tell. */
  threads: number | null;
}

/** Samples the CPU time of named processes over a run. */
export class ProcessCpuSampler {
  private readonly readings = new Map<string, CpuReading[]>();
  private readonly pids = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private helper: ChildProcess | null = null;

  constructor(private readonly options: {
    platform?: Platform;
    /** The bundled Python and include/vk_profile.py, for Windows. */
    python?: { executable: string; script: string; env?: NodeJS.ProcessEnv };
    intervalMs?: number;
    now?: () => number;
    /** Every process's /proc stat line by PID (tests). */
    readStats?: () => Map<number, string>;
  } = {}) {}

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Starts watching the processes; `pids` maps a name (vspipe, ffmpeg) to its PID. */
  start(pids: Record<string, number | undefined>): void {
    for (const [name, pid] of Object.entries(pids)) {
      if (pid !== undefined) {
        this.pids.set(name, pid);
        this.readings.set(name, []);
      }
    }
    const interval = this.options.intervalMs ?? 500;
    if ((this.options.platform ?? HOST) === 'win32') {
      if (!this.options.python) return;
      const names = new Map([...this.pids].map(([name, pid]) => [pid, name]));
      const helper = spawn(this.options.python.executable, ['-I', this.options.python.script, 'cpu', String(interval), ...names.keys()].map(String), {
        windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: this.options.python.env,
      });
      this.helper = helper;
      helper.on('error', () => { this.helper = null; });
      let pending = '';
      helper.stdout?.on('data', (data: Buffer) => {
        const lines = (pending + data.toString()).split(/\r?\n/);
        pending = lines.pop() ?? '';
        const at = this.now;
        for (const line of lines) {
          for (const [pid, seconds] of parseHelperLine(line) ?? []) {
            const name = names.get(pid);
            if (name) this.readings.get(name)!.push({ at, seconds });
          }
        }
      });
      return;
    }
    this.read();
    this.timer = setInterval(() => this.read(), interval);
  }

  /** Takes a reading now (Linux): at the first frame and at the run's last line, while the processes are still there. */
  read(): void {
    if ((this.options.platform ?? HOST) === 'win32') return;
    if (this.pids.size === 0) return;
    const at = this.now;
    let stats: Map<number, string>;
    try {
      stats = (this.options.readStats ?? readAllStats)();
    } catch {
      return;
    }
    for (const [name, pid] of this.pids) {
      // A process that has gone reads as nothing, not as zero.
      const seconds = treeSeconds(pid, stats);
      if (seconds !== null) this.readings.get(name)!.push({ at, seconds });
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // The helper stops when its input closes.
    this.helper?.stdin?.end();
    const helper = this.helper;
    if (helper) setTimeout(() => { if (helper.exitCode === null) helper.kill(); }, 2000).unref?.();
    this.helper = null;
  }

  summary(from: number, to: number): ProcessCpu[] {
    return [...this.readings].map(([name, readings]) => ({ name, threads: busyThreads(readings, from, to) }));
  }
}
