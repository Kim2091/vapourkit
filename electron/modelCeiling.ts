// electron/modelCeiling.ts
//
// How fast a TensorRT model runs on its own, for the profile report. vstrt
// uploads, runs and downloads inside one frame callback, so the run cannot
// separate inference from copies. include/vk_profile.py trt runs the same
// engine at the stage's resolution with the same number of streams, on
// device buffers only (execute_async_v3, timed with CUDA events and the
// wall clock), after the run has freed the GPU. TensorRT only.

import { spawn } from 'child_process';
import * as fs from 'fs';
import { createWorkloadSpawnOptions, terminateProcessTree } from './processLifecycle';
import type { InferenceCeiling, ProfileReport } from './profileReport';

/** The helper's one line of output, as a ceiling; an error line, or nothing usable, as an error. */
export function parseCeiling(stdout: string, streams: number): InferenceCeiling {
  const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
  try {
    const parsed = JSON.parse(line) as { fps?: unknown; msPerInference?: unknown; streams?: unknown; error?: unknown };
    if (typeof parsed.error === 'string') return { fps: 0, msPerInference: 0, streams, error: parsed.error };
    if (typeof parsed.fps === 'number' && typeof parsed.msPerInference === 'number') {
      return { fps: parsed.fps, msPerInference: parsed.msPerInference, streams: typeof parsed.streams === 'number' ? parsed.streams : streams };
    }
  } catch {
    // Falls through.
  }
  return { fps: 0, msPerInference: 0, streams, error: 'the measurement printed no result' };
}

export interface CeilingOptions {
  python: string;
  /** include/vk_profile.py */
  script: string;
  env?: NodeJS.ProcessEnv;
  /** How long to keep the engine busy, in seconds. */
  seconds?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function measure(engine: string, width: number, height: number, streams: number, options: CeilingOptions): Promise<InferenceCeiling> {
  return new Promise(resolve => {
    const child = spawn(options.python, ['-I', options.script, 'trt', engine, String(width), String(height), String(streams), String(options.seconds ?? 1)],
      createWorkloadSpawnOptions({ env: options.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] as const }));
    let stdout = '';
    let stderr = '';
    const stop = () => terminateProcessTree(child);
    const timer = setTimeout(stop, options.timeoutMs ?? 120_000);
    options.signal?.addEventListener('abort', stop, { once: true });
    child.stdout?.on('data', data => { stdout += data.toString(); });
    child.stderr?.on('data', data => { stderr = (stderr + data.toString()).slice(-4000); });
    const done = (result: InferenceCeiling) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', stop);
      resolve(result);
    };
    child.on('error', error => done({ fps: 0, msPerInference: 0, streams, error: error.message }));
    child.on('close', () => {
      const result = parseCeiling(stdout, streams);
      if (result.error === 'the measurement printed no result' && stderr.trim()) result.error = stderr.trim().split(/\r?\n/).pop()!;
      done(options.signal?.aborted ? { fps: 0, msPerInference: 0, streams, error: 'stopped' } : result);
    });
  });
}

/** Measures each TensorRT model stage of the report and puts the result on it. Returns how many were measured. */
export async function addModelCeilings(report: ProfileReport, options: CeilingOptions): Promise<number> {
  let measured = 0;
  for (const stage of report.stages) {
    const engine = stage.engine;
    if (!engine || options.signal?.aborted) continue;
    stage.ceiling = fs.existsSync(engine.path)
      ? await measure(engine.path, engine.width, engine.height, engine.streams, options)
      : { fps: 0, msPerInference: 0, streams: engine.streams, error: 'the engine file is not there' };
    measured++;
  }
  return measured;
}

/** Whether the report has a stage addModelCeilings can measure. */
export function hasTensorRtModel(report: ProfileReport): boolean {
  return report.stages.some(stage => stage.engine !== undefined);
}
