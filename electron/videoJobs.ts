// electron/videoJobs.ts
//
// What the video handlers share: the processing run and the validation
// evaluation slots, how a script is evaluated, and how a request becomes a
// generator config.

import { sendEvent } from './ipc/send';
import { BrowserWindow } from 'electron';
import * as path from 'path';
import { configManager } from './configManager';
import { type ScriptConfig } from './scriptGenerator';
import { resolveBackendId } from './providers/registry';
import { UpscaleExecutor } from './upscaleExecutor';
import { VapourSynthInfoExtractor, type OutputInfo } from './vapourSynthInfoExtractor';
import { JobSlot } from './jobSlot';
import { DependencyManager } from './dependencyManager';
import { QueueItemLogger } from './queueItemLogger';
import type { TimelinePlan } from './timelinePlan';

/** A processing run: its executor and its per-item log. */
interface UpscaleJob {
  executor: UpscaleExecutor;
  log: QueueItemLogger;
}

/** How an upscale is stopped, and the line its item log gets. */
interface UpscaleStop {
  mode: 'cancel' | 'kill';
  note: string;
}

/**
 * Runs that were cancelled and are letting ffmpeg finish what it has. Quitting
 * kills them; each leaves the set when its run settles.
 */
export const drainingUpscales = new Set<UpscaleExecutor>();

export const upscaleJob = new JobSlot<UpscaleJob, UpscaleStop>((job, { mode, note }) => {
  job.log.write(note);
  job.log.close();
  if (mode === 'cancel') {
    drainingUpscales.add(job.executor);
    job.executor.cancel();
  } else {
    job.executor.kill();
  }
});

/** A `vspipe -i` evaluation run for validation or as a preflight. */
export const infoJob = new JobSlot<VapourSynthInfoExtractor>(extractor => extractor.cancelAll());

/** Whether a render is running or a cancelled one's FFmpeg is still finishing. */
export function isRenderActive(): boolean {
  return upscaleJob.current !== null || drainingUpscales.size > 0;
}

export type ScriptEvaluator = (scriptPath: string) => Promise<OutputInfo>;

/**
 * Evaluates a script once with `vspipe -i` in the info slot, replacing any
 * evaluation already running there. Engine builds it triggers show in the
 * app's build banner. A cancel, or a newer evaluation, kills it, and the
 * result then carries the error that left.
 */
export function createScriptEvaluator(
  mainWindow: BrowserWindow | null,
  dependencyManager: DependencyManager,
): ScriptEvaluator {
  return async (scriptPath: string): Promise<OutputInfo> => {
    const vspipePath = dependencyManager.getVSPipePath();
    const extractor = new VapourSynthInfoExtractor(
      vspipePath,
      dependencyManager.getPythonExecutablePath(),
      path.dirname(vspipePath),
    );
    extractor.onBuildStatus = status => sendEvent(mainWindow, 'onEngineBuildProgress', status);
    infoJob.start(extractor);
    const info = await extractor.getOutputInfo(scriptPath);
    infoJob.release(extractor);
    return info;
  };
}

/** The workflow parts of a script request, as the IPC handlers receive them. */
export interface ScriptRequest {
  videoPath: string;
  defaultBackend?: string;
  filters?: any[];
  numStreams?: number;
  segment?: { enabled: boolean; startFrame: number; endFrame: number };
  /** An edited timeline to render in place of the one video. */
  timeline?: TimelinePlan;
}

/**
 * Builds the generator config for a run, a validation or a preview from the
 * workflow and the app's colorimetry and processing-format settings.
 */
export function buildScriptConfig(
  request: ScriptRequest,
  options: Pick<ScriptConfig, 'validationMode' | 'sourceFps' | 'generatePreviewOutputs'> = {},
): ScriptConfig {
  return {
    inputVideo: request.videoPath,
    defaultBackend: resolveBackendId(request.defaultBackend),
    colorimetry: configManager.getColorimetrySettings(),
    filters: request.filters ?? [],
    numStreams: request.numStreams || 2,
    outputFormat: configManager.getProcessingFormat(),
    segment: request.segment?.enabled ? request.segment : undefined,
    ...(request.timeline ? { timeline: request.timeline } : {}),
    ...options,
  };
}

