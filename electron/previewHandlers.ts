// electron/previewHandlers.ts
//
// IPC for previewing: the in-app preview session (opened on a script, frames
// pushed down a MessagePort), vs-view, and single thumbnails and frames.
// The preview state lives here because only these handlers change it.
// Split out of videoHandlers.ts.

import { setPreviewEnabled } from './previewSettings';
import { ipcMain, BrowserWindow, MessageChannelMain, type MessagePortMain } from 'electron';
import * as path from 'path';
import * as fs from 'fs-extra';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { spawn } from 'child_process';
import { logger } from './logger';
import { handleValidated } from './ipcValidation';
import { z } from 'zod';
import { VapourSynthScriptGenerator } from './scriptGenerator';
import { JobSlot } from './jobSlot';
import { DependencyManager } from './dependencyManager';
import { FFmpegManager } from './ffmpegManager';
import { VsViewManager } from './vsViewManager';
import { PreviewSession } from './previewSession';
import { API3_UNSUPPORTED, describeCoreTooNew } from './vapoursynthCore';
import { buildScriptConfig, type ScriptEvaluator } from './videoJobs';

/** A preview session and how to remove the script it was opened on. */
interface PreviewJob {
  session: PreviewSession;
  removeScript: () => Promise<void>;
}

const stopPreviewJob = ({ session, removeScript }: PreviewJob) => {
  session.dispose();
  removeScript().catch(() => {});
};

/** The open session, which requests are served from. */
const previewJob = new JobSlot<PreviewJob>(stopPreviewJob);

/**
 * A session still opening its script. It replaces the open one only once it
 * has opened, so a chain that fails to open leaves the last good preview.
 */
const openingPreviewJob = new JobSlot<PreviewJob>(stopPreviewJob);

function openPreviewSession(): PreviewSession | null {
  return previewJob.current?.session ?? null;
}

/**
 * The renderer end of the playback channel.
 *
 * Frames are pushed down this rather than returned from one `invoke` per
 * frame. A port does not make the pixels cheaper to move — main and renderer
 * are separate processes, and Electron only transfers ports, never buffers —
 * but it removes the per-frame promise, and, because preload hands it to the
 * main world, the one copy that crossing contextBridge would have added.
 */
let previewPort: MessagePortMain | null = null;

/** Names the port for the open that created it, so a stale one is ignored. */
let previewPortToken: string | null = null;

function closePreviewPort(): void {
  previewPort?.close();
  previewPort = null;
  previewPortToken = null;
}

/**
 * Bumped by every open and by every cancel.
 *
 * Opening evaluates the graph, which can sit in an engine build for minutes,
 * and opens the source, which can take seconds, so a cancel usually lands
 * while an open is still in flight. Without this the cancelled open would go on to install
 * its session afterwards, and the user would be left with the thing they just
 * stopped.
 */
let previewOpenToken = 0;

/** Ends the preview: any open in flight, the session, its port and script. */
export function closePreview(): void {
  previewOpenToken++;
  closePreviewPort();
  openingPreviewJob.stop();
  previewJob.stop();
}

/**
 * Cache ceiling for a preview session, in MB.
 *
 * Deliberately not the template's 15000: a preview process can be sitting
 * beside a running queue job, and the decoder's own floor dominates anyway.
 */
const PREVIEW_CACHE_MB = 1000;
export function registerPreviewHandlers(
  mainWindow: BrowserWindow | null,
  scriptGenerator: VapourSynthScriptGenerator,
  dependencyManager: DependencyManager,
  evaluateScript: ScriptEvaluator,
) {
  handleValidated('set-preview-enabled', z.boolean(), async enabled => { setPreviewEnabled(enabled); return { success: true }; });

  ipcMain.handle('launch-vse-previewer', async (
    event,
    videoPath: string,
    modelPath: string | null,
    defaultBackend?: string,
    upscalingEnabled?: boolean,
    filters?: any[],
    numStreams?: number,
    segment?: { enabled: boolean; startFrame: number; endFrame: number }
  ) => {
    logger.info(`Launching vs-view for video: ${videoPath}`);
    try {
      // Generate VapourSynth script with the current workflow, with an output
      // after each step for filter comparison
      const scriptPath = await scriptGenerator.generateScript(buildScriptConfig(
        { videoPath, defaultBackend, filters, numStreams, segment },
        { generatePreviewOutputs: true },
      ));
      logger.info(`Generated preview script: ${scriptPath}`);

      // Evaluate the graph before handing it to vs-view. Any runtime engine
      // build then happens here, under the app's build banner and with the
      // launch spinner still up, instead of freezing vs-view's own window — and
      // script errors surface with our error handling rather than vs-view's.
      const preflight = await evaluateScript(scriptPath);

      if (preflight.error) {
        logger.error('vs-view preflight failed:', preflight.error);
        await scriptGenerator.cleanupScript(scriptPath);
        return { success: false, error: preflight.error };
      }

      // Launch vs-view with the generated script
      const result = await VsViewManager.launch(scriptPath);

      if (result.success) {
        logger.info('vs-view launched successfully');
      } else {
        logger.error(`Failed to launch vs-view: ${result.error}`);
      }

      return result;
    } catch (error) {
      logger.error('Error launching vs-view:', error);
      const errorMsg = error instanceof Error ? error.message : String(error);
      return { success: false, error: errorMsg };
    }
  });

  // ---- In-app chain preview ------------------------------------------------
  //
  // The same generated multi-output script vs-view is handed, executed instead
  // by a warm python session this app talks to directly. One session lives for
  // as long as the preview panel is open; a change to the chain closes it and
  // opens a new one, because the output indices move when filters do.

  ipcMain.handle('preview-open', async (
    event,
    videoPath: string,
    modelPath: string | null,
    defaultBackend?: string,
    upscalingEnabled?: boolean,
    filters?: any[],
    numStreams?: number,
    segment?: { enabled: boolean; startFrame: number; endFrame: number }
  ) => {
    const token = ++previewOpenToken;
    const superseded = () => token !== previewOpenToken;
    let openingJob: PreviewJob | null = null;

    try {
      const scriptPath = await scriptGenerator.generateScript(buildScriptConfig(
        { videoPath, defaultBackend, filters, numStreams, segment },
        { generatePreviewOutputs: true },
      ));
      if (superseded()) {
        await scriptGenerator.cleanupScript(scriptPath).catch(() => {});
        return { success: false, cancelled: true };
      }

      // The session evaluates the graph when it opens the script, which is
      // where a TensorRT step with no cached engine builds it; its stderr
      // feeds the build banner so a minutes-long open explains itself. It
      // waits in its own slot, so a cancel or the app quitting stops it too.
      const session = new PreviewSession();
      session.onBuildStatus = status => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('engine-build-progress', status);
        }
      };
      openingJob = openingPreviewJob.start({
        session,
        removeScript: () => scriptGenerator.cleanupScript(scriptPath),
      });
      await session.start();
      let outputs;
      try {
        outputs = await session.open(scriptPath, PREVIEW_CACHE_MB);
      } catch (error) {
        // A core too new for the installed plugins only says so on stderr;
        // the traceback it leads to names the wrong cause.
        if (!superseded() && API3_UNSUPPORTED.test(session.recentStderr)) {
          const errorMsg = error instanceof Error ? error.message : String(error);
          throw new Error(`${describeCoreTooNew()}\n\n${errorMsg}`);
        }
        throw error;
      }

      // Opening a cold source can take seconds, which is plenty of time for a
      // cancel to arrive. Do not keep a session nobody is waiting for.
      if (superseded() || !openingPreviewJob.holds(openingJob)) {
        if (openingPreviewJob.holds(openingJob)) openingPreviewJob.stop();
        return { success: false, cancelled: true };
      }
      openingPreviewJob.release(openingJob);
      previewJob.start(openingJob);

      // The playback channel. Created here rather than on first play so the
      // renderer has it before the user can press anything, and so its `close`
      // is the signal that the renderer went away — a reload mid-playback
      // would otherwise leave python rendering into a pipe nobody reads.
      closePreviewPort();
      const { port1, port2 } = new MessageChannelMain();
      const portToken = randomUUID();
      previewPort = port1;
      previewPortToken = portToken;

      port1.on('message', messageEvent => {
        const data = messageEvent.data as { type?: string; stream?: number; count?: number };
        if (data?.type === 'credit' && typeof data.stream === 'number') {
          session.credit(data.stream, Number(data.count) || 1);
        }
      });
      port1.on('close', () => {
        if (previewPortToken !== portToken) return;
        previewPort = null;
        previewPortToken = null;
      });
      port1.start();

      session.onStream = streamEvent => {
        if (previewPortToken !== portToken) return;
        previewPort?.postMessage(streamEvent);
      };

      // postMessage rather than an invoke result: the port itself can only
      // travel this way, and preload re-posts it into the main world.
      event.sender.postMessage('preview-port', { token: portToken }, [port2]);

      logger.info(`Preview session open with ${outputs.length} steps`);
      return { success: true, outputs, token: portToken };
    } catch (error) {
      if (openingJob && openingPreviewJob.holds(openingJob)) openingPreviewJob.stop();
      if (superseded()) return { success: false, cancelled: true };
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.error('Error opening preview session:', error);
      return { success: false, error: errorMsg };
    }
  });

  ipcMain.handle('preview-cancel', async () => {
    logger.info('Cancelling the preview session');
    // Invalidates any open still in flight, so it tears itself down instead
    // of installing a session after the user asked to stop.
    closePreview();
    return { success: true, cancelled: true };
  });

  handleValidated(
    'preview-play',
    z.object({
      stream: z.number().int().nonnegative(),
      output: z.number().int().nonnegative(),
      from: z.number().int().nonnegative(),
      width: z.number().int().nonnegative(),
      credits: z.number().int().positive().max(64),
      prefetch: z.number().int().positive().max(16).optional(),
    }),
    async (options) => {
      const previewSession = openPreviewSession();
      if (!previewSession) return { success: false, error: 'No preview session is open' };
      if (!previewPort) return { success: false, error: 'The preview session has no playback channel' };
      try {
        const started = await previewSession.play(options);
        return { success: true, ...started };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  handleValidated(
    'preview-stop',
    z.number().int().nonnegative(),
    async (stream) => {
      const previewSession = openPreviewSession();
      if (!previewSession) return { success: true, n: null };
      try {
        return { success: true, n: await previewSession.stop(stream) };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle('preview-select', async (event, index: number) => {
    const previewSession = openPreviewSession();
    if (!previewSession) return { success: false, error: 'No preview session is open' };
    try {
      await previewSession.select(index);
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Returns pixels through invoke, which copies them. That is affordable for
  // the one frame this handler serves; playback replaces it with a
  // MessageChannel port so frames are transferred rather than cloned.
  ipcMain.handle('preview-frame', async (event, n: number, width: number) => {
    const previewSession = openPreviewSession();
    if (!previewSession) return { success: false, error: 'No preview session is open' };
    try {
      const frame = await previewSession.frame(n, width);
      return {
        success: true,
        n: frame.n,
        width: frame.width,
        height: frame.height,
        output: frame.output,
        data: frame.data,
        levels: frame.levels,
        source: frame.source,
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('preview-close', async () => {
    closePreview();
    return { success: true };
  });

  // Extract embedded thumbnail from video file
  ipcMain.handle('get-video-thumbnail', async (event, videoPath: string): Promise<string | null> => {
    try {
      const ffmpegPath = FFmpegManager.getFFmpegPath();
      if (!ffmpegPath) {
        logger.warn('FFmpeg not available for thumbnail extraction');
        return null;
      }

      // Check if video file exists
      if (!fs.existsSync(videoPath)) {
        logger.warn(`Video file not found for thumbnail: ${videoPath}`);
        return null;
      }

      // Create a hash of the video path for caching
      const crypto = require('crypto');
      const pathHash = crypto.createHash('md5').update(videoPath).digest('hex');
      const thumbnailDir = path.join(os.tmpdir(), 'vapourkit_thumbnails');
      const thumbnailPath = path.join(thumbnailDir, `${pathHash}.jpg`);

      // Check if thumbnail already exists in cache
      if (fs.existsSync(thumbnailPath)) {
        const thumbnailData = await fs.readFile(thumbnailPath);
        return `data:image/jpeg;base64,${thumbnailData.toString('base64')}`;
      }

      // Ensure thumbnail directory exists
      await fs.ensureDir(thumbnailDir);

      // Try to extract embedded thumbnail first (faster, uses existing thumbnail in file)
      const extractEmbedded = (): Promise<boolean> => {
        return new Promise((resolve) => {
          const proc = spawn(ffmpegPath, [
            '-i', videoPath,
            '-map', '0:v:0',      // First video stream (often the thumbnail)
            '-c:v', 'mjpeg',      // Output as JPEG
            '-frames:v', '1',     // Only one frame
            '-an',                // No audio
            '-y',                 // Overwrite
            thumbnailPath
          ], { stdio: ['ignore', 'pipe', 'pipe'] });

          let hasOutput = false;
          
          proc.on('close', async (code) => {
            // Check if file was created and has content
            if (code === 0 && fs.existsSync(thumbnailPath)) {
              const stats = await fs.stat(thumbnailPath);
              hasOutput = stats.size > 0;
            }
            resolve(hasOutput);
          });

          proc.on('error', () => resolve(false));
          
          // Timeout after 3 seconds
          setTimeout(() => {
            proc.kill();
            resolve(false);
          }, 3000);
        });
      };

      // Extract a frame from the video at 1 second mark as fallback
      const extractFrame = (): Promise<boolean> => {
        return new Promise((resolve) => {
          const proc = spawn(ffmpegPath, [
            '-ss', '1',           // Seek to 1 second
            '-i', videoPath,
            '-frames:v', '1',     // Only one frame
            '-vf', 'scale=320:-1', // Scale to 320px width, maintain aspect ratio
            '-q:v', '5',          // Quality (2-31, lower is better)
            '-y',                 // Overwrite
            thumbnailPath
          ], { stdio: ['ignore', 'pipe', 'pipe'] });

          proc.on('close', async (code) => {
            if (code === 0 && fs.existsSync(thumbnailPath)) {
              const stats = await fs.stat(thumbnailPath);
              resolve(stats.size > 0);
            } else {
              resolve(false);
            }
          });

          proc.on('error', () => resolve(false));
          
          // Timeout after 5 seconds
          setTimeout(() => {
            proc.kill();
            resolve(false);
          }, 5000);
        });
      };

      // Try embedded first, then fallback to extracting a frame
      let success = await extractEmbedded();
      if (!success) {
        success = await extractFrame();
      }

      if (success && fs.existsSync(thumbnailPath)) {
        const thumbnailData = await fs.readFile(thumbnailPath);
        return `data:image/jpeg;base64,${thumbnailData.toString('base64')}`;
      }

      return null;
    } catch (error) {
      logger.warn('Error extracting video thumbnail:', error);
      return null;
    }
  });

  // Extract a frame at a specific frame number from video
  ipcMain.handle('get-video-frame-at', async (
    event, 
    videoPath: string, 
    frameNumber: number, 
    fps: number
  ): Promise<string | null> => {
    try {
      const ffmpegPath = FFmpegManager.getFFmpegPath();
      if (!ffmpegPath) {
        logger.warn('FFmpeg not available for frame extraction');
        return null;
      }

      // Check if video file exists
      if (!fs.existsSync(videoPath)) {
        logger.warn(`Video file not found for frame extraction: ${videoPath}`);
        return null;
      }

      // Calculate timestamp from frame number and fps
      const timestamp = frameNumber / (fps || 24);
      
      // Create a unique temp file for this frame
      const crypto = require('crypto');
      const frameHash = crypto.createHash('md5').update(`${videoPath}-${frameNumber}`).digest('hex');
      const frameDir = path.join(os.tmpdir(), 'vapourkit_frames');
      const framePath = path.join(frameDir, `${frameHash}.jpg`);

      // Ensure frame directory exists
      await fs.ensureDir(frameDir);

      // Extract frame using ffmpeg with fast seeking
      return new Promise((resolve) => {
        const proc = spawn(ffmpegPath, [
          '-ss', timestamp.toFixed(3),  // Seek to timestamp (fast seek before input)
          '-i', videoPath,
          '-frames:v', '1',             // Only one frame
          '-vf', 'scale=640:-1',        // Scale to 640px width, maintain aspect ratio
          '-q:v', '3',                  // Quality (2-31, lower is better)
          '-y',                         // Overwrite
          framePath
        ], { stdio: ['ignore', 'pipe', 'pipe'] });

        proc.on('close', async (code) => {
          if (code === 0 && fs.existsSync(framePath)) {
            try {
              const frameData = await fs.readFile(framePath);
              // Clean up temp file
              await fs.remove(framePath).catch(() => {});
              resolve(`data:image/jpeg;base64,${frameData.toString('base64')}`);
            } catch (err) {
              resolve(null);
            }
          } else {
            resolve(null);
          }
        });

        proc.on('error', () => resolve(null));
        
        // Timeout after 5 seconds
        setTimeout(() => {
          proc.kill();
          resolve(null);
        }, 5000);
      });
    } catch (error) {
      logger.warn('Error extracting video frame:', error);
      return null;
    }
  });
}
