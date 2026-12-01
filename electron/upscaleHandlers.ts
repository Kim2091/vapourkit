// electron/upscaleHandlers.ts
//
// IPC for a processing run and what precedes it: the output resolution a
// workflow produces (its validation), the run itself, cancelling or killing
// it, and comparing the result. Split out of videoHandlers.ts.

import { sendEvent } from './ipc/send';
import { nvencPreflight } from './nvencPreflight';
import { nvencEncoderOf } from './encodingSupport';
import { BrowserWindow, dialog } from 'electron';
import * as fs from 'fs-extra';
import { logger } from './logger';
import { PATHS } from './constants';
import { configManager } from './configManager';
import { withLogSeparator } from './utils';
import { probeVideo } from './videoUtils';
import { handleContract } from './ipc/handle';
import { VapourSynthScriptGenerator } from './scriptGenerator';
import { resolveProvider } from './providers/registry';
import { UpscaleExecutor } from './upscaleExecutor';
import { DependencyManager } from './dependencyManager';
import { FFmpegSettingsManager } from './ffmpegSettingsManager';
import { splitArgs } from './encodingSettings';
import { FFmpegManager } from './ffmpegManager';
import { QueueItemLogger } from './queueItemLogger';
import { ReportedRunError } from './errorMessageHandler';
import {
  getVideoCompareUnavailableMessage,
  launchVideoCompare,
  resolveVideoCompareCommand,
} from './videoCompare';
import { buildScriptConfig, drainingUpscales, infoJob, upscaleJob, type ScriptEvaluator } from './videoJobs';
import { parseTimelineEdl, timelineAudioEncoding, timelineEdlPathFor, type TimelineAudio } from './timelinePlan';
import { cutSubtitlePathFor, isTextSubtitle, retimeSubtitles, subtitleExtractFormat, timelineTracksFor, type CutSubtitle } from './timelineTracks';
import { resolveAudioTrackPlan, resolveSubtitleTrackPlan } from './mediaTracks';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { VideoProbe } from './videoUtils';

const execFileAsync = promisify(execFile);

/** A subtitle track as text, through ffmpeg: `ordinal` is the source's subtitle stream, or null for a whole file. */
async function extractSubtitle(input: string, ordinal: number | null, format: 'srt' | 'ass'): Promise<string> {
  const ffmpeg = FFmpegManager.getFFmpegPath();
  if (!ffmpeg) throw new Error('FFmpeg is not available to read the subtitles.');
  const map = ordinal === null ? ['-map', '0:s:0'] : ['-map', `0:s:${ordinal}`];
  const { stdout } = await execFileAsync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', input, ...map, '-f', format, '-'], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

/**
 * The tracks of a timeline run: every enabled audio and subtitle track of the
 * video, as the Audio & Subtitles panel resolves them, cut by what the script
 * says it cut (the edl beside the script). Text subtitles are retimed into
 * files beside the script; image subtitles cannot be, and are left out with
 * a line in the log saying so.
 */
async function planTimelineTracks(
  scriptPath: string,
  outputPath: string,
  sourceProbe: VideoProbe,
  sourcePath: string,
  log: (line: string) => void,
): Promise<TimelineAudio> {
  const edlPath = timelineEdlPathFor(scriptPath);
  const edl = parseTimelineEdl(await fs.readFile(edlPath, 'utf-8').catch(() => ''));
  if (!edl) {
    throw new Error('The timeline could not be read back from the script, so its audio cannot be cut. If the VapourSynth template was customised, restore the stock one.');
  }
  const probes = new Map<string, VideoProbe['streams']>([[sourcePath, sourceProbe.streams]]);
  for (const cut of edl.items) {
    if (cut.path !== null && !probes.has(cut.path)) probes.set(cut.path, (await probeVideo(cut.path)).streams);
  }
  const ffmpegConfig = await FFmpegSettingsManager.loadFFmpegConfig(configManager);
  const videoArgs = ffmpegConfig.videoArgs ?? [];
  const advanced = ffmpegConfig.encodingMode === 'advanced';
  const sourceTracks = sourceProbe.display.tracks;
  const streams = sourceProbe.streams;

  const audio = advanced && videoArgs.includes('-an') ? [] : resolveAudioTrackPlan({
    sourceTracks,
    sourceCount: streams?.audioStreams,
    audioTracks: ffmpegConfig.audioTracks,
    audioTrackRules: ffmpegConfig.audioTrackRules,
    externalTracks: ffmpegConfig.externalTracks,
    audioTrackOrder: ffmpegConfig.audioTrackOrder,
    defaults: { mode: ffmpegConfig.encodingMode ?? 'simple', ...ffmpegConfig.simpleAudioDefaults },
  }).filter(lane => lane.enabled);

  const subtitleLanes = advanced && videoArgs.includes('-sn') ? [] : resolveSubtitleTrackPlan({
    sourceTracks,
    sourceCount: streams?.subtitleStreams,
    subtitleTracks: ffmpegConfig.subtitleTracks,
    subtitleTrackRules: ffmpegConfig.subtitleTrackRules,
    externalTracks: ffmpegConfig.externalTracks,
    subtitleTrackOrder: ffmpegConfig.subtitleTrackOrder,
  }).filter(lane => lane.enabled);

  const subtitles: CutSubtitle[] = [];
  for (const lane of subtitleLanes) {
    const external = lane.origin === 'external' && lane.external ? lane.external.path : null;
    const codec = external ? external.split('.').pop() : lane.sourceTrack?.codec;
    const name = lane.title || lane.language || `subtitle ${subtitles.length + 1}`;
    if (!external && !isTextSubtitle(codec)) {
      log(`Timeline: subtitles "${name}" are pictures (${codec ?? 'unknown'}), which cannot be cut with the edit yet, so they are left out`);
      continue;
    }
    const format = subtitleExtractFormat(codec);
    const text = await extractSubtitle(external ?? sourcePath, external ? null : (lane.ordinal ?? 0), format);
    // An added file is timed against the loaded video, so it is cut as that video is.
    const file = cutSubtitlePathFor(scriptPath, subtitles.length, format);
    await fs.writeFile(file, retimeSubtitles(text, format, edl, sourcePath), 'utf-8');
    subtitles.push({ file, lane });
  }

  return timelineTracksFor({
    edl,
    sourceOf: path => {
      const probe = probes.get(path);
      return probe ? { hasAudio: probe.hasAudio, formatStart: probe.startTime } : undefined;
    },
    audio,
    subtitles,
    fallback: videoArgs.includes('-an') ? null : timelineAudioEncoding(outputPath, ffmpegConfig.simpleAudioDefaults),
    outputPath,
  });
}

export function registerUpscaleHandlers(
  mainWindow: BrowserWindow | null,
  scriptGenerator: VapourSynthScriptGenerator,
  dependencyManager: DependencyManager,
  evaluateScript: ScriptEvaluator,
) {
  // Filters are the renderer's objects; the script renderer reads them.
  handleContract('getOutputResolution', async ([videoPath, _modelPath, defaultBackend, _upscalingEnabled, stepObjects, _upscalePosition, numStreams, sourceFps, timeline]) => {
    const filters = stepObjects as any[] | undefined;
    logger.info(`Getting output info for: ${videoPath} (validation mode - first 5 seconds)`);
    try {
      // Validation always evaluates only the first seconds, without a segment.
      const config = buildScriptConfig(
        { videoPath, defaultBackend, filters, numStreams, timeline },
        { validationMode: true, sourceFps },
      );
      
      const scriptPath = await scriptGenerator.generateScript(config);

      // A cold-cache validation run can spend minutes building a TensorRT
      // engine; evaluateScript shows that in the build banner.
      const info = await evaluateScript(scriptPath);
      
      // Check if vspipe returned an error
      if (info.error) {
        await scriptGenerator.cleanupScript(scriptPath);
        logger.error('Workflow validation error:', info.error);
        return { resolution: null, fps: null, error: info.error };
      }
      
      // Get codec from settings
      const ffmpegConfig = await FFmpegSettingsManager.loadFFmpegConfig(configManager);
      // Infer codec from videoArgs or default
      let codec = 'H.264'; // Default assumption if not specified
      if (ffmpegConfig.videoArgs) {
          const args = ffmpegConfig.videoArgs.join(' ');
          if (args.includes('libx265') || args.includes('hevc')) codec = 'H.265 (HEVC)';
          else if (args.includes('libx264')) codec = 'H.264 (AVC)';
          else if (args.includes('prores')) codec = 'ProRes';
          else if (args.includes('vp9')) codec = 'VP9';
          else if (args.includes('av1')) codec = 'AV1';
          else {
              // Extract codec name directly from -c:v for custom/unknown codecs
              const codecMatch = args.match(/-c:v\s+(\S+)/);
              if (codecMatch) codec = codecMatch[1].toUpperCase();
          }
      }

      await scriptGenerator.cleanupScript(scriptPath);
      
      return {
        resolution: info.resolution,
        fps: info.fps,
        pixelFormat: info.pixelFormat,
        codec: codec,
        scanType: 'Progressive' // AI upscaling output is typically progressive
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.error('Error getting output info:', errorMsg);
      return { resolution: null, fps: null, error: errorMsg };
    }
  });

  // Cancel validation handler
  handleContract('cancelValidation', async () => {
    logger.info('Cancelling workflow validation');
    infoJob.stop();
    return { success: true, cancelled: true };
  });

  handleContract('startUpscale', async ([videoPath, modelPath, outputPath, defaultBackend, upscalingEnabled, stepObjects, _upscalePosition, numStreams, segment, benchmarkMode, timeline]) => {
    const filters = stepObjects as any[] | undefined;
    return await withLogSeparator(async () => {
      const isUpscaling = upscalingEnabled !== false; // Default to true for backward compatibility
      
      // Create per-item log file for this processing run
      const videoName = videoPath.split(/[\\/]/).pop() || 'unknown';
      const itemLogger = new QueueItemLogger(videoName);
      await itemLogger.open();

      const vspipePath = dependencyManager.getVSPipePath();
      const pythonPath = dependencyManager.getPythonExecutablePath();
      const executor = new UpscaleExecutor(vspipePath, pythonPath, mainWindow);

      // The job is in the slot from here on, so a cancel at any later await
      // reaches it. Any previous run, and any validation, is stopped first.
      infoJob.stop();
      const job = upscaleJob.start(
        { executor, log: itemLogger },
        { mode: 'kill', note: 'Processing stopped: a new run started' },
      );

      // Helper to log to both main log and per-item log
      const qlog = (message: string) => {
        logger.upscale(message);
        itemLogger.write(message);
      };
      const qerror = (message: string) => {
        logger.error(message);
        itemLogger.error(message);
      };

      qlog('Starting processing');
      qlog(`Input: ${videoPath}`);
      if (timeline) {
        const clips = timeline.items.filter(item => item.path !== null);
        qlog(`Timeline: ${clips.length} clip(s) from ${new Set(clips.map(item => item.path)).size} source(s), ${timeline.items.reduce((sum, item) => sum + item.length, 0)} frames at ${timeline.width}x${timeline.height}, ${timeline.fps} fps`);
      }
      qlog(`Upscaling: ${isUpscaling ? 'enabled' : 'disabled'}`);
      if (isUpscaling && modelPath) {
        qlog(`Model: ${modelPath}`);
        qlog(`Default backend: ${resolveProvider(defaultBackend).descriptor.label}`);
      }
      qlog(`Output: ${benchmarkMode ? '(benchmark - null output)' : outputPath}`);
      if (benchmarkMode) qlog('BENCHMARK MODE: Output will be discarded');
      qlog(`Item log: ${itemLogger.getLogPath()}`);
      
      // Log segment selection
      if (segment?.enabled && !timeline) {
        qlog(`Segment: frames ${segment.startFrame} to ${segment.endFrame === -1 ? 'end' : segment.endFrame}`);
      }
      
      // Log filter status
      if (filters && filters.length > 0) {
        const enabledFilters = filters.filter(f => f.enabled);
        qlog(`Filters: ${enabledFilters.length} enabled`);
        enabledFilters.forEach(f => {
          itemLogger.write(`  Filter: ${f.templateName || f.id} (enabled)`);
        });
      }
      
      let temporaryScript: string | null = null;
      try {
        executor.onDiagnostic = message => itemLogger.write(message);
        const nvenc = nvencEncoderOf(configManager.getFfmpegArgs());
        if (nvenc && !benchmarkMode) {
          const ffmpeg = FFmpegManager.getFFmpegPath();
          if (!ffmpeg) throw new Error('FFmpeg is missing. Repair it using Start Setup in Settings.');
          await nvencPreflight(ffmpeg, nvenc, configManager.getProcessingFormat(), () => executor.isStopped, async support => {
            const options = {
              type: 'warning' as const, title: 'NVENC capability test failed',
              message: support.message,
              detail: 'This test uses default encoder options, not your full settings. Your render may still work. Continue with your selected settings, or cancel and choose CPU encoding in Output settings.\n\n' + (support.details ?? ''),
              buttons: ['Cancel', 'Continue anyway'], defaultId: 0, cancelId: 0,
            };
            const result = mainWindow ? await dialog.showMessageBox(mainWindow, options) : await dialog.showMessageBox(options);
            return result.response === 1;
          });
        }
        // Generate VapourSynth script
        qlog('Generating VapourSynth script');
        
        const config = buildScriptConfig({ videoPath, defaultBackend, filters, numStreams, segment, timeline });

        if (isUpscaling && modelPath) {
          qlog(`Model type: ${configManager.getModelType(modelPath)}`);
        }

        const scriptPath = await scriptGenerator.generateScript(config);
        temporaryScript = scriptPath;
        qlog(`Script generated: ${scriptPath}`);

        // Log script content to per-item log for troubleshooting
        try {
          const scriptContent = await fs.readFile(scriptPath, 'utf-8');
          itemLogger.write('=== VapourSynth Script Content ===');
          itemLogger.write(scriptContent);
          itemLogger.write('=== End Script Content ===');
        } catch { /* ignore read errors */ }

        // One ffmpeg probe serves both the fps (needed for audio segment
        // trimming) and the stream layout the encode maps.
        const sourceProbe = await probeVideo(videoPath);
        const fps = sourceProbe.display.fps || 24;
        qlog(`Input video fps: ${fps}`);

        qlog(`VSPipe: ${vspipePath}`);
        qlog(`Python: ${pythonPath}`);

        // Record runtime engine builds per item — they can add minutes to a run,
        // so the item log should show why. The banner covers the live view.
        let buildLabel: string | null = null;
        executor.onEngineBuildStatus = (status) => {
          if (status.status === 'building' && status.label && status.label !== buildLabel) {
            buildLabel = status.label;
            qlog(`Engine build started: ${status.label}`);
          } else if (status.status === 'idle' && buildLabel) {
            qlog(`Engine build finished: ${buildLabel}`);
            buildLabel = null;
          }
        };

        // Evaluate the graph once for the frame count and output format. Stream
        // BestSource indexing progress so a cold cache doesn't look like a hang.
        // A stop during it kills the probe, and execute() then refuses to run.
        qlog('Getting frame count');
        let lastIndexPct = -1;
        const outputInfo = await executor.getOutputInfo(scriptPath, (pct) => {
          if (pct !== lastIndexPct) {
            lastIndexPct = pct;
            qlog(`Indexing source: ${pct}%`);
          }
          sendEvent(mainWindow, 'onVideoIndexProgress', { percentage: pct, complete: false });
        });
        const totalFrames = outputInfo.frames;
        qlog(`Total frames to process: ${totalFrames}`);

        sendEvent(mainWindow, 'onVideoIndexProgress', { percentage: 100, complete: true });
        if (executor.isStopped) {
          logger.upscale('Upscale canceled before execution started');
          return { success: false, error: 'Canceled' };
        }

        // A timeline's sound is cut by what the script says it cut, which it
        // wrote down when the graph was evaluated just now.
        let timelineAudio: TimelineAudio | null | undefined;
        if (timeline && !outputInfo.error && !benchmarkMode) {
          timelineAudio = await planTimelineTracks(scriptPath, outputPath, sourceProbe, videoPath, qlog);
          const audioTracks = timelineAudio.maps.filter(map => map.startsWith('[')).length;
          qlog(`Timeline tracks: ${audioTracks} audio and ${timelineAudio.maps.length - audioTracks} subtitle track(s), cut with the edit`);
        }

        qlog('Starting execution');
        await executor.execute(scriptPath, outputPath, videoPath, { source: sourceProbe.streams, sourceTracks: sourceProbe.display.tracks, output: outputInfo, timelineAudio }, segment?.enabled && !timeline ? segment : undefined, fps, benchmarkMode);

        qlog('Processing completed successfully');
        return { success: true, outputPath };
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : 'Unknown error';
        if (executor.isStopped) {
          logger.upscale(`Processing stopped: ${errorMsg}`);
        } else if (error instanceof ReportedRunError) {
          // The executor has written it to the main log already.
          itemLogger.error(`Processing failed: ${errorMsg}`);
        } else {
          qerror(`Processing failed: ${errorMsg}`);
        }
        return { success: false, error: executor.isStopped ? 'Canceled' : errorMsg };
      } finally {
        if (temporaryScript) await scriptGenerator.cleanupScript(temporaryScript).catch(error => logger.warn('Script cleanup deferred:', error));
        upscaleJob.release(job);
        drainingUpscales.delete(executor);
        itemLogger.close();
      }
    });
  });

  handleContract('cancelUpscale', async () => {
    logger.upscale('Canceling upscale process');
    if (upscaleJob.stop({ mode: 'cancel', note: 'Processing canceled by user' })) {
      logger.upscale('Upscale canceled');
    }
    return { success: true };
  });

  handleContract('killUpscale', async () => {
    logger.upscale('Force killing upscale process');
    if (upscaleJob.stop({ mode: 'kill', note: 'Processing force killed' })) {
      logger.upscale('Upscale force killed');
    }
    // A run cancelled earlier may still be letting ffmpeg finish.
    for (const executor of drainingUpscales) executor.kill();
    return { success: true };
  });

  handleContract('compareVideos', async ([inputPath, outputPath]) => {
    logger.info(`Launching video comparison tool`);
    logger.info(`Input: ${inputPath}`);
    logger.info(`Output: ${outputPath}`);
    try {
      // Windows ships an app-managed binary. Linux uses an optional host
      // command, so resolve it through PATH rather than fs.existsSync on the
      // literal string "video-compare".
      const videoComparePath = resolveVideoCompareCommand(PATHS.VIDEO_COMPARE_EXE);
      if (!videoComparePath) {
        throw new Error(getVideoCompareUnavailableMessage());
      }
      
      // Check if both video files exist
      if (!fs.existsSync(inputPath)) {
        throw new Error(`Input video not found: ${inputPath}`);
      }
      if (!fs.existsSync(outputPath)) {
        throw new Error(`Output video not found: ${outputPath}`);
      }
      
      // Launch video-compare with both videos
      logger.info(`Launching: ${videoComparePath}`);
      
      // Get custom args from config
      const videoCompareArgsString = configManager.getVideoCompareArgs();
      const customArgs = splitArgs(videoCompareArgsString);
      
      // Combine args with video paths
      const allArgs = [...customArgs, inputPath, outputPath];
      logger.info(`Video compare args: ${allArgs.join(' ')}`);
      
      await launchVideoCompare(videoComparePath, allArgs);
      
      logger.info('Video comparison tool launched successfully');
      return { success: true };
    } catch (error) {
      logger.error('Error launching video comparison tool:', error);
      const errorMsg = error instanceof Error ? error.message : String(error);
      return { success: false, error: errorMsg };
    }
  });

  // Launch vs-view with a VapourSynth script
}
