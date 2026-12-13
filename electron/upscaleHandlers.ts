// electron/upscaleHandlers.ts
//
// IPC for a processing run and what precedes it: the output resolution a
// workflow produces (its validation), the run itself, cancelling or killing
// it, and comparing the result. Split out of videoHandlers.ts.

import { modelsInSteps } from './stepModels';
import { sendEvent } from './ipc/send';
import { nvencPreflight } from './nvencPreflight';
import { nvencEncoderOf } from './encodingSupport';
import { BrowserWindow, dialog } from 'electron';
import * as fs from 'fs-extra';
import * as path from 'path';
import { logger } from './logger';
import { authorizePath } from './pathSecurity';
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
import { encodedPixelFormat } from './ffmpegPipeArgs';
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
import { outputContainerProblems, writtenAudioCodecs } from './outputTracks';
import { videoEncoderOf } from './sourceTiming';
import { samePath } from './chainGraph';
import { cutSubtitlePathFor, isTextSubtitle, retimeSubtitles, subtitleCueShift, subtitleExtractFormat, timelineTracksFor, type CutSubtitle } from './timelineTracks';
import { externalStreamIndex, isStyledSubtitleCodec, missingExternalTrackMessage, missingExternalTracks, resolveAudioTrackPlan, unusableExternalTrackMessage, unusableExternalTracks, resolveSubtitleTrackPlan, type ResolvedSubtitleLane } from './mediaTracks';
import { burnInFontsDirFor, burnInPathFor, fontAttachmentsOf, fontDumpBatches, type BurnIn } from './subtitleBurnIn';
import type { FFmpegConfig } from './ffmpegSettingsManager';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { VideoProbe } from './videoUtils';
import { backendLabelsInUse } from './nativeExitCodes';
import { HOST } from './platform/host';

const execFileAsync = promisify(execFile);

/** A subtitle track as text, through ffmpeg: `ordinal` is the file's subtitle stream. */
async function extractSubtitle(input: string, ordinal: number, format: 'srt' | 'ass'): Promise<string> {
  const ffmpeg = FFmpegManager.getFFmpegPath();
  if (!ffmpeg) throw new Error('FFmpeg is not available to read the subtitles.');
  const { stdout } = await execFileAsync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', input, '-map', `0:s:${ordinal}`, '-f', format, '-'], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

/**
 * The run's enabled subtitle lanes as the Audio & Subtitles panel resolves
 * them, or none when the advanced arguments drop subtitles (-sn).
 */
function runSubtitleLanes(ffmpegConfig: FFmpegConfig, sourceProbe: VideoProbe): ResolvedSubtitleLane[] {
  const videoArgs = ffmpegConfig.videoArgs ?? [];
  if (ffmpegConfig.encodingMode === 'advanced' && videoArgs.includes('-sn')) return [];
  return resolveSubtitleTrackPlan({
    sourceTracks: sourceProbe.display.tracks,
    sourceCount: sourceProbe.streams?.subtitleStreams,
    subtitleTracks: ffmpegConfig.subtitleTracks,
    subtitleTrackRules: ffmpegConfig.subtitleTrackRules,
    externalTracks: ffmpegConfig.externalTracks,
    subtitleTrackOrder: ffmpegConfig.subtitleTrackOrder,
  }).filter(lane => lane.enabled);
}

/**
 * The fonts `input` carries, written into the run's fonts folder for libass,
 * or undefined when it has none (or they could not be read: the track is
 * still drawn, in libass's fallback font).
 */
async function writeBurnInFonts(input: string, scriptPath: string, log: (line: string) => void): Promise<string | undefined> {
  const ffmpeg = FFmpegManager.getFFmpegPath();
  const ffprobe = FFmpegManager.getFFprobePath?.();
  if (!ffmpeg || !ffprobe) return undefined;
  try {
    const { stdout } = await execFileAsync(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-select_streams', 't', input], {
      encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    });
    const fonts = fontAttachmentsOf(stdout);
    if (fonts.length === 0) return undefined;
    const dir = burnInFontsDirFor(scriptPath);
    await fs.ensureDir(dir);
    // Written under names of our own: an attachment's file name is the file's to choose.
    // ffmpeg writes the attachments as it opens the file, then stops for want
    // of an output. It runs in the fonts folder and is handed bare names, a
    // batch at a time: a release can carry hundreds of fonts, and one
    // argument pair each would pass Windows' command-line limit.
    for (const batch of fontDumpBatches(fonts)) {
      const dumps = batch.flatMap(font => [`-dump_attachment:t:${font.index}`, `font${font.index}.${font.ext}`]);
      await execFileAsync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...dumps, '-i', input], { encoding: 'utf8', cwd: dir }).catch(() => undefined);
    }
    const written = (await fs.readdir(dir).catch(() => [] as string[])).length;
    if (written === 0) return undefined;
    log(`Using ${written} font(s) attached to ${path.basename(input)} for the burned-in subtitles`);
    return dir;
  } catch (error) {
    logger.warn(`Could not read the fonts attached to ${input}:`, error);
    return undefined;
  }
}

/** Which subtitle stream of its file a lane reads: the source's, or the added file's. */
function laneStream(lane: ResolvedSubtitleLane): number {
  return lane.origin === 'external' && lane.external ? externalStreamIndex(lane.external) : (lane.ordinal ?? 0);
}

/** A lane's codec: the source stream's, the probed external codec, or the file extension. */
function laneCodec(lane: ResolvedSubtitleLane): string | undefined {
  const external = lane.origin === 'external' && lane.external ? lane.external.path : null;
  return external ? (lane.external?.probed?.codec || external.split('.').pop()) : lane.sourceTrack?.codec;
}

/** Whether this ffmpeg has a filter of this name. */
async function ffmpegHasFilter(ffmpeg: string, filter: string): Promise<boolean> {
  const { stdout } = await execFileAsync(ffmpeg, ['-hide_banner', '-filters'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  return new RegExp(`\\s${filter}\\s`).test(stdout);
}

/** Refuses a burn-in this ffmpeg cannot draw, before the run starts. */
async function checkBurnInFilters(kind: BurnIn['kind']): Promise<void> {
  const ffmpeg = FFmpegManager.getFFmpegPath();
  if (!ffmpeg) throw new Error('FFmpeg is not available to draw the subtitles.');
  const filter = kind === 'text' ? 'subtitles' : 'overlay';
  if (!await ffmpegHasFilter(ffmpeg, filter)) {
    throw new Error(kind === 'text'
      ? 'This FFmpeg cannot draw text subtitles: it was built without libass. Install an FFmpeg with libass, or set the subtitle track to Keep instead of Burn in.'
      : `This FFmpeg has no ${filter} filter, so it cannot draw picture subtitles. Set the subtitle track to Keep instead of Burn in.`);
  }
}

/**
 * The track a run draws into the picture, ready to draw: a text track
 * extracted beside the script, or where a picture track's stream is. Null
 * when no enabled track asks to be burned in.
 */
async function prepareBurnIn(
  scriptPath: string,
  ffmpegConfig: FFmpegConfig,
  sourceProbe: VideoProbe,
  sourcePath: string,
  log: (line: string) => void,
): Promise<BurnIn | null> {
  const lane = runSubtitleLanes(ffmpegConfig, sourceProbe).find(candidate => candidate.burnIn);
  if (!lane) return null;
  const external = lane.origin === 'external' && lane.external ? lane.external.path : null;
  const codec = laneCodec(lane);
  const name = lane.title || lane.language || 'subtitles';
  if (isTextSubtitle(codec)) {
    await checkBurnInFilters('text');
    const format = subtitleExtractFormat(codec);
    const file = burnInPathFor(scriptPath, format);
    await fs.writeFile(file, await extractSubtitle(external ?? sourcePath, laneStream(lane), format), 'utf-8');
    log(`Burning in subtitles "${name}" (${codec ?? 'text'})`);
    const fontsDir = isStyledSubtitleCodec(codec) ? await writeBurnInFonts(external ?? sourcePath, scriptPath, log) : undefined;
    return { kind: 'text', file, delayMs: lane.delayMs, ...(fontsDir ? { fontsDir } : {}) };
  }
  await checkBurnInFilters('picture');
  log(`Burning in subtitles "${name}" (${codec ?? 'picture'}), scaled to the output`);
  return { kind: 'picture', path: external ?? sourcePath, ordinal: laneStream(lane), delayMs: lane.delayMs };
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
): Promise<{ tracks: TimelineAudio; burnIn: BurnIn | null }> {
  const edlPath = timelineEdlPathFor(scriptPath);
  const edl = parseTimelineEdl(await fs.readFile(edlPath, 'utf-8').catch(() => ''));
  if (!edl) {
    throw new Error('The timeline could not be read back from the script, so its audio cannot be cut. If the VapourSynth template was customised, restore the stock one.');
  }
  const probes: Array<{ path: string; streams: VideoProbe['streams'] }> = [{ path: sourcePath, streams: sourceProbe.streams }];
  const findProbe = (candidate: string): VideoProbe['streams'] | undefined =>
    probes.find(entry => samePath(entry.path, candidate))?.streams;
  for (const cut of edl.items) {
    if (cut.path !== null && !findProbe(cut.path)) probes.push({ path: cut.path, streams: (await probeVideo(cut.path)).streams });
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
  // An added audio file is read from its own start, which the graph's trims count from.
  for (const lane of audio) {
    const file = lane.origin === 'external' && lane.external ? lane.external.path : null;
    if (file && !findProbe(file)) probes.push({ path: file, streams: (await probeVideo(file)).streams });
  }

  const subtitles: CutSubtitle[] = [];
  let burnIn: BurnIn | null = null;
  for (const lane of runSubtitleLanes(ffmpegConfig, sourceProbe)) {
    const external = lane.origin === 'external' && lane.external ? lane.external.path : null;
    const codec = laneCodec(lane);
    const name = lane.title || lane.language || `subtitle ${subtitles.length + 1}`;
    if (!isTextSubtitle(codec)) {
      log(`Timeline: subtitles "${name}" are pictures (${codec ?? 'unknown'}), which cannot be cut with the edit yet, so they are left out${lane.burnIn ? ' and not burned in' : ''}`);
      continue;
    }
    const format = subtitleExtractFormat(codec);
    const text = await extractSubtitle(external ?? sourcePath, laneStream(lane), format);
    // An added file is timed against the loaded video, so it is cut as that
    // video is. The delay is applied here, before the cut, so a cue lands in
    // the stretch its delayed moment falls in (as the audio's delay does).
    const cut = retimeSubtitles(text, format, edl, sourcePath, subtitleCueShift(streams?.startTime, lane.delayMs));
    if (lane.burnIn) {
      await checkBurnInFilters('text');
      const file = burnInPathFor(scriptPath, format);
      await fs.writeFile(file, cut, 'utf-8');
      log(`Timeline: burning in subtitles "${name}", cut with the edit`);
      const fontsDir = isStyledSubtitleCodec(codec) ? await writeBurnInFonts(external ?? sourcePath, scriptPath, log) : undefined;
      // The cut file already carries the delay.
      burnIn = { kind: 'text', file, delayMs: 0, ...(fontsDir ? { fontsDir } : {}) };
      continue;
    }
    const file = cutSubtitlePathFor(scriptPath, subtitles.length, format);
    await fs.writeFile(file, cut, 'utf-8');
    subtitles.push({ file, lane, ...(isStyledSubtitleCodec(codec) ? { fontsFrom: external ?? sourcePath } : {}) });
  }

  const tracks = timelineTracksFor({
    edl,
    sourceOf: cutPath => {
      const probe = findProbe(cutPath);
      return probe ? { hasAudio: probe.hasAudio, audioStreams: probe.audioStreams, formatStart: probe.startTime } : undefined;
    },
    audio,
    subtitles,
    fallback: videoArgs.includes('-an') ? null : timelineAudioEncoding(outputPath, ffmpegConfig.simpleAudioDefaults),
    outputPath,
  });
  // The stretches are read inside the graph (timelineTracks.ts), by amovie.
  const ffmpeg = FFmpegManager.getFFmpegPath();
  if (ffmpeg && tracks.filterComplex.includes('amovie=') && !await ffmpegHasFilter(ffmpeg, 'amovie')) {
    throw new Error('This FFmpeg has no amovie filter, which a timeline needs to cut its audio. Install a full FFmpeg build, or turn the audio off for this run.');
  }
  return { tracks, burnIn };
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

      // A CPU AV1 encode is always 10-bit 4:2:0, whatever the script hands it.
      const pixelFormat = encodedPixelFormat(info.pixelFormat, ffmpegConfig.videoArgs ?? []);

      return {
        resolution: info.resolution,
        fps: info.fps,
        pixelFormat,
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
      if (!benchmarkMode && outputPath) {
        authorizePath('video-playback', outputPath);
      }
      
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
      // The models the steps load; the selected model handed in can be an
      // engine the steps were switched away from.
      const stepModels = modelsInSteps(filters);
      if (isUpscaling && (stepModels.length > 0 || modelPath)) {
        for (const model of stepModels.length > 0 ? stepModels : [modelPath]) qlog(`Model: ${model}`);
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
        if (!benchmarkMode) {
          // An added track file that was moved or deleted: say which, before indexing.
          const trackConfig = await FFmpegSettingsManager.loadFFmpegConfig(configManager);
          const videoArgs = trackConfig.videoArgs ?? [];
          // Only plain local files go to FFmpeg: no URL, protocol or device.
          const dropped = { audio: videoArgs.includes('-an'), subtitle: videoArgs.includes('-sn') };
          const isRegularFile = (file: string) => { try { return fs.statSync(file).isFile(); } catch { return false; } };
          const unusable = unusableExternalTracks(trackConfig.externalTracks, file => fs.existsSync(file), isRegularFile, dropped);
          if (unusable.length > 0) throw new Error(unusableExternalTrackMessage(unusable));
          const missing = missingExternalTracks(trackConfig.externalTracks, file => fs.existsSync(file), dropped);
          if (missing.length > 0) throw new Error(missingExternalTrackMessage(missing));
        }

        // Generate VapourSynth script
        qlog('Generating VapourSynth script');
        
        const config = buildScriptConfig({ videoPath, defaultBackend, filters, numStreams, segment, timeline });

        if (isUpscaling) {
          for (const model of stepModels.length > 0 ? stepModels : modelPath ? [modelPath] : []) {
            qlog(`Model type: ${configManager.getModelType(model)}`);
          }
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

        // A container that cannot hold what is asked of it (AV1, FLAC or Opus
        // in MOV) fails at FFmpeg's first write: say so before processing.
        if (!benchmarkMode) {
          const outputConfig = await FFmpegSettingsManager.loadFFmpegConfig(configManager);
          const outputArgs = outputConfig.videoArgs ?? [];
          const lanes = outputArgs.includes('-an') ? [] : resolveAudioTrackPlan({
            sourceTracks: sourceProbe.display.tracks,
            sourceCount: sourceProbe.streams?.audioStreams,
            audioTracks: outputConfig.audioTracks,
            audioTrackRules: outputConfig.audioTrackRules,
            externalTracks: outputConfig.externalTracks,
            audioTrackOrder: outputConfig.audioTrackOrder,
            defaults: { mode: outputConfig.encodingMode ?? 'simple', ...outputConfig.simpleAudioDefaults },
          });
          const problems = outputContainerProblems({
            output: outputPath,
            videoEncoder: videoEncoderOf(outputArgs),
            audioCodecs: writtenAudioCodecs(lanes, timeline ? { outputPath, fallback: timelineAudioEncoding(outputPath, outputConfig.simpleAudioDefaults) } : null),
          });
          if (problems.length > 0) throw new Error(problems.join(' '));
        }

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
        let burnIn: BurnIn | null = null;
        if (timeline && !outputInfo.error && !benchmarkMode) {
          ({ tracks: timelineAudio, burnIn } = await planTimelineTracks(scriptPath, outputPath, sourceProbe, videoPath, qlog));
          const audioTracks = timelineAudio.maps.filter(map => map.startsWith('[')).length;
          qlog(`Timeline tracks: ${audioTracks} audio and ${timelineAudio.maps.length - audioTracks} subtitle track(s), cut with the edit`);
        }

        if (!timeline && !outputInfo.error && !benchmarkMode) {
          burnIn = await prepareBurnIn(scriptPath, await FFmpegSettingsManager.loadFFmpegConfig(configManager), sourceProbe, videoPath, qlog);
        }

        qlog('Starting execution');
        await executor.execute(scriptPath, outputPath, videoPath, { source: sourceProbe.streams, sourceTracks: sourceProbe.display.tracks, output: outputInfo, timelineAudio, burnIn, backends: backendLabelsInUse(defaultBackend, filters, HOST) }, segment?.enabled && !timeline ? segment : undefined, fps, benchmarkMode);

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
