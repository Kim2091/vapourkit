import { parseContainerTracks, tryParseFfprobeTracks, type ContainerTrack } from './mediaTracks';
import { logger } from './logger';
import { FFmpegManager } from './ffmpegManager';
import { PATHS } from './constants';
import { execFile, spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { promisify } from 'util';
import { createWorkloadSpawnOptions, terminateProcessTree } from './processLifecycle';
import { parseVideoMetadata, type VideoMetadata } from './videoMetadataExtractor';
import { setupVSEnvironment } from './utils';
import { parseBestSourceProgress } from './bestSourceProgressParser';
import * as path from 'path';
import * as fs from 'fs-extra';
import * as os from 'os';
import { pyString } from './pythonLiteral';
import { exactRateFor, frameSeekTime, parseTimecodesV2, parseVspipeRate, type FrameRate } from './sourceTiming';

const activeFrameCountProcesses = new Set<ChildProcess>();

export function cancelFrameCountProcesses(): void {
  for (const proc of activeFrameCountProcesses) {
    terminateProcessTree(proc);
  }
  activeFrameCountProcesses.clear();
}

const execFileAsync = promisify(execFile);

/** What the app displays about a source, parsed from `ffmpeg -i`. */
export interface VideoDisplayMetadata {
  tracks?: ContainerTrack[];
  resolution?: string;
  fps?: number;
  pixelFormat?: string;
  codec?: string;
  container?: string;
  scanType?: string;
  colorSpace?: string;
  duration?: string;
}

/** Both views of one `ffmpeg -i` run. `streams` is null when ffmpeg could not run. */
export interface VideoProbe {
  display: VideoDisplayMetadata;
  streams: VideoMetadata | null;
}

/**
 * Runs `ffmpeg -i` and returns what it printed, or null when ffmpeg is missing
 * or could not be started. ffmpeg exits non-zero here because no output is
 * given, so that exit is not a failure.
 */
async function runFfmpegProbe(filePath: string): Promise<string | null> {
  const ffmpegPath = FFmpegManager.getFFmpegPath();
  if (!ffmpegPath) {
    logger.warn('FFmpeg not available for metadata extraction');
    return null;
  }

  logger.info(`Using ffmpeg at: ${ffmpegPath}`);

  const { stdout, stderr, failedToStart } = await execFileAsync(ffmpegPath, [
    '-i', filePath,
    '-hide_banner'
  ], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 10
  }).then(
    result => ({ stdout: result.stdout, stderr: result.stderr, failedToStart: false }),
    (error: any) => ({
      stdout: error.stdout || '',
      stderr: error.stderr || '',
      failedToStart: typeof error.code === 'string',
    }),
  );

  if (failedToStart) {
    logger.error(`ffmpeg could not be started for metadata extraction: ${filePath}`);
    return null;
  }
  return stderr + stdout;
}

async function runFfprobeTracks(filePath: string): Promise<ContainerTrack[] | null> {
  const ffprobePath = FFmpegManager.getFFprobePath?.();
  if (!ffprobePath) return null;

  try {
    const result = await execFileAsync(ffprobePath, [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_streams',
      filePath,
    ], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 10,
    });
    const stdout = typeof result === 'string' ? result : result?.stdout ?? '';
    const parsed = tryParseFfprobeTracks(stdout);
    if (!parsed) {
      logger.warn(`ffprobe returned unexpected JSON for ${filePath}; falling back to ffmpeg parser`);
    }
    return parsed;
  } catch (error) {
    logger.debug(`ffprobe track extraction failed for ${filePath}, falling back to ffmpeg parser:`, error);
    return null;
  }
}

/**
 * Probes an external audio or subtitle file: every audio and subtitle
 * stream in it (a Matroska file can hold several of each), or none.
 */
export async function probeExternalTrackFile(filePath: string): Promise<ContainerTrack[]> {
  const ffprobeTracks = await runFfprobeTracks(filePath);
  if (ffprobeTracks && ffprobeTracks.length > 0) {
    return ffprobeTracks;
  }
  const output = await runFfmpegProbe(filePath);
  if (!output) return [];
  return parseContainerTracks(output);
}

/**
 * Probes a source once with ffmpeg (and ffprobe for rich track details when
 * available) and returns both the display metadata and the stream layout an encode needs.
 */
export async function probeVideo(filePath: string): Promise<VideoProbe> {
  try {
    const [output, ffprobeTracks] = await Promise.all([
      runFfmpegProbe(filePath),
      runFfprobeTracks(filePath),
    ]);
    if (output === null) return { display: {}, streams: null };
    const tracks = ffprobeTracks ?? parseContainerTracks(output);
    return { display: { ...parseDisplayMetadata(output), tracks }, streams: parseVideoMetadata(output) };
  } catch (probeError) {
    logger.error('Error extracting video metadata with ffmpeg:', probeError);
    return { display: {}, streams: null };
  }
}

/**
 * Extracts video metadata using ffmpeg
 */
export async function extractVideoMetadata(filePath: string): Promise<VideoDisplayMetadata> {
  return (await probeVideo(filePath)).display;
}

function parseDisplayMetadata(output: string): VideoDisplayMetadata {
  logger.debug(`FFmpeg output: ${output.substring(0, 500)}`);

  let resolution: string | undefined;
  let fps: number | undefined;
  let pixelFormat: string | undefined;
  let codec: string | undefined;
  let container: string | undefined;
  let scanType: string = 'Unknown';
  let colorSpace: string | undefined;
  let duration: string | undefined;
  
  // Parse container
  const containerMatch = output.match(/Input #0, ([\w,]+),/);
  if (containerMatch) {
    container = containerMatch[1].split(',')[0]; // Get first container format
  }

  // Find video stream line
  const videoStreamMatch = output.match(/Stream #\d+:\d+.*Video: (.*)/);
  if (videoStreamMatch) {
    const videoInfo = videoStreamMatch[1];
    
    // Parse codec
    const codecMatch = videoInfo.match(/^(\w+)/);
    if (codecMatch) {
      codec = codecMatch[1];
    }

    // Parse pixel format / color space
    // Usually looks like: h264 (High), yuv420p(tv, bt709), ...
    const parts = videoInfo.split(',').map((p: string) => p.trim());
    if (parts.length > 1) {
      // The second part is usually pixel format
      const pixFmt = parts[1];
      // Remove details in parens for cleaner display, but keep them for color space if needed
      pixelFormat = pixFmt.split('(')[0];
      colorSpace = pixFmt;
    }

    // Parse scan type with details
    let scanDetails: string[] = [];
    
    // Check for field order
    if (videoInfo.match(/tff|top first/i)) {
      scanDetails.push('Top Field First');
    } else if (videoInfo.match(/bff|bottom first/i)) {
      scanDetails.push('Bottom Field First');
    } else if (videoInfo.match(/mbaff/i)) {
      scanDetails.push('MBAFF');
    }
    
    // Check for pulldown patterns
    if (videoInfo.match(/pulldown/i) || videoInfo.match(/repeat headers/i)) {
      scanDetails.push('Pulldown');
    }

    // Check for progressive
    const isProgressive = videoInfo.match(/progressive/i);
    const isInterlaced = videoInfo.match(/interlaced|tff|bff|top first|bottom first|mbaff/i);

    if (isInterlaced) {
      scanType = 'Interlaced';
      if (scanDetails.length > 0) {
        scanType += ` (${scanDetails.join(', ')})`;
      }
    } else if (isProgressive) {
      scanType = 'Progressive';
    } else {
      // If we have scan details but didn't match "interlaced" explicitly, it's likely interlaced
      if (scanDetails.length > 0) {
        scanType = `Interlaced (${scanDetails.join(', ')})`;
      } else {
        // Default to Progressive if not explicitly interlaced
        scanType = 'Progressive';
      }
    }
  }
  
  // Parse resolution
  const resolutionMatch = output.match(/Stream.*Video.*?[,\s](\d{2,5})x(\d{2,5})[,\s]/i);
  if (resolutionMatch) {
    resolution = `${resolutionMatch[1]}x${resolutionMatch[2]}`;
    logger.info(`Parsed resolution: ${resolution}`);
  } else {
    logger.warn('Could not parse resolution from ffmpeg output');
  }
  
  // Parse FPS
  const fpsMatch = output.match(/(\d+(?:\.\d+)?)\s*(?:fps|tbr)/i);
  if (fpsMatch) {
    fps = Math.round(parseFloat(fpsMatch[1]) * 100) / 100;
    logger.info(`Parsed FPS: ${fps}`);
  } else {
    logger.warn('Could not parse FPS from ffmpeg output');
  }
  
  // Parse duration (format: HH:MM:SS.ss)
  const durationMatch = output.match(/Duration: (\d+:\d+:\d+\.\d+)/);
  if (durationMatch) {
    duration = durationMatch[1];
    logger.info(`Parsed duration: ${duration}`);
  } else {
    logger.warn('Could not parse duration from ffmpeg output');
  }
  
  return { resolution, fps, pixelFormat, codec, container, scanType, colorSpace, duration };
}

/**
 * Gets the exact frame count from a video file using BestSource via VapourSynth
 */
export function getVideoFrameCount(
  filePath: string,
  onProgress?: (percentage: number) => void
): Promise<number | undefined> {
  const run = indexSource(filePath, onProgress);
  indexingRuns.set(filePath, run);
  void run.finally(() => {
    if (indexingRuns.get(filePath) === run) indexingRuns.delete(filePath);
  });
  return run;
}

/** Frame timing kept from indexing a source, for placing its frames by number. */
interface SourceTiming {
  /** Which version of the file it describes (size and modification time). */
  stamp: string;
  /** Frame start times in seconds as BestSource gives them; empty when unknown. */
  frameTimes: number[];
  /** BestSource's rate for the clip (the average, for a variable rate). */
  rate: FrameRate | null;
  /** The file's start time, which an input -ss counts from; filled on first use. */
  formatStart?: number | null;
}

const sourceTimings = new Map<string, SourceTiming>();
const indexingRuns = new Map<string, Promise<number | undefined>>();
/** Long sources hold a few MB of times each; keep the latest few. */
const MAX_SOURCE_TIMINGS = 8;

async function fileStamp(filePath: string): Promise<string | null> {
  try {
    const stat = await fs.stat(filePath);
    return `${stat.size}|${Math.trunc(stat.mtimeMs)}`;
  } catch {
    return null;
  }
}

function rememberTiming(filePath: string, timing: SourceTiming): void {
  sourceTimings.delete(filePath);
  sourceTimings.set(filePath, timing);
  while (sourceTimings.size > MAX_SOURCE_TIMINGS) {
    const oldest = sourceTimings.keys().next().value;
    if (oldest === undefined) break;
    sourceTimings.delete(oldest);
  }
}

/**
 * Where to seek ffmpeg (an input -ss, in seconds) for frame `frame` of a
 * source, so that the picture is the frame a render takes as that number.
 *
 * The times come from BestSource's own timecodes, kept when the source was
 * indexed on load (or indexed now, from its cached index, if it was not), so
 * a variable frame rate source is placed exactly too. Without them, the exact
 * rate places the frame: BestSource's, else the common rate near `fps`.
 */
export async function frameSeekTimeFor(filePath: string, frame: number, fps: number): Promise<number> {
  if (frame <= 0) return 0;
  const pending = indexingRuns.get(filePath);
  if (pending) await pending.catch(() => undefined);
  const stamp = await fileStamp(filePath);
  let timing = sourceTimings.get(filePath);
  if (!timing || timing.stamp !== stamp) {
    await getVideoFrameCount(filePath).catch(() => undefined);
    timing = sourceTimings.get(filePath);
  }
  if (!timing || timing.stamp !== stamp) {
    return frameSeekTime(frame, [], null, exactRateFor(fps));
  }
  if (timing.formatStart === undefined && timing.frameTimes.length > 0) {
    const output = await runFfmpegProbe(filePath).catch(() => null);
    timing.formatStart = output ? parseVideoMetadata(output).startTime : null;
  }
  return frameSeekTime(frame, timing.frameTimes, timing.formatStart ?? null, timing.rate ?? exactRateFor(fps));
}

async function indexSource(
  filePath: string,
  onProgress?: (percentage: number) => void
): Promise<number | undefined> {
  try {
    if (!fs.existsSync(PATHS.VSPIPE)) {
      logger.warn('VapourSynth vspipe not available for frame count extraction');
      return undefined;
    }

    if (!fs.existsSync(PATHS.PYTHON)) {
      logger.warn('VapourSynth Python not available for frame count extraction');
      return undefined;
    }

    if (!fs.existsSync(PATHS.BESTSOURCE_DLL)) {
      logger.warn('BestSource plugin not available for frame count extraction');
      return undefined;
    }

    const tempDir = path.join(os.tmpdir(), 'vapourkit_framecount');
    await fs.ensureDir(tempDir);

    const scriptPath = path.join(tempDir, `framecount_${Date.now()}_${randomUUID()}.vpy`);
    const timecodesPath = scriptPath.replace(/\.vpy$/, '.timecodes.txt');
    const stamp = await fileStamp(filePath);

    // cachemode=3 writes a .bsindex next to the source so the upscale step reuses it.
    // The timecodes let the stage show the frame a render takes for a number.
    const script = `import vapoursynth as vs
core = vs.core

clip = core.bs.VideoSource(source=${pyString(filePath)}, cachemode=3, timecodes=${pyString(timecodesPath)})
clip.set_output()
`;

    await fs.writeFile(scriptPath, script, 'utf8');
    logger.info(`Created temporary frame count script: ${scriptPath}`);

    return new Promise<number | undefined>((resolve) => {
      const env = setupVSEnvironment(PATHS.PYTHON);

      const vspipe = spawn(PATHS.VSPIPE, ['-i', scriptPath, '-'], createWorkloadSpawnOptions({
        stdio: ['ignore', 'pipe', 'pipe'],
        env: env,
        cwd: PATHS.VS,
        windowsHide: true,
      }));
      activeFrameCountProcesses.add(vspipe);

      let output = '';

      const appendOutput = (data: Buffer) => {
        output += data.toString();
      };

      const handleStderr = (data: Buffer) => {
        const text = data.toString();
        output += text;
        if (onProgress) {
          for (const pct of parseBestSourceProgress(text)) {
            onProgress(pct);
          }
        }
      };

      if (vspipe.stdout) {
        vspipe.stdout.on('data', appendOutput);
      }
      if (vspipe.stderr) {
        vspipe.stderr.on('data', handleStderr);
      }

      vspipe.on('close', async (code) => {
        activeFrameCountProcesses.delete(vspipe);
        let frameTimes: number[] = [];
        try {
          if (code === 0) frameTimes = parseTimecodesV2(await fs.readFile(timecodesPath, 'utf8'));
        } catch {
          frameTimes = [];
        }
        try {
          await fs.remove(scriptPath);
          await fs.remove(timecodesPath);
        } catch (e) {
          // Ignore cleanup errors
        }

        // A source BestSource cannot read is not tried again on every seek.
        if (stamp) rememberTiming(filePath, { stamp, frameTimes: [], rate: null });

        if (code === 0) {
          const match = output.match(/Frames:\s*(\d+)/i);
          if (match) {
            const frames = parseInt(match[1], 10);
            if (stamp) {
              rememberTiming(filePath, {
                stamp,
                frameTimes: frameTimes.length === frames ? frameTimes : [],
                rate: parseVspipeRate(output),
              });
            }
            logger.info(`Detected ${frames} frames from BestSource`);
            resolve(frames);
          } else {
            logger.warn('Could not parse frame count from vspipe output');
            logger.debug(`vspipe output: ${output.substring(0, 500)}`);
            resolve(undefined);
          }
        } else {
          logger.warn(`vspipe failed with code ${code}, could not get frame count`);
          logger.debug(`vspipe output: ${output.substring(0, 500)}`);
          resolve(undefined);
        }
      });

      vspipe.on('error', (error) => {
        activeFrameCountProcesses.delete(vspipe);
        fs.remove(scriptPath).catch(() => {});
        fs.remove(timecodesPath).catch(() => {});
        logger.error('vspipe error during frame count extraction:', error);
        resolve(undefined);
      });
    });
  } catch (error) {
    logger.error('Error getting video frame count with BestSource:', error);
    return undefined;
  }
}
