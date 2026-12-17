// electron/previewHandlers.ts
//
// IPC for previewing: the in-app preview session (opened on a script, frames
// pushed down a MessagePort), vs-view, and single thumbnails and frames.
// The preview state lives here because only these handlers change it.
// Split out of videoHandlers.ts.

import { sendEvent } from './ipc/send';
import { setPreviewEnabled } from './previewSettings';
import { BrowserWindow, MessageChannelMain, type MessagePortMain } from 'electron';
import * as path from 'path';
import { scriptKeyOf } from './previewScriptKey';
import * as fs from 'fs-extra';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { spawn } from 'child_process';
import { logger } from './logger';
import { handleContract } from './ipc/handle';
import { VapourSynthScriptGenerator } from './scriptGenerator';
import { JobSlot } from './jobSlot';
import { DependencyManager } from './dependencyManager';
import { FFmpegManager } from './ffmpegManager';
import { frameSeekTimeFor } from './videoUtils';
import { createDecodeLanes, frameDecodeArgs, frameDecodeMime } from './frameDecodeArgs';
import { VsViewManager } from './vsViewManager';
import { PreviewSession, type PreviewOutput } from './previewSession';
import { ScrubCache } from './scrubCache';
import { PreviewAudioCache } from './audioPreview';
import { PATHS } from './constants';
import { api3PluginCanBeTheCause, describeApi3PluginError } from './vapoursynthCore';
import { parseApi3PluginUses } from './api3UseWarning';
import { backendLabelsInUse, describeNativeExitCode } from './nativeExitCodes';
import { HOST } from './platform/host';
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

/**
 * A session opened ahead of Play, on the script Play would open.
 *
 * Starting python, VapourSynth and the source takes about a second, which
 * Play and the first scrub otherwise wait for. The renderer asks for one in
 * the background when a video loads (only for chains without model steps, so
 * no graphics memory is taken unasked). previewOpen takes it over when its
 * script matches; it is never shown or read from before that.
 */
interface WarmPreview {
  key: string;
  outputs: PreviewOutput[];
  job: PreviewJob;
}
let warmPreview: WarmPreview | null = null;
let warmPreviewToken = 0;
const warmPreviewJob = new JobSlot<PreviewJob>(stopPreviewJob);

/** Small pictures of the loaded video for scrubbing (scrubCache.ts). */
const scrubCache = new ScrubCache(
  () => path.join(PATHS.APP_DATA, 'cache', 'scrub'),
  () => FFmpegManager.getFFmpegPath(),
);

/** The preview's sound (audioPreview.ts). */
const previewAudio = new PreviewAudioCache(
  () => path.join(PATHS.APP_DATA, 'cache', 'audio'),
  () => FFmpegManager.getFFmpegPath(),
  () => FFmpegManager.getFFprobePath(),
);

/** Stops making scrub pictures and preview audio. */
export function stopScrubCache(): void {
  scrubCache.stop();
  previewAudio.stop();
}

/** Ends the session opened ahead, if any, and any still opening. */
export function closeWarmPreview(): void {
  warmPreviewToken++;
  warmPreview = null;
  warmPreviewJob.stop();
}

/**
 * What a generated script says, with its own path taken out: each script is
 * written under a new name, and names files after itself, so two scripts for
 * the same chain differ only there.
 */
export async function scriptKey(scriptPath: string): Promise<string> {
  return scriptKeyOf(await fs.readFile(scriptPath, 'utf-8'), scriptPath);
}

/**
 * Decodes the frame Play would start from in the session opened ahead, and
 * throws the picture away: the source decoder is then sitting at that spot,
 * so Play does not first decode from the keyframe before it, which takes
 * about a second when keyframes are 10 seconds apart. The source is the
 * first output; the steps after it are cheap (none uses the graphics card).
 */
function decodeAhead(warm: WarmPreview, frame: number): void {
  const source = warm.outputs[0];
  if (!source || frame >= source.frames) return;
  void (async () => {
    await warm.job.session.select(0);
    await warm.job.session.frame(frame, 64);
  })().catch(() => {});
}

/** Takes over the session opened ahead when it was opened on this script. */
async function takeWarmPreview(scriptPath: string): Promise<WarmPreview | null> {
  const warm = warmPreview;
  if (!warm || !warmPreviewJob.holds(warm.job) || !warm.job.session.isRunning) return null;
  const key = await scriptKey(scriptPath).catch(() => null);
  if (key !== warm.key || warmPreview !== warm || !warmPreviewJob.holds(warm.job)) return null;
  warmPreview = null;
  warmPreviewJob.release(warm.job);
  return warm;
}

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
  handleContract('setPreviewEnabled', async ([enabled]) => { setPreviewEnabled(enabled); return { success: true }; });

  handleContract('launchVsePreviewer', async ([videoPath, _modelPath, defaultBackend, _upscalingEnabled, stepObjects, numStreams, segment, timeline]) => {
    // Filters are the renderer's objects; the script renderer reads them.
    const filters = stepObjects as any[] | undefined;
    logger.info(`Launching vs-view for video: ${videoPath}`);
    try {
      // Generate VapourSynth script with the current workflow, with an output
      // after each step for filter comparison
      const scriptPath = await scriptGenerator.generateScript(buildScriptConfig(
        { videoPath, defaultBackend, filters, numStreams, segment, timeline },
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

  handleContract('previewOpen', async ([videoPath, _modelPath, defaultBackend, _upscalingEnabled, stepObjects, numStreams, segment, timeline], event) => {
    const filters = stepObjects as any[] | undefined;
    const token = ++previewOpenToken;
    const superseded = () => token !== previewOpenToken;
    let openingJob: PreviewJob | null = null;

    try {
      const scriptPath = await scriptGenerator.generateScript(buildScriptConfig(
        { videoPath, defaultBackend, filters, numStreams, segment, timeline },
        { generatePreviewOutputs: true },
      ));
      if (superseded()) {
        await scriptGenerator.cleanupScript(scriptPath).catch(() => {});
        return { success: false, cancelled: true };
      }

      // The session opened ahead on this same script, when there is one:
      // Play and the first frame then skip the second or so of starting it.
      const warm = await takeWarmPreview(scriptPath);
      let session: PreviewSession;
      let outputs: PreviewOutput[];
      if (warm) {
        await scriptGenerator.cleanupScript(scriptPath).catch(() => {});
        session = warm.job.session;
        session.onBuildStatus = status => sendEvent(mainWindow, 'onEngineBuildProgress', status);
        openingJob = openingPreviewJob.start(warm.job);
        outputs = warm.outputs;
        logger.info('Preview: took over the session opened ahead of Play');
      } else {
        // The session evaluates the graph when it opens the script, which is
        // where a TensorRT step with no cached engine builds it; its stderr
        // feeds the build banner so a minutes-long open explains itself. It
        // waits in its own slot, so a cancel or the app quitting stops it too.
        session = new PreviewSession();
        session.onBuildStatus = status => sendEvent(mainWindow, 'onEngineBuildProgress', status);
        openingJob = openingPreviewJob.start({
          session,
          removeScript: () => scriptGenerator.cleanupScript(scriptPath),
        });
        await session.start();
        try {
          outputs = await session.open(scriptPath, PREVIEW_CACHE_MB);
        } catch (error) {
          // A refused API 3 plugin only says so on stderr; the missing-namespace
          // traceback it leads to names the wrong cause. With any other error
          // its notice is noise: the core skipped the plugin and carried on.
          const errorMsg = error instanceof Error ? error.message : String(error);
          if (!superseded() && !errorMsg.includes('API 3')
            && api3PluginCanBeTheCause(`${session.recentStderr}\n${errorMsg}`)) {
            throw new Error(`${describeApi3PluginError(session.recentStderr)}\n\n${errorMsg}`);
          }
          // A plugin missing a runtime DLL kills the process without a word.
          const crash = describeNativeExitCode(session.exitCode, backendLabelsInUse(defaultBackend, filters, HOST));
          if (!superseded() && crash) {
            throw new Error(`${crash}\n\n${errorMsg}`);
          }
          throw error;
        }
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
      return { success: true, outputs, token: portToken, api3Plugins: parseApi3PluginUses(session.recentStderr) };
    } catch (error) {
      if (openingJob && openingPreviewJob.holds(openingJob)) openingPreviewJob.stop();
      if (superseded()) return { success: false, cancelled: true };
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.error('Error opening preview session:', error);
      return { success: false, error: errorMsg };
    }
  });

  handleContract('previewWarm', async ([videoPath, _modelPath, defaultBackend, _upscalingEnabled, stepObjects, numStreams, segment, timeline, startFrame]) => {
    const filters = stepObjects as any[] | undefined;
    const token = ++warmPreviewToken;
    const current = () => token === warmPreviewToken;
    let job: PreviewJob | null = null;
    let scriptPath: string | null = null;
    try {
      scriptPath = await scriptGenerator.generateScript(buildScriptConfig(
        { videoPath, defaultBackend, filters, numStreams, segment, timeline },
        { generatePreviewOutputs: true },
      ));
      const script = scriptPath;
      const key = await scriptKey(script);
      const removeScript = () => scriptGenerator.cleanupScript(script);
      // Already open on this chain, or overtaken by a newer request.
      if (!current() || (warmPreview?.key === key && warmPreviewJob.holds(warmPreview.job) && warmPreview.job.session.isRunning)) {
        await removeScript().catch(() => {});
        if (!current()) return { success: false, cancelled: true };
        if (warmPreview && startFrame !== null) decodeAhead(warmPreview, startFrame);
        return { success: true };
      }
      warmPreview = null;
      const session = new PreviewSession();
      job = warmPreviewJob.start({ session, removeScript });
      scriptPath = null; // the job removes it from here on
      await session.start();
      const outputs = await session.open(script, PREVIEW_CACHE_MB);
      if (!current() || !warmPreviewJob.holds(job)) {
        if (warmPreviewJob.holds(job)) warmPreviewJob.stop();
        return { success: false, cancelled: true };
      }
      warmPreview = { key, outputs, job };
      logger.info(`Preview: opened a session ahead of Play (${outputs.length} steps)`);
      if (startFrame !== null) decodeAhead(warmPreview, startFrame);
      return { success: true };
    } catch (error) {
      if (job && warmPreviewJob.holds(job)) warmPreviewJob.stop();
      if (scriptPath) await scriptGenerator.cleanupScript(scriptPath).catch(() => {});
      // Nothing is lost: Play opens the preview the usual way and reports
      // a real problem there, with its full explanation.
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.info(`Preview: could not open a session ahead of Play: ${errorMsg.split('\n')[0]}`);
      return { success: false, error: errorMsg };
    }
  });

  handleContract('scrubPrepare', async ([videoPath, frameCount]) => {
    try {
      await scrubCache.prepare(videoPath, frameCount);
      return { success: true };
    } catch (error) {
      logger.info(`Scrub pictures: ${error instanceof Error ? error.message : String(error)}`);
      return { success: false };
    }
  });

  handleContract('previewAudio', async ([videoPath]) => {
    try {
      return await previewAudio.prepare(videoPath);
    } catch (error) {
      logger.info(`Preview audio: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  });

  handleContract('scrubPicture', async ([videoPath, n]) => {
    const picture = await scrubCache.picture(videoPath, n).catch(() => null);
    return picture ? { data: new Uint8Array(picture.data.buffer, picture.data.byteOffset, picture.data.byteLength), n: picture.n } : null;
  });

  handleContract('previewUnwarm', async () => {
    closeWarmPreview();
    return { success: true };
  });

  handleContract('previewCancel', async () => {
    logger.info('Cancelling the preview session');
    // Invalidates any open still in flight, so it tears itself down instead
    // of installing a session after the user asked to stop.
    closePreview();
    return { success: true, cancelled: true };
  });

  handleContract(
    'previewPlay',
    async ([options]) => {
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

  handleContract(
    'previewStop',
    async ([stream]) => {
      const previewSession = openPreviewSession();
      if (!previewSession) return { success: true, n: null };
      try {
        return { success: true, n: await previewSession.stop(stream) };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  handleContract('previewSelect', async ([index]) => {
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
  handleContract('previewFrame', async ([n, width]) => {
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

  handleContract('previewClose', async () => {
    closePreview();
    return { success: true };
  });

  // Extract embedded thumbnail from video file
  handleContract('getVideoThumbnail', async ([videoPath]): Promise<string | null> => {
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

      // Write to a unique temp file and atomically rename into the cache only on
      // success, so a mid-write timeout never leaves a corrupt cached JPEG.
      const runThumb = (args: string[], timeoutMs: number): Promise<boolean> => {
        const tmpPath = `${thumbnailPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp.jpg`;
        return new Promise((resolve) => {
          const proc = spawn(ffmpegPath, ['-hide_banner', '-v', 'error', ...args, '-y', tmpPath], {
            stdio: ['ignore', 'ignore', 'ignore'],
            windowsHide: true,
          });
          let settled = false;
          const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(ok);
          };
          const timer = setTimeout(() => {
            proc.kill();
            fs.remove(tmpPath).catch(() => {});
            finish(false);
          }, timeoutMs);
          proc.on('close', async (code) => {
            try {
              if (code === 0 && await fs.pathExists(tmpPath)) {
                const stats = await fs.stat(tmpPath);
                if (stats.size > 0) {
                  await fs.move(tmpPath, thumbnailPath, { overwrite: true });
                  finish(true);
                  return;
                }
              }
            } catch {
              // Fall through to cleanup
            }
            fs.remove(tmpPath).catch(() => {});
            finish(false);
          });
          proc.on('error', () => {
            fs.remove(tmpPath).catch(() => {});
            finish(false);
          });
        });
      };

      // Try embedded first, then fallback to extracting a frame
      let success = await runThumb([
        '-i', videoPath,
        '-map', '0:v:0',
        '-c:v', 'mjpeg',
        '-frames:v', '1',
        '-an',
      ], 3000);
      if (!success) {
        success = await runThumb([
          '-ss', '1',
          '-i', videoPath,
          '-frames:v', '1',
          '-vf', 'scale=320:-1',
          '-q:v', '5',
        ], 5000);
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

  // Extract a frame at a specific frame number from video. The renderer
  // (src/utils/sourceFrameLoader.ts) keeps one of these in flight at a time
  // and asks for a draft while the scrubber is dragged.
  //
  // A request on a lane supersedes the one before it on that lane: a decode
  // the newer one overtook is stopped (and resolves null) rather than left to
  // run on, and one still working out its seek time never starts.
  const frameLanes = createDecodeLanes();
  handleContract('getVideoFrameAt', async ([videoPath, frameNumber, fps, options]): Promise<string | null> => {
    const ticket = frameLanes.begin(options?.lane);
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

      // The time of the frame a render takes as this number: from the
      // source's own frame times, or its exact rate (not the rounded fps).
      const timestamp = await frameSeekTimeFor(videoPath, frameNumber, fps || 24);
      const draftWidth = options?.draftWidth;
      if (ticket.superseded()) return null;

      // Exact: lossless PNG at the source's own size, piped back, no temp
      // file. Draft: the same frame as a small JPEG (frameDecodeArgs.ts).
      return new Promise((resolve) => {
        const proc = spawn(ffmpegPath, frameDecodeArgs(videoPath, timestamp, draftWidth),
          { stdio: ['ignore', 'pipe', 'ignore'] });
        ticket.started(proc);
        const mime = frameDecodeMime(draftWidth);

        const chunks: Buffer[] = [];
        let settled = false;
        const finish = (value: string | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        };
        proc.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
        proc.on('close', (code) => {
          const data = Buffer.concat(chunks);
          finish(code === 0 && data.length > 0 ? `data:${mime};base64,${data.toString('base64')}` : null);
        });
        proc.on('error', () => finish(null));
        // A 4K decode from a distant keyframe can take a moment; past this, give up.
        const timer = setTimeout(() => {
          proc.kill();
          finish(null);
        }, 8000);
      });
    } catch (error) {
      logger.warn('Error extracting video frame:', error);
      return null;
    }
  });

  // Extract normalized 0..1 audio peak amplitudes for timeline waveforms.
  const waveformInFlight = new Map<string, Promise<number[] | null>>();
  handleContract('getAudioWaveform', async ([videoPath, audioIndex = 0]): Promise<number[] | null> => {
    try {
      const ffmpegPath = FFmpegManager.getFFmpegPath();
      if (!ffmpegPath || !fs.existsSync(videoPath)) return null;

      const stat = await fs.stat(videoPath);
      const crypto = require('crypto');
      const key = `${videoPath}|a:${audioIndex}|${stat.size}|${Math.trunc(stat.mtimeMs)}`;
      const existing = waveformInFlight.get(key);
      if (existing) return existing;

      const run = (async (): Promise<number[] | null> => {
        const hash = crypto.createHash('md5').update(key).digest('hex');
        const cacheDir = path.join(os.tmpdir(), 'vapourkit_waveforms');
        const cachePath = path.join(cacheDir, `${hash}.json`);

        if (fs.existsSync(cachePath)) {
          try {
            const cached = JSON.parse(await fs.readFile(cachePath, 'utf8'));
            if (Array.isArray(cached) && cached.length > 0) return cached as number[];
          } catch {
            // Corrupt cache entry: regenerate below.
          }
        }

        const BUCKETS = 960;
        const peaks = await new Promise<number[] | null>((resolve) => {
          const proc = spawn(ffmpegPath, [
            '-v', 'error',
            '-i', videoPath,
            '-map', `0:a:${audioIndex}`,
            '-vn', '-sn', '-dn',
            '-ac', '1',
            '-ar', '800',
            '-f', 'u8',
            'pipe:1',
          ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });

          const chunks: Buffer[] = [];
          let totalBytes = 0;
          const MAX_BYTES = 16 * 1024 * 1024; // Cap at ~5.5 hours of 800Hz mono PCM
          let settled = false;
          const finish = (value: number[] | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
          };

          proc.stdout?.on('data', (chunk: Buffer) => {
            if (totalBytes >= MAX_BYTES) return;
            chunks.push(chunk);
            totalBytes += chunk.length;
          });

          proc.on('close', (code) => {
            if (code !== 0 || totalBytes === 0) return finish(null);
            const pcm = Buffer.concat(chunks);
            const count = Math.min(BUCKETS, pcm.length);
            const out = new Array<number>(count);
            let maxPeak = 0;
            for (let i = 0; i < count; i++) {
              const start = Math.floor((i * pcm.length) / count);
              const end = Math.max(start + 1, Math.floor(((i + 1) * pcm.length) / count));
              let peak = 0;
              for (let j = start; j < end; j++) {
                const amp = Math.abs(pcm[j] - 128) / 128;
                if (amp > peak) peak = amp;
              }
              out[i] = peak;
              if (peak > maxPeak) maxPeak = peak;
            }
            // Normalize quiet audio so waveforms remain readable, while leaving true silence flat.
            const scale = maxPeak > 0.02 ? 1 / maxPeak : 1;
            for (let i = 0; i < count; i++) {
              out[i] = Math.round(Math.min(1, out[i] * scale) * 1000) / 1000;
            }
            finish(out);
          });

          proc.on('error', () => finish(null));
          const timer = setTimeout(() => {
            proc.kill();
            finish(null);
          }, 30000);
        });

        if (peaks && peaks.length > 0) {
          const tmpCache = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
          fs.ensureDir(cacheDir)
            .then(() => fs.writeFile(tmpCache, JSON.stringify(peaks), 'utf8'))
            .then(() => fs.move(tmpCache, cachePath, { overwrite: true }))
            .catch(() => { fs.remove(tmpCache).catch(() => {}); });
        }
        return peaks;
      })();

      waveformInFlight.set(key, run);
      try {
        return await run;
      } finally {
        waveformInFlight.delete(key);
      }
    } catch (error) {
      logger.warn('Error extracting audio waveform:', error);
      return null;
    }
  });
}
