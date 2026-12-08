// electron/profileHandlers.ts
//
// IPC for a profile run: a short stretch of the workflow, from the playhead,
// rendered with stage markers (ScriptConfig.profile) and timed by vspipe,
// with the GPU and the processes watched from outside. The report goes back
// to the renderer and is written as JSON beside the per-run logs.
//
// It shares the processing slot with renders, so a cancel or a new run stops
// it the same way; it does not start while a render runs.

import { app, dialog, type BrowserWindow } from 'electron';
import * as fs from 'fs-extra';
import * as path from 'path';
import { handleContract } from './ipc/handle';
import { sendEvent } from './ipc/send';
import type { ProfileProgress } from './ipc/types';
import { logger } from './logger';
import { configManager } from './configManager';
import type { DependencyManager } from './dependencyManager';
import { ErrorMessageHandler } from './errorMessageHandler';
import { profileEncoderArgs, profileOffset, profileWindow } from './ffmpegPipeArgs';
import { FFmpegManager } from './ffmpegManager';
import { FFmpegSettingsManager } from './ffmpegSettingsManager';
import { gpuDeviceFor } from './gpuSampler';
import { getGpuChoice } from './gpuSelection';
import { addModelCeilings, hasTensorRtModel } from './modelCeiling';
import { HOST } from './platform/host';
import { startProfileMonitor } from './profileMonitor';
import { formatProfileReport, type ProfileReport } from './profileReport';
import { runProfile, type ProfileMonitor } from './profileRun';
import { QueueItemLogger } from './queueItemLogger';
import type { VapourSynthScriptGenerator } from './scriptGenerator';
import { UpscaleExecutor } from './upscaleExecutor';
import { getBundledBasePath, setupVSEnvironment } from './utils';
import { buildScriptConfig, drainingUpscales, infoJob, upscaleJob } from './videoJobs';

/** The jobs in the processing slot that are profile runs, not renders. */
const profileJobs = new WeakSet<object>();

/** The JSON written beside the logs and offered for saving. */
export interface SavedProfile {
  version: 1;
  createdAt: string;
  app: string;
  window: { start: number; end: number };
  requestedFrames: number;
  includeEncoder: boolean;
  report: ProfileReport;
  text: string;
}

export function registerProfileHandlers(
  mainWindow: BrowserWindow | null,
  scriptGenerator: VapourSynthScriptGenerator,
  dependencyManager: DependencyManager,
) {
  handleContract('startProfile', async ([request]) => {
    const running = upscaleJob.current;
    if ((running && !profileJobs.has(running)) || drainingUpscales.size > 0) {
      return { success: false as const, error: 'A render is running. Measure the workflow once it has finished.' };
    }

    const vspipePath = dependencyManager.getVSPipePath();
    const pythonPath = dependencyManager.getPythonExecutablePath();
    const executor = new UpscaleExecutor(vspipePath, pythonPath, mainWindow);
    const videoName = request.videoPath.split(/[\\/]/).pop() || 'unknown';
    const itemLogger = new QueueItemLogger(`profile_${videoName}`);
    await itemLogger.open();
    infoJob.stop();
    const job = upscaleJob.start({ executor, log: itemLogger }, { mode: 'kill', note: 'Processing stopped: a Measure run started' });
    profileJobs.add(job);

    const progress = (update: ProfileProgress) => sendEvent(mainWindow, 'onProfileProgress', update);
    const log = (message: string) => {
      logger.upscale(`[profile] ${message}`);
      itemLogger.write(message);
    };
    let scriptPath: string | null = null;
    // Stopped in finally too: a run that fails before it starts never stops it.
    let monitor: ProfileMonitor | null = null;
    try {
      progress({ phase: 'script', message: 'Writing the measuring script' });
      const { timeline } = request;
      const config = {
        ...buildScriptConfig({
          videoPath: request.videoPath,
          defaultBackend: request.defaultBackend,
          filters: request.filters,
          numStreams: request.numStreams,
          segment: timeline ? undefined : request.segment,
          timeline,
        }),
        profile: true,
      };
      scriptPath = await scriptGenerator.generateScript(config);
      log(`Measure of ${request.videoPath}: ${request.frames} frames from frame ${request.playhead}${request.includeEncoder ? ', through the encoder' : ''}`);
      log('=== VapourSynth Script Content ===');
      log(await fs.readFile(scriptPath, 'utf-8'));
      log('=== End Script Content ===');

      progress({ phase: 'script', message: 'Evaluating the script' });
      const outputInfo = await executor.getOutputInfo(scriptPath);
      if (executor.isStopped) return { success: false as const, error: 'Canceled' };
      if (outputInfo.error) {
        return { success: false as const, error: ErrorMessageHandler.formatUserErrorMessage('VapourSynth Error', ErrorMessageHandler.extractErrorMessage(outputInfo.error)) };
      }

      const where = profileOffset({
        playhead: request.playhead,
        sourceFrames: request.sourceFrames,
        segment: request.segment,
        timelineFrames: timeline ? timeline.items.reduce((sum, item) => sum + item.length, 0) : undefined,
      });
      const window = profileWindow({ ...where, length: request.frames, outputFrames: outputInfo.frames });
      log(`Window: output frames ${window.start} to ${window.end} of ${outputInfo.frames}`);

      let encoder: { ffmpegPath: string; args: string[] } | undefined;
      if (request.includeEncoder) {
        const ffmpegPath = FFmpegManager.getFFmpegPath();
        if (!ffmpegPath || !(await FFmpegManager.isInstalled())) return { success: false as const, error: FFmpegManager.getMissingMessage() };
        const ffmpegConfig = await FFmpegSettingsManager.loadFFmpegConfig(configManager);
        encoder = { ffmpegPath, args: profileEncoderArgs(outputInfo, ffmpegConfig.videoArgs ?? []) };
        log(`FFmpeg command: ${ffmpegPath} ${encoder.args.join(' ')}`);
      }

      const env = setupVSEnvironment(pythonPath);
      const helper = path.join(getBundledBasePath(), 'include', 'vk_profile.py');
      monitor = await startProfileMonitor({
        gpuDevice: gpuDeviceFor(getGpuChoice()),
        ...(HOST === 'win32' ? { python: { executable: pythonPath, script: helper, env } } : {}),
      });
      progress({ phase: 'run', message: 'Starting', done: 0, total: window.end - window.start + 1 });
      const { report } = await runProfile({
        vspipePath,
        scriptPath,
        window,
        env,
        cwd: path.dirname(vspipePath),
        encoder,
        monitor,
        signal: executor.stopSignal,
        onProgress: (done, total) => progress({ phase: 'run', message: `Frame ${done} of ${total}`, done, total }),
      });

      if (request.modelCeiling && hasTensorRtModel(report) && !executor.isStopped) {
        progress({ phase: 'model', message: 'Timing the model on its own' });
        await addModelCeilings(report, { python: pythonPath, script: helper, env, signal: executor.stopSignal });
      }
      if (executor.isStopped) return { success: false as const, error: 'Canceled' };

      const text = formatProfileReport(report);
      log(text);
      const saved: SavedProfile = {
        version: 1,
        createdAt: new Date().toISOString(),
        app: app.getVersion(),
        window,
        requestedFrames: request.frames,
        includeEncoder: request.includeEncoder,
        report,
        text,
      };
      const savedTo = itemLogger.getLogPath().replace(/\.log$/, '.profile.json');
      let written: string | null = savedTo;
      await fs.writeFile(savedTo, JSON.stringify(saved, null, 1), 'utf-8').catch(error => {
        written = null;
        logger.warn(`Could not write the profile report: ${error}`);
      });
      return { success: true as const, report, text, savedTo: written };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (executor.isStopped) {
        log(`Measure stopped: ${message}`);
        return { success: false as const, error: 'Canceled' };
      }
      itemLogger.error(`Measure failed: ${message}`);
      logger.error(`Measure failed: ${message}`);
      return { success: false as const, error: message };
    } finally {
      monitor?.abandon();
      if (scriptPath) await scriptGenerator.cleanupScript(scriptPath).catch(error => logger.warn('Script cleanup deferred:', error));
      upscaleJob.release(job);
      itemLogger.close();
    }
  });

  handleContract('cancelProfile', async () => {
    const running = upscaleJob.current;
    if (running && profileJobs.has(running)) upscaleJob.stop({ mode: 'kill', note: 'Measure stopped by the user' });
    return { success: true };
  });

  handleContract('saveProfileReport', async ([json]) => {
    try {
      JSON.parse(json);
    } catch {
      return { success: false, error: 'Not a Measure report.' };
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const options = {
      title: 'Save Measure report',
      defaultPath: path.join(app.getPath('documents'), `vapourkit-measure-${stamp}.json`),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    };
    const result = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return { success: false, cancelled: true };
    try {
      await fs.writeFile(result.filePath, json, 'utf-8');
      return { success: true, path: result.filePath };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
