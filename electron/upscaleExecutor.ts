import { sendEvent } from './ipc/send';
import { FpsEstimator, JpegFrameSplitter } from './pipelineMonitor';
import { MatroskaPipe } from './matroskaPipe';
import { FFmpegProgress, vspipeProgress } from './ffmpegProgress';
import { isPreviewEnabled } from './previewSettings';
// electron/upscaleExecutor.ts
import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';
import * as fs from 'fs-extra';
import { BrowserWindow } from 'electron';
import { logger } from './logger';
import type { UpscaleProgress } from './ipc/types';
export type { UpscaleProgress } from './ipc/types';
import { PATHS } from './constants';
import { setupVSEnvironment, pollGpuStats, GpuStats } from './utils';
import { FFmpegManager } from './ffmpegManager';
import { ErrorMessageHandler, ReportedRunError } from './errorMessageHandler';
import { describeNativeExitCode } from './nativeExitCodes';
import { cleanConsoleText } from './vapourSynthErrorFormatter';
import type { VideoMetadata } from './videoMetadataExtractor';
import type { ContainerTrack } from './mediaTracks';
import { VapourSynthInfoExtractor, OutputInfo } from './vapourSynthInfoExtractor';
import { FFmpegSettingsManager, FFmpegConfig } from './ffmpegSettingsManager';
import { configManager } from './configManager';
import { createEngineBuildTracker, type EngineBuildStatus } from './engineBuildProtocol';
import { createApi3UseWatcher } from './api3UseWarning';
import { createWorkloadSpawnOptions, terminateProcessTree } from './processLifecycle';
import type { BurnIn } from './subtitleBurnIn';
import { buildPipeFFmpegArgs, movflagsFor, timelineFilterGraph, vspipeArgs, type PipeArgsInput } from './ffmpegPipeArgs';
import { filterScriptOption, filterScriptPathFor } from './filterScript';
import { audioTrimFor, parseTimecodesV2, timecodesPathFor, type AudioTrim } from './sourceTiming';
import type { TimelineAudio } from './timelinePlan';

export interface SegmentSelection {
  enabled: boolean;
  startFrame: number;
  endFrame: number; // -1 means end of video
}

/** Per-job probe results execute() runs from. */
export interface RunProbes {
  /** Stream layout from the source's ffmpeg probe; null when ffmpeg could not read it. */
  source: VideoMetadata | null;
  /** Parsed audio/subtitle container tracks from ffprobe/ffmpeg. */
  sourceTracks?: ContainerTrack[];
  /** The script's output clip, from getOutputInfo(). */
  output: OutputInfo;
  /**
   * Set for a timeline run: its audio, cut and joined from the sources on it,
   * or null when it has none. The source's own tracks are then not mapped.
   */
  timelineAudio?: TimelineAudio | null;
  /** A subtitle track drawn into the picture (subtitleBurnIn.ts). */
  burnIn?: BurnIn | null;
  /** The inference backends the chain runs on, named when a plugin crash is explained (nativeExitCodes.ts). */
  backends?: string[];
}

export class UpscaleExecutor {
  private mainWindow: BrowserWindow | null;
  private vspipePath: string;
  private pythonPath: string;
  private vsPath: string;
  private process: ChildProcess | null = null;
  private ffmpegProcess: ChildProcess | null = null;
  /** RunProbes.backends of the run in progress. */
  private runBackends: string[] = [];
  private vsInfoExtractor: VapourSynthInfoExtractor;
  private isCanceling: boolean = false;
  /** Aborted by cancel() and kill(); unlike isCanceling it is never reset. */
  private readonly stopController = new AbortController();
  /**
   * Processes this executor stopped itself (cancel, kill, a new run replacing
   * this one). Their exit is not an error: on Windows a terminated process
   * exits with code 1, and kill() had already cleared isCanceling by the time
   * that close event arrived, so a stopped run reported a "VapourSynth Error"
   * made of whatever it had printed - API3 notices - over the run replacing it.
   */
  private stoppedByApp = new WeakSet<ChildProcess>();
  private gpuPollInterval: ReturnType<typeof setInterval> | null = null;
  private latestGpuStats: GpuStats | null = null;
  private runStartedAt = 0;
  private videoPipe: MatroskaPipe | null = null;
  onDiagnostic?: (message: string) => void;
  private diagnostic(message: string): void { logger.upscale(message); this.onDiagnostic?.(message); }
  private gpuSamples = 0;
  private gpuSum = 0;
  private gpuPeak = 0;

  /**
   * Optional extra sink for engine-build status (queue item logs). The renderer
   * banner is fed unconditionally over IPC; this is for callers that also want
   * builds recorded per queue item.
   */
  onEngineBuildStatus?: (status: EngineBuildStatus) => void;

  constructor(vspipePath: string, pythonPath: string, mainWindow: BrowserWindow | null = null) {
    this.vspipePath = vspipePath;
    this.pythonPath = pythonPath;
    this.mainWindow = mainWindow;
    this.vsPath = path.dirname(vspipePath);
    this.vsInfoExtractor = new VapourSynthInfoExtractor(vspipePath, pythonPath, this.vsPath);
    // Graph evaluation (vspipe -i) is where runtime engine builds happen, so the
    // info extractor's stderr feeds the same banner the main run does
    this.vsInfoExtractor.onBuildStatus = status => this.sendEngineBuildStatus(status);

    logger.upscale(`Initialized UpscaleExecutor`);
    logger.upscale(`VSPipe: ${this.vspipePath}`);
    logger.upscale(`Python: ${this.pythonPath}`);
    logger.upscale(`Plugins: ${PATHS.PLUGINS}`);
  }


  private sendProgress(progress: UpscaleProgress) {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      sendEvent(this.mainWindow, 'onUpscaleProgress', progress);

      // Update Windows taskbar progress bar
      if (progress.type === 'progress') {
        this.mainWindow.setProgressBar(progress.percentage / 100);
      } else if (progress.type === 'complete' || progress.type === 'error') {
        this.mainWindow.setProgressBar(-1);
      }
    }
  }

  /**
   * Forwards a `[vk-build]` status to the renderer's build banner. Sent on every
   * process close/error/cancel path with `idle` so a banner can never stick.
   */
  private sendEngineBuildStatus(status: EngineBuildStatus) {
    sendEvent(this.mainWindow, 'onEngineBuildProgress', status);
    this.onEngineBuildStatus?.(status);
  }

  private startGpuPolling() {
    this.stopGpuPolling();
    this.gpuPollInterval = setInterval(async () => {
      const stats = await pollGpuStats();
      if (stats) {
        this.latestGpuStats = stats;
        this.gpuSamples++;
        this.gpuSum += stats.gpuUtilization;
        this.gpuPeak = Math.max(this.gpuPeak, stats.gpuMemoryUsed);
      }
    }, 2000);
  }

  private stopGpuPolling() {
    if (this.gpuPollInterval) {
      clearInterval(this.gpuPollInterval);
      this.gpuPollInterval = null;
    }
  }

  /**
   * Evaluates the script once with `vspipe -i`. cancel() and kill() stop it,
   * and execute() then refuses to start.
   */
  async getOutputInfo(scriptPath: string, onProgress?: (percentage: number) => void): Promise<OutputInfo> {
    return this.vsInfoExtractor.getOutputInfo(scriptPath, onProgress);
  }

  /** Aborted by cancel() and kill(), for work run outside execute() (a profile run). */
  get stopSignal(): AbortSignal {
    return this.stopController.signal;
  }

  /** True once cancel() or kill() has been called; the executor never runs again. */
  get isStopped(): boolean {
    return this.stopController.signal.aborted;
  }

  private throwIfStopped(): void {
    if (this.isStopped) {
      logger.upscale('Upscale was stopped before vspipe and ffmpeg started');
      throw new Error('Canceled');
    }
  }

  /**
   * Runs vspipe into ffmpeg. `probes` are the results of the source's ffmpeg
   * probe and of getOutputInfo() on this script, which the caller runs once
   * for the whole job.
   */
  async execute(scriptPath: string, outputPath: string, inputPath: string, probes: RunProbes, segment?: SegmentSelection, fps?: number, benchmarkMode: boolean = false): Promise<void> {
    // A stop during the caller's graph probe surfaces as a failed probe, so
    // the stop is checked first.
    this.throwIfStopped();
    this.runStartedAt = Date.now();
    const outputInfo = probes.output;
    this.runBackends = probes.backends ?? [];
    this.diagnostic('[pipeline-settings] ' + JSON.stringify({ output: outputInfo.resolution, pixelFormat: outputInfo.pixelFormat,
      requests: 'automatic', preview: isPreviewEnabled(),
      previewHeight: configManager.getPipelineSettings?.().previewHeight ?? 720, previewFps: configManager.getPipelineSettings?.().previewFps ?? 1 }));
    const totalFrames = outputInfo.frames;
    this.logExecutionStart(scriptPath, inputPath, outputPath, totalFrames);
    if (benchmarkMode) {
      logger.upscale('BENCHMARK MODE: Output will be discarded, measuring processing speed only');
    }

    await this.validateFiles(scriptPath, inputPath);
    await this.validateExecutables();

    if (outputInfo.error) {
      // A model that fails to start (DirectML refusing it, say) fails here,
      // while the script is evaluated, so the probe's error gets the same
      // plain sentence a failed render gets.
      // A plugin crash is explained by its exit code, with the backends named.
      const actualError = describeNativeExitCode(outputInfo.exitCode, this.runBackends)
        ?? ErrorMessageHandler.extractErrorMessage(outputInfo.error);
      const errorMsg = ErrorMessageHandler.formatUserErrorMessage('VapourSynth Error', actualError);
      logger.errorWithDialog('VapourSynth Error', errorMsg);
      throw new Error(errorMsg);
    }
    if (!probes.source) {
      const errorMsg = 'Failed to get video metadata: ffmpeg could not read the source';
      logger.errorWithDialog('Upscale Error', errorMsg);
      throw new Error(errorMsg);
    }
    const metadata = probes.source;

    await this.logScriptContent(scriptPath);

    const env = this.setupEnvironment();

    const ffmpegArgs = await this.buildFFmpegArgs(scriptPath, inputPath, outputPath, metadata, probes.sourceTracks, outputInfo, segment, fps, benchmarkMode, probes.timelineAudio, probes.burnIn);

    // Nothing is awaited from here until both processes are tracked, so a stop
    // either lands before this check or finds them in this.process and
    // this.ffmpegProcess.
    this.throwIfStopped();

    return new Promise<void>((resolve, reject) => {
      const vspipe = this.spawnVspipe(scriptPath, env);
      this.process = vspipe;
      let ffmpeg: ChildProcess;
      try {
        ffmpeg = this.spawnFFmpeg(ffmpegArgs, path.dirname(scriptPath));
      } catch (error) {
        this.stoppedByApp.add(vspipe);
        terminateProcessTree(vspipe);
        this.process = null;
        reject(error);
        return;
      }
      this.ffmpegProcess = ffmpeg;

      const videoPipe = this.setupProcessPiping(vspipe, ffmpeg);
      this.videoPipe = videoPipe;
      this.setupProcessMonitoring(vspipe, ffmpeg, totalFrames, outputPath, resolve, reject, benchmarkMode, videoPipe);
    });
  }

  private logExecutionStart(scriptPath: string, inputPath: string, outputPath: string, totalFrames: number) {
    logger.separator();
    logger.upscale('Starting upscale execution');
    logger.upscale(`Script: ${scriptPath}`);
    logger.upscale(`Input: ${inputPath}`);
    logger.upscale(`Output: ${outputPath}`);
    logger.upscale(`Total frames: ${totalFrames}`);
  }

  private async validateFiles(scriptPath: string, inputPath: string) {
    // Validate script exists
    if (!await fs.pathExists(scriptPath)) {
      const error = `Script file not found: ${scriptPath}`;
      logger.errorWithDialog('Upscale Error', error);
      throw new Error(error);
    }

    // Validate input exists
    if (!await fs.pathExists(inputPath)) {
      const error = `Input file not found: ${inputPath}`;
      logger.errorWithDialog('Upscale Error', error);
      throw new Error(error);
    }

  }

  private async logScriptContent(scriptPath: string) {
    logger.upscale('=== VapourSynth Script Content ===');
    const scriptContent = await fs.readFile(scriptPath, 'utf-8');
    logger.upscale(scriptContent);
    logger.upscale('=== End Script Content ===');
  }

  private setupEnvironment() {
    const env = setupVSEnvironment(this.pythonPath);

    // Log environment for debugging
    logger.upscale('=== VapourSynth Environment ===');
    logger.upscale(`vspipe path: ${this.vspipePath}`);
    logger.upscale(`Python path: ${this.pythonPath}`);
    logger.upscale(`VS path: ${this.vsPath}`);
    logger.upscale(`Plugins path: ${PATHS.PLUGINS}`);
    logger.upscale(`VS_PLUGINS_PATH: ${env['VS_PLUGINS_PATH']}`);
    logger.upscale(`PYTHONHOME: ${env['PYTHONHOME']}`);
    logger.upscale(`PYTHONPATH: ${env['PYTHONPATH']}`);
    logger.upscale(`Working directory: ${this.vsPath}`);
    logger.upscale('=== End Environment ===');

    return env;
  }

  private async validateExecutables() {
    // Check if vspipe exists
    if (!await fs.pathExists(this.vspipePath)) {
      const error = `vspipe not found at: ${this.vspipePath}`;
      logger.errorWithDialog('Upscale Error', error);
      throw new Error(error);
    }

    // Check if embedded Python exists
    if (!await fs.pathExists(this.pythonPath)) {
      const error = `Embedded Python not found at: ${this.pythonPath}`;
      logger.errorWithDialog('Upscale Error', error);
      throw new Error(error);
    }
    
    // Check if ffmpeg exists
    const ffmpegPath = FFmpegManager.getFFmpegPath();
    if (!ffmpegPath || !(await FFmpegManager.isInstalled())) {
      const error = FFmpegManager.getMissingMessage();
      logger.errorWithDialog('Upscale Error', error);
      throw new Error(error);
    }
  }

  private spawnVspipe(scriptPath: string, env: NodeJS.ProcessEnv) {
    logger.upscale('Spawning vspipe process');
    return spawn(this.vspipePath, vspipeArgs(scriptPath), createWorkloadSpawnOptions({
      stdio: ['ignore', 'pipe', 'pipe'],
      env: env,
      cwd: this.vsPath
    }));
  }

  /**
   * The trim that lines the source's audio up with the output video, from the
   * frame timestamps BestSource wrote beside the script. Without them it falls
   * back to frame / fps, which drifts on a variable frame rate source.
   */
  private async resolveAudioTrim(scriptPath: string, metadata: VideoMetadata, segment?: SegmentSelection, fps?: number): Promise<AudioTrim> {
    const timecodesPath = timecodesPathFor(scriptPath);
    let frameTimes: number[] = [];
    try {
      frameTimes = parseTimecodesV2(await fs.readFile(timecodesPath, 'utf-8'));
    } catch {
      frameTimes = [];
    }
    if (frameTimes.length === 0) {
      logger.warn(`No source timecodes at ${timecodesPath}; audio is trimmed by frame number and frame rate`);
    }
    const trim = audioTrimFor(frameTimes, metadata.startTime, segment, fps);
    if (trim.start !== null || trim.duration !== null) {
      logger.upscale(`Audio trimming${trim.exact ? ' (source timestamps)' : ''}: start=${(trim.start ?? 0).toFixed(6)}s, ${trim.duration !== null ? `duration=${trim.duration.toFixed(6)}s` : 'to end'}`);
    }
    return trim;
  }

  private async buildFFmpegArgs(scriptPath: string, inputPath: string, outputPath: string, metadata: VideoMetadata, sourceTracks: ContainerTrack[] | undefined, outputInfo: OutputInfo, segment?: SegmentSelection, fps?: number, benchmarkMode: boolean = false, timelineAudio?: TimelineAudio | null, burnIn?: BurnIn | null): Promise<string[]> {
    if (outputInfo.variableFrameRate) {
      logger.upscale('Output has a variable frame rate; every frame keeps its source timestamp');
    }
    if (benchmarkMode) {
      logger.upscale('Building FFmpeg command for BENCHMARK MODE (null output)');
      return buildPipeFFmpegArgs({
        inputPath, outputPath, metadata, sourceTracks, outputInfo, ffmpegConfig: {},
        audioTrim: { start: null, duration: null, exact: false }, benchmarkMode: true,
      });
    }

    logger.upscale('Building FFmpeg command with metadata passthrough and preview output');
    const ffmpegConfig = await FFmpegSettingsManager.loadFFmpegConfig(configManager);
    if (timelineAudio !== undefined) {
      logger.upscale(timelineAudio ? 'Timeline run: audio is cut and joined from the clips' : 'Timeline run: no audio');
      const input: PipeArgsInput = {
        inputPath, outputPath, metadata, sourceTracks, outputInfo, ffmpegConfig, timelineAudio, burnIn,
        audioTrim: { start: null, duration: null, exact: false },
        previewEnabled: isPreviewEnabled(), previewHeight: configManager.getPipelineSettings?.().previewHeight, previewFps: configManager.getPipelineSettings?.().previewFps,
      };
      // The graph grows with the edit, so it goes to ffmpeg as a file beside
      // the script (named bare: ffmpeg runs in the script's folder).
      const graph = timelineFilterGraph(input);
      const ffmpegPath = FFmpegManager.getFFmpegPath();
      if (graph && ffmpegPath) {
        const file = filterScriptPathFor(scriptPath);
        await fs.writeFile(file, graph, 'utf-8');
        const option = await filterScriptOption(ffmpegPath, scriptPath);
        // Logged in full, as it was when it was part of the command: the file goes with the script.
        logger.upscale(`Timeline filter graph (${graph.length} characters, read with ${option} from ${file}): ${graph}`);
        input.filterScript = { option, file: path.basename(file) };
      }
      return buildPipeFFmpegArgs(input);
    }
    const audioTrim = await this.resolveAudioTrim(scriptPath, metadata, segment, fps);
    if (metadata.hasAudio) logger.upscale(`Mapping ${metadata.audioStreams} audio stream(s)`);
    if (metadata.hasSubtitles) logger.upscale(`Mapping ${metadata.subtitleStreams} subtitle stream(s)`);
    if (ffmpegConfig.preserveAspectRatio && metadata.dar) logger.upscale(`Setting DAR: ${metadata.dar}`);
    if (ffmpegConfig.copyMetadata) logger.upscale('Copying metadata from input');
    const movflags = movflagsFor(outputPath, ffmpegConfig);
    if (movflags.length > 0) logger.upscale(`Adding movflags: ${movflags.join(',')}`);
    if (burnIn) logger.upscale(`Drawing subtitles into the picture (${burnIn.kind})`);
    return buildPipeFFmpegArgs({ inputPath, outputPath, metadata, sourceTracks, outputInfo, ffmpegConfig, audioTrim, burnIn, previewEnabled: isPreviewEnabled(), previewHeight: configManager.getPipelineSettings?.().previewHeight, previewFps: configManager.getPipelineSettings?.().previewFps });
  }

  /**
   * `cwd` is the script's folder, where a burn-in's subtitle file is: the
   * graph names it bare, so no path has to survive filter escaping.
   */
  private spawnFFmpeg(ffmpegArgs: string[], cwd: string) {
    const ffmpegPath = FFmpegManager.getFFmpegPath();
    if (!ffmpegPath) {
      throw new Error('FFmpeg path not found');
    }
    logger.upscale(`FFmpeg command: ${ffmpegPath} ${ffmpegArgs.join(' ')}`);

    // Single FFmpeg process for both encoding and preview
    logger.upscale('Spawning single ffmpeg process for encoding and preview');
    return spawn(ffmpegPath, ffmpegArgs, createWorkloadSpawnOptions({
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd,
    }));
  }

  private setupProcessPiping(vspipe: ChildProcess, ffmpeg: ChildProcess): MatroskaPipe | null {
    // Set binary encoding and add error handler
    if (ffmpeg.stdin) {
      ffmpeg.stdin.setDefaultEncoding('binary');
      ffmpeg.stdin.on('error', (err) => {
        // Suppress expected errors during cancellation
        if (!this.isCanceling) {
          logger.error('FFmpeg stdin error:', err);
        }
      });
    }

    // Pipe vspipe output directly to ffmpeg
    if (vspipe.stdout && ffmpeg.stdin) {
      const videoPipe = new MatroskaPipe();
      vspipe.stdout.pipe(videoPipe).pipe(ffmpeg.stdin);
      
      vspipe.stdout.on('error', (error) => {
        logger.error('vspipe stdout error:', error);
      });
      return videoPipe;
    }
    return null;
  }

  private setupProcessMonitoring(
    vspipe: ChildProcess,
    ffmpeg: ChildProcess,
    totalFrames: number,
    outputPath: string,
    resolve: () => void,
    reject: (reason?: any) => void,
    benchmarkMode: boolean = false,
    videoPipe: MatroskaPipe | null = null,
  ) {
    // Start GPU stats polling
    this.startGpuPolling();

    let pendingHeaderError: Error | null = null;
    let pipeErrorTimer: ReturnType<typeof setTimeout> | undefined;
    let currentFrame = 0;
    let hasFrameCount = false;
    let producedFrames: number | null = null;
    let producerSeconds: number | null = null;
    let ffmpegClosed = false;
    let currentFPS = 0;
    const fpsEstimator = new FpsEstimator();
    let vspipeStderrBuffer = '';
    let ffmpegStderrBuffer = '';
    // Engine builds normally happen during the earlier graph evaluation, but a
    // filter can defer one to the first frame — track this stderr stream too
    const buildTracker = createEngineBuildTracker(status => this.sendEngineBuildStatus(status));
    // Bridged API 3 plugins may misbehave, so the user hears when one is used.
    const api3Uses = createApi3UseWatcher(use => this.sendProgress({
      type: 'warning',
      currentFrame,
      totalFrames,
      fps: currentFPS,
      percentage: totalFrames > 0 ? Math.round((currentFrame / totalFrames) * 100) : 0,
      message: '',
      api3Plugins: [use],
    }));
    const MAX_STDERR_BUFFER_SIZE = 1024 * 1024; // 1MB max per stderr buffer
    const previewFrames = new JpegFrameSplitter();
    let lastPreviewSentTime = 0;
    const MIN_PREVIEW_INTERVAL_MS = 750; // Throttle to ~1.3 previews per second to reduce GUI blocking
    let isProcessingPreview = false; // Prevent concurrent preview processing

    // Capture preview frames from ffmpeg stdout
    if (ffmpeg.stdout) {
      ffmpeg.stdout.on('data', (data: Buffer) => {
        if (!isPreviewEnabled()) { previewFrames.clear(); return; }
        const before = previewFrames.bufferedBytes;
        const { frames, overflowed } = previewFrames.push(data);
        if (overflowed) {
          logger.warn(`Preview buffer overflow (${before} bytes), dropping frames`);
          return;
        }
        for (const jpegFrame of frames) {
          // Throttle preview sending to prevent overwhelming the renderer
          const now = Date.now();
          if (now - lastPreviewSentTime < MIN_PREVIEW_INTERVAL_MS || isProcessingPreview) continue;
          lastPreviewSentTime = now;
          isProcessingPreview = true;
          const frameInfo = { currentFrame, totalFrames, fps: currentFPS };

          // Use setImmediate to defer base64 encoding and IPC send,
          // preventing GUI blocking during video processing
          setImmediate(() => {
            if (!isPreviewEnabled()) { isProcessingPreview = false; return; }
            this.sendProgress({
              type: 'preview-frame',
              currentFrame: frameInfo.currentFrame,
              totalFrames: frameInfo.totalFrames,
              fps: frameInfo.fps,
              percentage: frameInfo.totalFrames > 0 ? Math.round((frameInfo.currentFrame / frameInfo.totalFrames) * 100) : 0,
              message: '',
              previewFrame: jpegFrame.toString('base64'),
            });
            isProcessingPreview = false;
          });
        }
      });
    }

    // Monitor vspipe stderr
    if (vspipe.stderr) {
      vspipe.stderr.on('data', (data: Buffer) => {
        // ONNX Runtime writes UTF-16 on Windows, a NUL after every character,
        // and colours its warnings.
        const counted = vspipeProgress(cleanConsoleText(data.toString()));
        if (counted.frame !== null && counted.frame > madeFrames) { madeFrames = counted.frame; report(); }
        const output = counted.rest;
        if (!output.trim()) return;
        // The error is at the end, so the buffer keeps the newest output.
        vspipeStderrBuffer = (vspipeStderrBuffer + output).slice(-MAX_STDERR_BUFFER_SIZE);
        buildTracker.push(output);
        api3Uses.push(output);
        logger.info(`[vspipe stderr] ${output.trim()}`);
      });
    }

    // The encoder holds back dozens of frames before writing any, so with a
    // slow model its count sits at 0 for a long time. vspipe's own count of
    // the frames it has made keeps the bar moving; the larger of the two wins.
    let encodedFrames = 0;
    let encoderFps = 0;
    let madeFrames = 0;
    const report = () => {
          currentFrame = Math.max(encodedFrames, madeFrames);
          const seconds = (Date.now() - this.runStartedAt) / 1000;
          currentFPS = encoderFps > 0 ? encoderFps : (madeFrames > 0 && seconds > 0 ? Math.round(madeFrames / seconds * 10) / 10 : 0);
          if (this.isStopped) return;

          const percentage = totalFrames > 0 ? Math.round((currentFrame / totalFrames) * 100) : 0;
          const eta = fpsEstimator.update(currentFrame, currentFPS, totalFrames);

          // Log progress every 100 frames
          if (currentFrame % 100 === 0) {
            logger.upscale(`Progress: frame ${currentFrame}/${totalFrames} (${percentage}%) @ ${currentFPS.toFixed(1)} fps${eta !== null ? ` ETA: ${eta}s` : ''}`);
          }

          this.sendProgress({
            type: 'progress',
            currentFrame,
            totalFrames,
            fps: currentFPS,
            percentage,
            message: this.isCanceling ? 'Stopping processing' : `Processing frame ${currentFrame}${totalFrames > 0 ? `/${totalFrames}` : ''}`,
            isStopping: this.isCanceling,
            eta,
            ...this.latestGpuStats
          });
    };
    const progress = new FFmpegProgress(({ frame, fps }) => {
          encodedFrames = frame;
          encoderFps = fps;
          hasFrameCount = true;
          if (firstProgress && !this.isStopped) { firstProgress = false; logger.upscale(`[pipeline] First encoded progress: ${Date.now() - this.runStartedAt} ms`); }
          report();
    });
    ffmpeg.stderr?.on('data', (data: Buffer) => {
      const output = data.toString();
      ffmpegStderrBuffer = (ffmpegStderrBuffer + output).slice(-MAX_STDERR_BUFFER_SIZE);
      logger.debug(`[ffmpeg stderr] ${output.trim()}`);
      // Final blocks may arrive after cancel while FFmpeg flushes its output.
      progress.push(output);
    });

    // The first failure is the one reported; the other process stopping
    // because of it is not a second error.
    let firstProgress = true;
    let failed = false;
    const fail = (title: string, errorMsg: string) => {
      if (this.isStopped) { stopped(); return; }
      if (failed) return;
      if (pipeErrorTimer) clearTimeout(pipeErrorTimer);
      failed = true;
      summary('failed');
      logger.errorWithDialog(title, errorMsg);
      this.sendProgress({
        type: 'error',
        currentFrame: 0,
        totalFrames: 0,
        fps: 0,
        percentage: 0,
        message: errorMsg
      });
      reject(new ReportedRunError(errorMsg));
    };

    let vspipeSucceeded = false;
    let ffmpegSucceeded = false;
    let completed = false;
    const summary = (status: 'completed' | 'cancelled' | 'failed') => {
      const elapsed = Date.now() - this.runStartedAt;
      const encoded = hasFrameCount ? currentFrame : null;
      const record = { status, plannedFrames: totalFrames, encodedFrames: encoded, producedFrames, elapsedMs: elapsed,
        averagePipelineFps: encoded !== null && elapsed > 0 ? encoded * 1000 / elapsed : null,
        producerSeconds, producerFps: producedFrames !== null && producerSeconds ? producedFrames / producerSeconds : null,
        producerTimingIncludesDownstreamBackpressure: true, gpuSamples: this.gpuSamples,
        gpuSamplingScope: 'first NVIDIA GPU, device-wide',
        gpuAverageUtilization: this.gpuSamples ? this.gpuSum / this.gpuSamples : null, gpuPeakMemoryMiB: this.gpuSamples ? this.gpuPeak : null };
      this.diagnostic('[pipeline-summary] ' + JSON.stringify(record));
    };
    const stopped = () => {
      if (completed || failed || !ffmpegClosed) return;
      completed = true;
      summary('cancelled');
      this.diagnostic('Processing cancelled; a partial output may have been saved.');
      reject(new Error('Processing was stopped'));
    };
    const complete = () => {
      if (this.isStopped) { stopped(); return; }
      if (failed || completed || !vspipeSucceeded || !ffmpegSucceeded) return;
      completed = true;
      summary('completed');
      if (benchmarkMode) {
        logger.upscale('Benchmark completed successfully!');
      } else {
        logger.upscale('Processing completed successfully!');
        logger.upscale(`Output saved to: ${outputPath}`);
      }
      logger.separator();

      this.sendProgress({
        type: 'complete',
        currentFrame: hasFrameCount ? currentFrame : producedFrames ?? totalFrames,
        totalFrames,
        fps: currentFPS,
        percentage: 100,
        message: 'Processing completed successfully!'
      });
      resolve();
    };
    videoPipe?.once('data', () => logger.upscale(`[pipeline] First Matroska bytes: ${Date.now() - this.runStartedAt} ms`));
    const reportPipeFailure = (error: Error) => {
      pendingHeaderError = null;
      if (pipeErrorTimer) clearTimeout(pipeErrorTimer);
      buildTracker.reset();
      this.stopGpuPolling();
      const detail = vspipeStderrBuffer.trim();
      const actual = detail ? ErrorMessageHandler.extractErrorMessage(detail) : error.message;
      fail('VapourSynth Output Error', ErrorMessageHandler.formatUserErrorMessage('VapourSynth Error', actual));
      for (const child of [vspipe, ffmpeg]) {
        this.stoppedByApp.add(child);
        terminateProcessTree(child);
      }
      vspipe.stdout?.unpipe(videoPipe ?? undefined);
      ffmpeg.stdin?.end();
    };
    videoPipe?.on('error', error => {
      if (this.isCanceling || failed) return;
      if (error.name === 'MissingMatroskaHeader') {
        // stdout ends before close. Let stderr finish so the Python cause,
        // including repair guidance, wins over the downstream empty header.
        pendingHeaderError = error;
        ffmpeg.stdin?.end();
        pipeErrorTimer = setTimeout(() => reportPipeFailure(error), 5000);
        return;
      }
      reportPipeFailure(error);
    });

    const cleanupAfterSpawnError = () => {
      buildTracker.reset();
      this.stopGpuPolling();
      for (const child of [vspipe, ffmpeg]) {
        this.stoppedByApp.add(child);
        terminateProcessTree(child);
      }
      this.process = null;
      this.ffmpegProcess = null;
    };

    vspipe.on('error', (error) => {
      logger.error('vspipe process error:', error);
      cleanupAfterSpawnError();
      fail('VapourSynth Process Error', `VapourSynth process failed to start or crashed: ${error.message}`);
    });

    ffmpeg.on('error', (error) => {
      logger.error('ffmpeg process error:', error);
      ffmpegClosed = true;
      cleanupAfterSpawnError();
      fail('FFmpeg Process Error', `FFmpeg process failed to start or crashed: ${error.message}`);
    });

    // Handle vspipe exit
    vspipe.on('close', (code) => {
      const produced = /Output (\d+) video frames and .*? in ([\d.]+) seconds/.exec(vspipeStderrBuffer);
      if (produced) { producedFrames = Number(produced[1]); producerSeconds = Number(produced[2]); }
      buildTracker.reset();
      logger.upscale(`vspipe exited with code ${code}`);
      if (pendingHeaderError) { reportPipeFailure(pendingHeaderError); return; }
      if (this.process === vspipe) this.process = null; // Clear reference on exit

      // A cancel lets ffmpeg finish what it has, and its close settles the
      // run; a kill stops ffmpeg too, whose close settles it the same way.
      if (this.stoppedByApp.has(vspipe)) {
        logger.upscale('vspipe was stopped by the app; not an error');
        if (this.isStopped) stopped();
        return;
      }

      if (code === 0) { vspipeSucceeded = true; complete(); }
      if (code !== 0) {
        // ffmpeg has no more frames coming. The app stops it, so its exit
        // is not reported as a second error.
        if (!ffmpeg.killed) {
          this.stoppedByApp.add(ffmpeg);
          ffmpeg.kill('SIGTERM');
        }

        // A plugin missing a runtime DLL kills vspipe without a word.
        const actualError = describeNativeExitCode(code, this.runBackends)
          ?? ErrorMessageHandler.extractErrorMessage(vspipeStderrBuffer);
        fail('VapourSynth Error', ErrorMessageHandler.formatUserErrorMessage('VapourSynth Error', actualError));
      }
    });

    // Handle completion
    ffmpeg.on('close', (code) => {
      progress.flush();
      ffmpegClosed = true;
      buildTracker.reset();
      logger.upscale(`ffmpeg exited with code ${code}`);
      if (this.ffmpegProcess === ffmpeg) this.ffmpegProcess = null; // Clear reference on exit
      this.stopGpuPolling();
      if (this.isStopped) { if (pipeErrorTimer) clearTimeout(pipeErrorTimer); stopped(); return; }
      if (pendingHeaderError) return;

      // Killed by the app: settle quietly, without an error event or dialog
      if (code !== 0 && this.stoppedByApp.has(ffmpeg)) {
        logger.upscale('ffmpeg was stopped by the app; not an error');
        reject(new Error('Processing was stopped'));
        return;
      }

      if (code === 0) {
        ffmpegSucceeded = true;
        complete();
      } else {
        logger.separator();

        // vspipe has nowhere to write now, and was left blocked on the dead
        // pipe until the next run killed it; that exit is not a second error
        if (this.process === vspipe) {
          this.stoppedByApp.add(vspipe);
          terminateProcessTree(vspipe);
          this.process = null;
        }

        if (vspipeStderrBuffer.includes('Traceback') || vspipeStderrBuffer.includes('Python exception:')) {
          const upstream = ErrorMessageHandler.extractErrorMessage(vspipeStderrBuffer);
          fail('VapourSynth Error', ErrorMessageHandler.formatUserErrorMessage('VapourSynth Error', upstream));
          return;
        }
        const actualError = ErrorMessageHandler.extractErrorMessage(ffmpegStderrBuffer);
        fail('FFmpeg Error', ErrorMessageHandler.formatUserErrorMessage('FFmpeg Error', actualError));
      }
    });
  }

  cancel() {
    logger.upscale('Canceling upscale process gracefully');
    this.isCanceling = true;
    this.stopController.abort();
    this.stopGpuPolling();
    this.sendEngineBuildStatus({ status: 'idle' });

    // Clear taskbar progress
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.setProgressBar(-1);
    }

    // Cancel any pending info extraction processes
    this.vsInfoExtractor.cancelAll();
    
    // Send stopping progress update
    this.sendProgress({
      type: 'progress',
      currentFrame: 0,
      totalFrames: 0,
      fps: 0,
      percentage: 0,
      message: 'Stopping processing...',
      isStopping: true
    });
    
    // Store references before clearing
    const vspipeProcess = this.process;
    const ffmpegProcess = this.ffmpegProcess;
    
    // Step 1: Unpipe vspipe from ffmpeg first
    if (vspipeProcess && vspipeProcess.stdout && ffmpegProcess && ffmpegProcess.stdin) {
      logger.upscale('Unpiping vspipe from ffmpeg');
      vspipeProcess.stdout.unpipe(this.videoPipe ?? ffmpegProcess.stdin);
      this.videoPipe?.unpipe(ffmpegProcess.stdin);
      this.videoPipe?.destroy();
    }
    
    // Step 2: Kill vspipe to stop new frames from being generated
    if (vspipeProcess) {
      this.stoppedByApp.add(vspipeProcess);
      logger.upscale('Stopping vspipe process (no new frames)');
      terminateProcessTree(vspipeProcess, 'SIGTERM');
      
      // Force kill vspipe if it doesn't exit quickly
      setTimeout(() => {
        // `killed` only turns true when Node's own kill() sends the signal;
        // the group signal on Linux and taskkill on Windows never set it, so
        // ask whether the process is still running instead.
        if (vspipeProcess && vspipeProcess.exitCode === null && vspipeProcess.signalCode === null) {
          logger.upscale('vspipe process did not exit gracefully, forcing termination');
          terminateProcessTree(vspipeProcess);
        }
      }, 3000);
      
      this.process = null;
      logger.upscale('vspipe process termination initiated');
    }
    
    // Step 3: Close ffmpeg stdin to signal end of input, let it finish encoding
    if (ffmpegProcess) {
      logger.upscale('Closing ffmpeg stdin to finish encoding buffered frames');
      
      if (ffmpegProcess.stdin && !ffmpegProcess.stdin.destroyed) {
        ffmpegProcess.stdin.end();
      }
      
      logger.upscale('Waiting for ffmpeg to finish encoding (10 second timeout)');
      
      // Give ffmpeg time to finish encoding what it has (10 seconds)
      const ffmpegTimeout = setTimeout(() => {
        if (ffmpegProcess && !ffmpegProcess.killed) {
          logger.upscale('FFmpeg did not finish in time, force killing');
          this.stoppedByApp.add(ffmpegProcess);
          terminateProcessTree(ffmpegProcess);
        }
      }, 10000); // 10 second grace period for encoding
      
      // Clear timeout if ffmpeg exits naturally
      ffmpegProcess.once('close', () => {
        clearTimeout(ffmpegTimeout);
        logger.upscale('ffmpeg finished encoding and exited');
      });
      
      // ffmpegProcess stays set until ffmpeg closes, so kill() can still stop
      // it during the grace period (the app quitting, for one).
      logger.upscale('ffmpeg graceful shutdown initiated');
    }
    
    // Reset cancellation flag after all timeouts
    setTimeout(() => {
      this.isCanceling = false;
    }, 14000); // After all possible timeouts (10s + 3s + buffer)
  }

  kill() {
    logger.upscale('Force killing upscale process');
    this.isCanceling = true;
    this.stopController.abort();
    this.stopGpuPolling();
    this.sendEngineBuildStatus({ status: 'idle' });

    // Clear taskbar progress
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.setProgressBar(-1);
    }

    // Cancel any pending info extraction processes
    this.vsInfoExtractor.cancelAll();

    if (this.process) {
      logger.upscale('Force killing vspipe');
      this.stoppedByApp.add(this.process);
      terminateProcessTree(this.process);
      this.process = null;
    }

    if (this.ffmpegProcess) {
      logger.upscale('Force killing ffmpeg');
      this.stoppedByApp.add(this.ffmpegProcess);
      terminateProcessTree(this.ffmpegProcess);
      this.ffmpegProcess = null;
    }
    
    this.isCanceling = false;
  }
}
