// electron/profileRun.ts
//
// One profile run: vspipe over a short stretch of a profile script, either
// alone (frames to nowhere) or into the user's encoder through the Matroska
// pipe as a render does, and the report read from the timing graph it leaves
// (profileReport.ts). A monitor (profileMonitor.ts) watches the GPU and the
// processes meanwhile.

import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import { vspipeProfileArgs, type ProfileWindow } from './ffmpegPipeArgs';
import { MatroskaPipe } from './matroskaPipe';
import { createWorkloadSpawnOptions, terminateProcessTree } from './processLifecycle';
import { buildProfileReport, formatProfileReport, type ProfileMeasurements, type ProfileReport } from './profileReport';
import { profileStages } from './scriptRenderer';

/** When the run's parts happened, in Date.now() milliseconds. */
export interface ProfileRunTimes {
  startedAt: number;
  /** The first `Frame:` line from vspipe, or null when there was none. */
  firstFrameAt: number | null;
  /** vspipe's last line, or its exit. */
  endedAt: number;
}

/** Watches a run from outside: told when the processes start, the first frame arrives and the run ends. */
export interface ProfileMonitor {
  started(pids: { vspipe?: number; ffmpeg?: number }): void;
  firstFrame(): void;
  /** vspipe's final line: the processes are still there to be read. */
  lastFrame(): void;
  finish(times: ProfileRunTimes): Promise<ProfileMeasurements> | ProfileMeasurements;
  /** Stops it without a result; the run failed or was stopped. */
  abandon(): void;
}

export interface ProfileRunOptions {
  vspipePath: string;
  /** A script rendered with ScriptConfig.profile. */
  scriptPath: string;
  window: ProfileWindow;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** VapourSynth's thread count; the machine's when not given, which is VapourSynth's own default. */
  threads?: number;
  /** Steady-state GPU utilisation in percent, when the caller measured it. */
  gpuUtilisation?: number | null;
  /** Runs the frames through ffmpeg with these arguments (profileEncoderArgs) instead of to nowhere. */
  encoder?: { ffmpegPath: string; args: string[] };
  monitor?: ProfileMonitor;
  /** Frames done of the window's total. */
  onProgress?: (done: number, total: number) => void;
  /** Stops the run. A stopped run has no report: vspipe writes timings only when it finishes. */
  signal?: AbortSignal;
}

const MAX_STDERR = 256 * 1024;

/** Where a script's timing graph is written; removed again when the run ends. */
export function profileGraphPathFor(scriptPath: string): string {
  return scriptPath + '.profile.dot';
}

const lastLines = (text: string, count = 6) => text.trim().split(/\r?\n|\r/).filter(Boolean).slice(-count).join('\n');

export async function runProfile(options: ProfileRunOptions): Promise<{ report: ProfileReport; text: string }> {
  const graphPath = profileGraphPathFor(options.scriptPath);
  const monitor = options.monitor;
  // Abandoned unless the run finishes: also when it fails before vspipe starts.
  let monitored = !!monitor;
  try {
    const stages = profileStages(await fs.promises.readFile(options.scriptPath, 'utf8'));
    if (stages.length === 0) throw new Error('The script was not made for a profile run.');

    const times: ProfileRunTimes = { startedAt: Date.now(), firstFrameAt: null, endedAt: 0 };
    const stderr = await new Promise<string>((resolve, reject) => {
      const encoder = options.encoder;
      const vspipe = spawn(options.vspipePath, vspipeProfileArgs(options.scriptPath, graphPath, options.window, !!encoder), createWorkloadSpawnOptions({
        stdio: ['ignore', encoder ? 'pipe' : 'ignore', 'pipe'] as const,
        env: options.env,
        cwd: options.cwd,
        windowsHide: true,
      }));
      let ffmpeg: ChildProcess | null = null;
      let ffmpegOutput = '';
      if (encoder) {
        try {
          ffmpeg = spawn(encoder.ffmpegPath, encoder.args, createWorkloadSpawnOptions({ stdio: ['pipe', 'ignore', 'pipe'] as const, windowsHide: true }));
        } catch (error) {
          terminateProcessTree(vspipe);
          reject(error);
          return;
        }
        // Errors on the pipe follow from one of the processes ending, which is reported on its own.
        ffmpeg.stdin?.on('error', () => {});
        vspipe.stdout?.on('error', () => {});
        const matroska = new MatroskaPipe();
        matroska.on('error', () => {
          vspipe.stdout?.unpipe();
          vspipe.stdout?.resume();
          ffmpeg?.stdin?.end();
        });
        vspipe.stdout?.pipe(matroska).pipe(ffmpeg.stdin!);
        ffmpeg.stderr?.on('data', (data: Buffer) => { ffmpegOutput = (ffmpegOutput + data.toString()).slice(-MAX_STDERR); });
      }
      times.startedAt = Date.now();
      monitor?.started({ vspipe: vspipe.pid, ffmpeg: ffmpeg?.pid });

      let output = '';
      let pending = '';
      let stopped = false;
      let settled = false;
      let open = encoder ? 2 : 1;
      let vspipeCode: number | null = null;
      let ffmpegCode: number | null = null;
      let firstFailure: 'vspipe' | 'ffmpeg' | undefined;
      const children = [vspipe, ...(ffmpeg ? [ffmpeg] : [])];
      const stop = () => {
        stopped = true;
        for (const child of children) terminateProcessTree(child);
      };
      const settle = (error?: unknown) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener('abort', stop);
        if (error) {
          for (const child of children) if (child.exitCode === null && child.signalCode === null) terminateProcessTree(child);
          reject(error);
        } else resolve(output);
      };
      if (options.signal?.aborted) stop();
      options.signal?.addEventListener('abort', stop, { once: true });

      vspipe.stderr?.on('data', (data: Buffer) => {
        const text = data.toString();
        output = (output + text).slice(-MAX_STDERR);
        // Progress lines end in a carriage return, not a newline.
        const lines = (pending + text).split(/\r?\n|\r/);
        pending = lines.pop() ?? '';
        for (const line of lines) {
          const frame = /^Frame: (\d+)\/(\d+)/.exec(line);
          if (frame) {
            if (times.firstFrameAt === null && Number.parseInt(frame[1], 10) > 0) {
              times.firstFrameAt = Date.now();
              monitor?.firstFrame();
            }
            options.onProgress?.(Number.parseInt(frame[1], 10), Number.parseInt(frame[2], 10));
          } else if (/^Output \d+ /.test(line)) {
            times.endedAt = Date.now();
            monitor?.lastFrame();
          }
        }
      });
      const closed = () => {
        if (--open > 0) return;
        if (!times.endedAt) times.endedAt = Date.now();
        const vspipeError = new Error(`vspipe exited with code ${vspipeCode}: ${lastLines(output)}`);
        const ffmpegError = new Error(`ffmpeg exited with code ${ffmpegCode}: ${lastLines(ffmpegOutput)}`);
        // The process that failed first is the cause; the other one stopped because of it.
        if (stopped) settle(new Error('The profile run was stopped.'));
        else if (firstFailure === 'ffmpeg') settle(ffmpegError);
        else if (vspipeCode !== 0) settle(vspipeError);
        else if (ffmpeg && ffmpegCode !== 0) settle(ffmpegError);
        else settle();
      };
      vspipe.on('error', error => settle(error));
      vspipe.on('close', code => {
        vspipeCode = code;
        if (code !== 0) firstFailure ??= 'vspipe';
        // vspipe failing leaves ffmpeg waiting for frames that will not come.
        if (code !== 0) ffmpeg?.stdin?.end();
        closed();
      });
      ffmpeg?.on('error', error => settle(error));
      ffmpeg?.on('close', code => {
        ffmpegCode = code;
        if (code !== 0) firstFailure ??= 'ffmpeg';
        // Nothing reads vspipe's output now. Whatever is left of it is drained,
        // or its stream never ends and its close never comes.
        vspipe.stdout?.unpipe();
        vspipe.stdout?.resume();
        // ffmpeg failing leaves vspipe blocked on a pipe no one reads.
        if (code !== 0 && vspipe.exitCode === null) terminateProcessTree(vspipe);
        closed();
      });
    });

    const measurements = monitor ? await monitor.finish(times) : undefined;
    monitored = false;
    const dot = await fs.promises.readFile(graphPath, 'utf8');
    const report = buildProfileReport({
      dot,
      stderr,
      stages,
      threads: options.threads ?? os.availableParallelism(),
      gpuUtilisation: options.gpuUtilisation,
      hasConsumer: !!options.encoder,
      measurements,
    });
    return { report, text: formatProfileReport(report) };
  } finally {
    if (monitored) monitor?.abandon();
    await fs.promises.rm(graphPath, { force: true });
  }
}
