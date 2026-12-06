// electron/profileRun.ts
//
// One profile run: vspipe alone over a short stretch of a profile script,
// and the report read from the timing graph it leaves (profileReport.ts).

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import { vspipeProfileArgs, type ProfileWindow } from './ffmpegPipeArgs';
import { createWorkloadSpawnOptions, terminateProcessTree } from './processLifecycle';
import { buildProfileReport, formatProfileReport, type ProfileReport } from './profileReport';
import { profileStages } from './scriptRenderer';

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

export async function runProfile(options: ProfileRunOptions): Promise<{ report: ProfileReport; text: string }> {
  const graphPath = profileGraphPathFor(options.scriptPath);
  try {
    const stages = profileStages(await fs.promises.readFile(options.scriptPath, 'utf8'));
    if (stages.length === 0) throw new Error('The script was not made for a profile run.');

    const stderr = await new Promise<string>((resolve, reject) => {
      const child = spawn(options.vspipePath, vspipeProfileArgs(options.scriptPath, graphPath, options.window), createWorkloadSpawnOptions({
        stdio: ['ignore', 'ignore', 'pipe'] as const,
        env: options.env,
        cwd: options.cwd,
        windowsHide: true,
      }));
      let output = '';
      let pending = '';
      let stopped = false;
      const stop = () => {
        stopped = true;
        terminateProcessTree(child);
      };
      if (options.signal?.aborted) stop();
      options.signal?.addEventListener('abort', stop, { once: true });
      child.stderr?.on('data', (data: Buffer) => {
        const text = data.toString();
        output = (output + text).slice(-MAX_STDERR);
        if (!options.onProgress) return;
        // Progress lines end in a carriage return, not a newline.
        const lines = (pending + text).split(/\r?\n|\r/);
        pending = lines.pop() ?? '';
        for (const line of lines) {
          const frame = /^Frame: (\d+)\/(\d+)/.exec(line);
          if (frame) options.onProgress(Number.parseInt(frame[1], 10), Number.parseInt(frame[2], 10));
        }
      });
      child.on('error', error => {
        options.signal?.removeEventListener('abort', stop);
        reject(error);
      });
      child.on('close', code => {
        options.signal?.removeEventListener('abort', stop);
        if (stopped) reject(new Error('The profile run was stopped.'));
        else if (code !== 0) reject(new Error(`vspipe exited with code ${code}: ${output.trim().split(/\r?\n|\r/).slice(-6).join('\n')}`));
        else resolve(output);
      });
    });

    const dot = await fs.promises.readFile(graphPath, 'utf8');
    const report = buildProfileReport({
      dot,
      stderr,
      stages,
      threads: options.threads ?? os.availableParallelism(),
      gpuUtilisation: options.gpuUtilisation,
      hasConsumer: false,
    });
    return { report, text: formatProfileReport(report) };
  } finally {
    await fs.promises.rm(graphPath, { force: true });
  }
}
