// electron/videoHandlers.ts
//
// The video IPC, registered in three groups: reading sources
// (videoInfoHandlers.ts), processing runs (upscaleHandlers.ts) and previews
// (previewHandlers.ts), over the state they share (videoJobs.ts).

import type { BrowserWindow } from 'electron';
import type { VapourSynthScriptGenerator } from './scriptGenerator';
import type { DependencyManager } from './dependencyManager';
import { createScriptEvaluator, drainingUpscales, infoJob, upscaleJob } from './videoJobs';
import { registerVideoInfoHandlers } from './videoInfoHandlers';
import { registerUpscaleHandlers } from './upscaleHandlers';
import { cancelFrameCountProcesses } from './videoUtils';
import { closePreview, registerPreviewHandlers } from './previewHandlers';

export { isRenderActive } from './videoJobs';

/**
 * Stops every video job and its child processes, including cancelled runs
 * whose ffmpeg is still finishing.
 */
export function cancelAllVideoProcessing(): void {
  upscaleJob.stop({ mode: 'kill', note: 'Processing canceled (app shutdown)' });
  for (const executor of drainingUpscales) executor.kill();
  drainingUpscales.clear();
  infoJob.stop();
  cancelFrameCountProcesses();
  closePreview();
}

/**
 * Registers all video-related IPC handlers
 */
export function registerVideoHandlers(
  mainWindow: BrowserWindow | null,
  scriptGenerator: VapourSynthScriptGenerator,
  dependencyManager: DependencyManager
) {
  const evaluateScript = createScriptEvaluator(mainWindow, dependencyManager);
  registerVideoInfoHandlers(mainWindow);
  registerUpscaleHandlers(mainWindow, scriptGenerator, dependencyManager, evaluateScript);
  registerPreviewHandlers(mainWindow, scriptGenerator, dependencyManager, evaluateScript);
}
