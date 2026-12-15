// electron/ffmpegPipeArgs.ts
import * as path from 'path';
import type { VideoMetadata } from './videoMetadataExtractor';
import type { OutputInfo } from './vspipeInfo';
import type { FFmpegConfig } from './ffmpegSettingsManager';
import {
  externalStreamIndex,
  hasCustomTrackConfig,
  holdsAttachments,
  isStyledSubtitleCodec,
  LOSSY_TRACK_AUDIO_CODECS,
  resolveAudioTrackPlan,
  resolveSubtitleTrackPlan,
  type ContainerTrack,
  type ResolvedSubtitleLane,
  type TrackAudioCodec,
} from './mediaTracks';
import { subtitleOutputCodec } from './outputTracks';
import { frameRateFixFor, videoEncoderOf, videoTimescaleFor, type AudioTrim } from './sourceTiming';
import type { TimelineAudio } from './timelinePlan';
import { pictureBurnInGraph, takeVideoFilter, textBurnInGraph, type BurnIn } from './subtitleBurnIn';

/**
 * The vspipe arguments for the main encode: the script's first output as
 * raw video in Matroska, which carries a timestamp for every frame. vspipe
 * accepts every format the app outputs, float RGB included.
 */
export function vspipeArgs(scriptPath: string): string[] {
  // -p: vspipe counts the frames it has made (vspipeProgress in ffmpegProgress.ts).
  return ['-p', '-c', 'mkv', '--outputindex', '0', scriptPath, '-'];
}

/** The output frames a profile run renders, first and last. */
export interface ProfileWindow { start: number; end: number }

/**
 * Where a profile run starts and stops, in frames of the script's output.
 *
 * `offset` is where the user is, counted in the frames the script reads: from
 * the start of the source, or from the start of the segment when the script
 * trims to one (it has already cut there, so its output begins at the
 * segment). A chain that changes the frame count moves that point with it.
 * vspipe fails on a range past the end and leaves no timings, so the window
 * is held inside the output.
 */
export function profileWindow(input: { offset: number; length: number; outputFrames: number; inputFrames: number }): ProfileWindow {
  const outputFrames = Math.max(1, Math.trunc(input.outputFrames));
  const scale = input.inputFrames > 0 ? outputFrames / input.inputFrames : 1;
  const last = outputFrames - 1;
  const length = Math.max(1, Math.trunc(input.length));
  // A window that would run off the end is moved back, so it keeps its length when the clip has it.
  const start = Math.min(Math.max(0, Math.round(Math.max(0, input.offset) * scale)), Math.max(0, outputFrames - length));
  return { start, end: Math.min(last, start + length - 1) };
}

/**
 * Where the user is, as profileWindow takes it: the playhead counted from the
 * start of what the script reads, and how many frames that is. A timeline
 * counts in its own frames; a segment (which a timeline ignores) from its
 * start, with a playhead outside it starting the run at the segment's start.
 */
export function profileOffset(input: {
  playhead: number;
  sourceFrames: number;
  segment?: { enabled: boolean; startFrame: number; endFrame: number };
  timelineFrames?: number;
}): { offset: number; inputFrames: number } {
  const playhead = Math.max(0, Math.trunc(input.playhead));
  if (input.timelineFrames !== undefined) return { offset: playhead, inputFrames: input.timelineFrames };
  const segment = input.segment;
  if (segment?.enabled) {
    const end = segment.endFrame === -1 ? input.sourceFrames : segment.endFrame;
    const inputFrames = Math.max(0, end - segment.startFrame);
    const offset = playhead >= segment.startFrame && playhead < end ? playhead - segment.startFrame : 0;
    return { offset, inputFrames };
  }
  return { offset: playhead, inputFrames: input.sourceFrames };
}

/**
 * vspipe for a profile run: the per-node timings go to `graphPath` and
 * progress to stderr. With no encoder the frames go nowhere (no pipe to slow
 * it); with one they go to stdout in Matroska, as a render's do.
 */
export function vspipeProfileArgs(scriptPath: string, graphPath: string, window: ProfileWindow, toEncoder = false): string[] {
  const range = ['--outputindex', '0', '--start', String(window.start), '--end', String(window.end), '--filter-time-graph', graphPath];
  return toEncoder ? ['-c', 'mkv', '-p', ...range, scriptPath, '-'] : ['-p', ...range, scriptPath, '--'];
}

/**
 * The pixel format SVT-AV1-Essential needs, or nothing. Essential encodes in
 * 10-bit only and refuses anything else ("Encoder Bit Depth shall be only
 * 10"), while the pipe usually carries 8-bit (the default processing format)
 * and settings and workflows from before Essential may name yuv420p. So a
 * libsvtav1 encode that does not already ask for yuv420p10le gets it, after
 * the user's own arguments so it is the one ffmpeg uses; 8-bit sources are
 * converted up, 10-bit ones pass as they are. Other encoders are left alone.
 */
export function pixelFormatFixFor(videoArgs: readonly string[]): string[] {
  if (videoEncoderOf(videoArgs) !== 'libsvtav1') return [];
  let pixelFormat: string | null = null;
  videoArgs.forEach((arg, index) => {
    if (/^-pix_fmt(?::v(?::0)?)?$/.test(arg) && index + 1 < videoArgs.length) pixelFormat = videoArgs[index + 1];
  });
  return pixelFormat === 'yuv420p10le' ? [] : ['-pix_fmt:v:0', 'yuv420p10le'];
}

/**
 * The pixel format the output file gets, for Media info: the script's, but
 * a CPU AV1 encode is always 10-bit 4:2:0 (pixelFormatFixFor).
 */
export function encodedPixelFormat(scriptFormat: string | null | undefined, videoArgs: readonly string[]): string | null | undefined {
  return scriptFormat && videoEncoderOf(videoArgs) === 'libsvtav1' ? 'YUV420P10' : scriptFormat;
}

export function isRgbFormat(pixelFormat: string | null | undefined): boolean {
  if (!pixelFormat) return false;
  return pixelFormat.includes('RGB') || pixelFormat.includes('GBR');
}

/** Containers whose video track takes its time base from -video_track_timescale. */
const MOV_FAMILY = new Set(['.mp4', '.mov', '.m4v']);

/** A subtitle track's codec: its probe's, or an added file's extension. */
function subtitleLaneCodec(lane: ResolvedSubtitleLane): string | undefined {
  if (lane.origin === 'external' && lane.external) {
    return lane.external.probed?.codec ?? (path.extname(lane.external.path).slice(1) || undefined);
  }
  return lane.sourceTrack?.codec;
}

export interface PipeArgsInput {
  inputPath: string;
  outputPath: string;
  metadata: VideoMetadata;
  sourceTracks?: ContainerTrack[];
  outputInfo: OutputInfo;
  ffmpegConfig: FFmpegConfig;
  /** How the source's audio and subtitles are cut to line up with the output video. */
  audioTrim: AudioTrim;
  /**
   * Set for a timeline run (timelinePlan.ts): its audio, or null for none.
   * The picture is an edit of several files, so nothing of one source's -
   * tracks, subtitles, chapters, metadata - is carried into the output.
   */
  timelineAudio?: TimelineAudio | null;
  /** A subtitle track drawn into the picture (subtitleBurnIn.ts). */
  burnIn?: BurnIn | null;
  /**
   * Where a timeline's graph was written (timelineFilterGraph), and the
   * option that reads a graph from a file on this ffmpeg
   * (filterScriptOption). Unset, the graph goes on the command line, which
   * a long timeline overflows on Windows.
   */
  filterScript?: { option: FilterScriptOption; file: string };
  benchmarkMode?: boolean;
  previewEnabled?: boolean;
  previewHeight?: number;
  previewFps?: number;
}

/**
 * The input side shared by every run: the Matroska stream from vspipe, with
 * the BT.709 limited-range tags the template's YUV output is converted to
 * (vspipe writes no colour elements).
 */
function pipeInputArgs(outputInfo: OutputInfo): string[] {
  const args = ['-f', 'matroska'];
  if (!isRgbFormat(outputInfo.pixelFormat)) {
    args.push('-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709');
  }
  args.push('-i', 'pipe:0');
  return args;
}

const GLOBAL_AUDIO_VALUE_FLAGS = new Set([
  '-c:a', '-codec:a', '-acodec', '-b:a', '-ab', '-ac', '-ar', '-af', '-filter:a',
]);

const TIMELINE_DISALLOWED_VALUE_FLAGS = new Set([
  ...GLOBAL_AUDIO_VALUE_FLAGS,
  '-map_metadata',
  '-map_chapters',
]);

function stripFlagArgs(args: string[], valueFlags: ReadonlySet<string>): string[] {
  const cleaned: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '-an') continue;
    if (valueFlags.has(token)) {
      if (i + 1 < args.length) i++;
      continue;
    }
    cleaned.push(token);
  }
  return cleaned;
}

function stripGlobalAudioArgs(args: string[]): string[] {
  return stripFlagArgs(args, GLOBAL_AUDIO_VALUE_FLAGS);
}

function stripTimelineDisallowedArgs(args: string[]): string[] {
  return stripFlagArgs(args, TIMELINE_DISALLOWED_VALUE_FLAGS);
}

function ffmpegAudioCodecName(codec: TrackAudioCodec): string {
  return codec === 'opus' ? 'libopus' : codec;
}

function pushTrimArgs(args: string[], audioTrim: AudioTrim): void {
  if (audioTrim.start !== null) args.push('-ss', audioTrim.start.toFixed(6));
  if (audioTrim.duration !== null) args.push('-t', audioTrim.duration.toFixed(6));
}

/**
 * ffmpeg's arguments for a run: the encode, with the source's audio,
 * subtitles and metadata, and a 1 fps MJPEG preview on stdout. The video
 * keeps the timestamps vspipe wrote (passthrough), on a time base every one
 * of them lands on. Benchmark mode decodes the pipe into the null muxer.
 */
/**
 * The subtitle track a run draws, if any, and the encode's own video filter,
 * which moves into the graph that draws it: a stream fed by a graph cannot
 * also take -vf. A timeline draws text only (its picture subtitles are not
 * cut), and a run with no track settings has nothing that could ask for one.
 */
function burnInFor(input: PipeArgsInput) {
  const asked = input.benchmarkMode ? null : input.burnIn ?? null;
  const burn = asked && (input.timelineAudio !== undefined ? asked.kind === 'text' : hasCustomTrackConfig(input.ffmpegConfig))
    ? asked
    : null;
  const taken = burn ? takeVideoFilter(input.ffmpegConfig.videoArgs ?? []) : null;
  return { burn, taken };
}

/**
 * A timeline run's filter graph (its audio, cut and joined, and a drawn text
 * track), or null when it needs none. buildPipeFFmpegArgs places it on the
 * command line, or names the file the caller wrote it to (filterScript).
 */
export function timelineFilterGraph(input: PipeArgsInput): string | null {
  if (input.timelineAudio === undefined || input.benchmarkMode) return null;
  const { burn, taken } = burnInFor(input);
  const graphs: string[] = [];
  if (input.timelineAudio?.filterComplex) graphs.push(input.timelineAudio.filterComplex);
  // A timeline's subtitles were cut to its own clock; pictures are not drawn.
  if (burn?.kind === 'text') graphs.push(textBurnInGraph(burn, 0, taken!.filter));
  return graphs.length > 0 ? graphs.join(';') : null;
}

/**
 * How this ffmpeg reads a filter graph from a file: `-/filter_complex FILE`
 * from 7.0 on (8.0 removed the old option), `-filter_complex_script FILE`
 * before.
 */
export type FilterScriptOption = '-/filter_complex' | '-filter_complex_script';

export function buildPipeFFmpegArgs(input: PipeArgsInput): string[] {
  const { inputPath, outputPath, metadata, sourceTracks, outputInfo, audioTrim } = input;
  const { burn, taken } = burnInFor(input);
  const ffmpegConfig: FFmpegConfig = taken ? { ...input.ffmpegConfig, videoArgs: taken.rest } : input.ffmpegConfig;
  const ffmpegArgs: string[] = ['-hide_banner', '-nostats', '-stats_period', '0.5', '-progress', 'pipe:2', ...pipeInputArgs(outputInfo)];

  if (input.benchmarkMode) {
    ffmpegArgs.push('-f', 'null', '-');
    return ffmpegArgs;
  }

  const timelineAudio = input.timelineAudio;
  const timeline = timelineAudio !== undefined;

  // Input 1 is always the untime-shifted source so -map_metadata 1 and non-delayed source streams work identically.
  // A timeline has no one source: its inputs are the pieces of its audio.
  if (!timeline) {
    pushTrimArgs(ffmpegArgs, audioTrim);
    ffmpegArgs.push('-i', inputPath);
  }

  if (timeline) {
    if (timelineAudio) ffmpegArgs.push(...timelineAudio.inputArgs);
    const graph = timelineFilterGraph(input);
    if (graph && input.filterScript) ffmpegArgs.push(input.filterScript.option, input.filterScript.file);
    else if (graph) ffmpegArgs.push('-filter_complex', graph);
    ffmpegArgs.push('-map', burn?.kind === 'text' ? '[vkburn]' : '0:v:0');
    for (const map of timelineAudio?.maps ?? []) ffmpegArgs.push('-map', map);
    // The tracks are made here, so arguments that choose them for the
    // one-video case (a copy, or -map_metadata 1 pointing at the source video)
    // are left out.
    ffmpegArgs.push(...stripTimelineDisallowedArgs(ffmpegConfig.videoArgs ?? []));
    ffmpegArgs.push(...(timelineAudio ? timelineAudio.codecArgs : ['-an', '-sn']), '-map_chapters', '-1');
  } else if (!hasCustomTrackConfig(ffmpegConfig)) {
    // Main output: video from the pipe, audio and subtitles from the source
    ffmpegArgs.push('-map', '0:v:0');
    if (metadata.hasAudio) {
      if (ffmpegConfig.audioTracks === undefined) ffmpegArgs.push('-map', '1:a?');
      else for (const index of ffmpegConfig.audioTracks) ffmpegArgs.push('-map', `1:a:${index}?`);
      ffmpegArgs.push('-c:a', 'copy');
    }
    if (metadata.hasSubtitles) {
      const sourceSubs = (sourceTracks ?? []).filter(track => track.type === 'subtitle');
      if (sourceSubs.length > 0) {
        // Each kept track as the container takes it: text becomes mov_text in
        // MP4 and MOV (WebVTT in WebM), and picture subtitles, which those
        // cannot hold, are left out (the Audio & Subtitles panel says so).
        const wanted = ffmpegConfig.subtitleTracks ?? sourceSubs.map(track => track.ordinal);
        const placed = wanted
          .map(ordinal => ({ ordinal, codec: subtitleOutputCodec(outputPath, sourceSubs.find(track => track.ordinal === ordinal)?.codec) }))
          .filter(entry => entry.codec !== null);
        for (const { ordinal } of placed) ffmpegArgs.push('-map', `1:s:${ordinal}?`);
        placed.forEach(({ codec }, outIdx) => ffmpegArgs.push(`-c:s:${outIdx}`, codec!));
      } else {
        if (ffmpegConfig.subtitleTracks === undefined) ffmpegArgs.push('-map', '1:s?');
        else for (const index of ffmpegConfig.subtitleTracks) ffmpegArgs.push('-map', `1:s:${index}?`);
        ffmpegArgs.push('-c:s', subtitleOutputCodec(outputPath, undefined) ?? 'copy');
      }
      // A kept ASS track's fonts, which the video carries as attachments.
      const kept = sourceSubs.filter(track => ffmpegConfig.subtitleTracks === undefined || ffmpegConfig.subtitleTracks.includes(track.ordinal));
      if (holdsAttachments(outputPath) && kept.some(track => isStyledSubtitleCodec(track.codec))) {
        ffmpegArgs.push('-map', '1:t?', '-c:t', 'copy');
      }
    }

    if (ffmpegConfig.videoArgs) {
      ffmpegArgs.push(...ffmpegConfig.videoArgs);
    }
  } else {
    const rawVideoArgs = ffmpegConfig.videoArgs ?? [];
    const customModeHasAn = ffmpegConfig.encodingMode === 'advanced' && rawVideoArgs.includes('-an');
    const customModeHasSn = ffmpegConfig.encodingMode === 'advanced' && rawVideoArgs.includes('-sn');
    const defaults = {
      mode: ffmpegConfig.encodingMode ?? 'simple',
      ...ffmpegConfig.simpleAudioDefaults,
    };

    const resolvedAudio = customModeHasAn
      ? []
      : resolveAudioTrackPlan({
          sourceTracks,
          sourceCount: metadata.audioStreams,
          audioTracks: ffmpegConfig.audioTracks,
          audioTrackRules: ffmpegConfig.audioTrackRules,
          externalTracks: ffmpegConfig.externalTracks,
          audioTrackOrder: ffmpegConfig.audioTrackOrder,
          defaults,
        }).filter(lane => lane.enabled);

    const resolvedSubtitles = customModeHasSn
      ? []
      : resolveSubtitleTrackPlan({
          sourceTracks,
          sourceCount: metadata.subtitleStreams,
          subtitleTracks: ffmpegConfig.subtitleTracks,
          subtitleTrackRules: ffmpegConfig.subtitleTrackRules,
          externalTracks: ffmpegConfig.externalTracks,
          subtitleTrackOrder: ffmpegConfig.subtitleTrackOrder,
        }).filter(lane => lane.enabled && !(burn && lane.burnIn))
          // Picture subtitles in a container that cannot hold them are left
          // out (the Audio & Subtitles panel says so); text is converted.
          .filter(lane => subtitleOutputCodec(outputPath, subtitleLaneCodec(lane)) !== null);

    let nextInputIdx = 2;
    const delayedSourceInputs = new Map<number, number>();
    const externalInputByToken = new Map<string, number>();
    // An added file is opened once for all of its tracks that share an
    // offset: a Matroska file with four audio and two subtitle streams is one
    // input, mapped as N:a:0..3 and N:s:0..1.
    const externalInputs = new Map<string, number>();
    const ensureExternalInput = (file: string, offsetMs: number): number => {
      const key = `${offsetMs}|${file}`;
      const existing = externalInputs.get(key);
      if (existing !== undefined) return existing;
      const idx = nextInputIdx++;
      externalInputs.set(key, idx);
      pushTrimArgs(ffmpegArgs, audioTrim);
      if (offsetMs !== 0) ffmpegArgs.push('-itsoffset', (offsetMs / 1000).toFixed(3));
      ffmpegArgs.push('-i', file);
      return idx;
    };

    const ensureDelayedSourceInput = (delayMs: number): number => {
      if (delayMs === 0) return 1;
      const existing = delayedSourceInputs.get(delayMs);
      if (existing !== undefined) return existing;
      const idx = nextInputIdx++;
      delayedSourceInputs.set(delayMs, idx);
      pushTrimArgs(ffmpegArgs, audioTrim);
      ffmpegArgs.push('-itsoffset', (delayMs / 1000).toFixed(3), '-i', inputPath);
      return idx;
    };

    for (const lane of resolvedAudio) {
      if (lane.origin === 'external' && lane.external) {
        // An encoded track is delayed by its filter; a copied one by its input.
        const offset = lane.effectiveAction === 'copy' ? lane.delayMs : 0;
        externalInputByToken.set(lane.token, ensureExternalInput(lane.external.path, offset));
      } else if (lane.effectiveAction === 'copy' && lane.delayMs !== 0) {
        ensureDelayedSourceInput(lane.delayMs);
      }
    }

    for (const lane of resolvedSubtitles) {
      if (lane.origin === 'external' && lane.external) {
        externalInputByToken.set(lane.token, ensureExternalInput(lane.external.path, lane.delayMs));
      } else if (lane.delayMs !== 0) {
        ensureDelayedSourceInput(lane.delayMs);
      }
    }

    // The drawn track: a text file libass reads itself, or a picture stream
    // from the source (input 1, or its delayed copy) or from its own file.
    let burnGraph: string | null = null;
    if (burn?.kind === 'text') {
      burnGraph = textBurnInGraph(burn, audioTrim.start ?? 0, taken!.filter);
    } else if (burn?.kind === 'picture') {
      const burnInput = burn.path === inputPath
        ? ensureDelayedSourceInput(burn.delayMs)
        : ensureExternalInput(burn.path, burn.delayMs);
      burnGraph = pictureBurnInGraph(burnInput, burn.ordinal, outputInfo.resolution, taken!.filter);
    }
    if (burnGraph) ffmpegArgs.push('-filter_complex', burnGraph);

    // Main video + ordered stream mappings
    ffmpegArgs.push('-map', burnGraph ? '[vkburn]' : '0:v:0');
    for (const lane of resolvedAudio) {
      const inIdx = lane.origin === 'external'
        ? externalInputByToken.get(lane.token)!
        : lane.effectiveAction === 'copy' && lane.delayMs !== 0
          ? delayedSourceInputs.get(lane.delayMs)!
          : 1;
      const streamOrdinal = lane.origin === 'external' && lane.external ? externalStreamIndex(lane.external) : (lane.ordinal ?? 0);
      ffmpegArgs.push('-map', `${inIdx}:a:${streamOrdinal}?`);
    }
    for (const lane of resolvedSubtitles) {
      const inIdx = lane.origin === 'external'
        ? externalInputByToken.get(lane.token)!
        : lane.delayMs !== 0
          ? delayedSourceInputs.get(lane.delayMs)!
          : 1;
      const streamOrdinal = lane.origin === 'external' && lane.external ? externalStreamIndex(lane.external) : (lane.ordinal ?? 0);
      ffmpegArgs.push('-map', `${inIdx}:s:${streamOrdinal}?`);
    }
    // A styled (ASS) track names fonts its file carries as attachments;
    // without them a player falls back to its own and the styling is lost.
    // They go with it, from the video (input 1) or the added file, into a
    // container that holds them.
    const fontInputs = holdsAttachments(outputPath)
      ? [...new Set(resolvedSubtitles
          .filter(lane => isStyledSubtitleCodec(subtitleLaneCodec(lane)))
          .map(lane => (lane.origin === 'external' ? externalInputByToken.get(lane.token)! : 1)))]
      : [];
    for (const idx of fontInputs) ffmpegArgs.push('-map', `${idx}:t?`);

    const effectiveVideoArgs = ffmpegConfig.encodingMode === 'advanced'
      ? rawVideoArgs
      : stripGlobalAudioArgs(rawVideoArgs);
    if (effectiveVideoArgs.length > 0) {
      ffmpegArgs.push(...effectiveVideoArgs);
    }

    if (resolvedAudio.length === 0) {
      if (!effectiveVideoArgs.includes('-an')) {
        ffmpegArgs.push('-an');
      }
    } else {
      resolvedAudio.forEach((lane, outIdx) => {
        if (lane.effectiveAction === 'copy') {
          ffmpegArgs.push(`-c:a:${outIdx}`, 'copy');
        } else {
          const codec = lane.codec ?? 'aac';
          ffmpegArgs.push(`-c:a:${outIdx}`, ffmpegAudioCodecName(codec));
          if (LOSSY_TRACK_AUDIO_CODECS.has(codec) && lane.bitrateKbps) {
            ffmpegArgs.push(`-b:a:${outIdx}`, `${lane.bitrateKbps}k`);
          }
          if (lane.channels && lane.channels > 0) {
            ffmpegArgs.push(`-ac:a:${outIdx}`, `${lane.channels}`);
          }
          const filters: string[] = [];
          if (lane.delayMs > 0) {
            filters.push(`adelay=${lane.delayMs}:all=1`);
          } else if (lane.delayMs < 0) {
            filters.push(`atrim=start=${(Math.abs(lane.delayMs) / 1000).toFixed(3)},asetpts=PTS-STARTPTS`);
          }
          if (lane.gainDb !== 0) {
            filters.push(`volume=${lane.gainDb}dB`);
          }
          if (lane.loudnessNorm) {
            filters.push('loudnorm=I=-16:TP=-1.5:LRA=11');
          }
          if (filters.length > 0) {
            ffmpegArgs.push(`-filter:a:${outIdx}`, filters.join(','));
          }
        }
        if (lane.language) {
          ffmpegArgs.push(`-metadata:s:a:${outIdx}`, `language=${lane.language}`);
        }
        if (lane.title) {
          ffmpegArgs.push(`-metadata:s:a:${outIdx}`, `title=${lane.title}`);
        }
        ffmpegArgs.push(`-disposition:a:${outIdx}`, lane.isDefault ? 'default' : '0');
      });
    }

    if (fontInputs.length > 0) ffmpegArgs.push('-c:t', 'copy');

    if (resolvedSubtitles.length === 0) {
      if (!effectiveVideoArgs.includes('-sn')) {
        ffmpegArgs.push('-sn');
      }
    } else {
      resolvedSubtitles.forEach((lane, outIdx) => {
        ffmpegArgs.push(`-c:s:${outIdx}`, subtitleOutputCodec(outputPath, subtitleLaneCodec(lane)) ?? 'copy');
        if (lane.language) {
          ffmpegArgs.push(`-metadata:s:s:${outIdx}`, `language=${lane.language}`);
        }
        if (lane.title) {
          ffmpegArgs.push(`-metadata:s:s:${outIdx}`, `title=${lane.title}`);
        }
        const flags: string[] = [];
        if (lane.isDefault) flags.push('default');
        if (lane.forced) flags.push('forced');
        ffmpegArgs.push(`-disposition:s:${outIdx}`, flags.length > 0 ? flags.join('+') : '0');
      });
    }
  }

  const timescale = videoTimescaleFor(outputInfo.fpsString, !!outputInfo.variableFrameRate);
  ffmpegArgs.push('-fps_mode:v:0', 'passthrough', '-enc_time_base:v:0', `1/${timescale}`);
  ffmpegArgs.push(...pixelFormatFixFor(ffmpegConfig.videoArgs ?? []));
  const frameRateFix = frameRateFixFor(ffmpegConfig.videoArgs ?? [], outputInfo.fpsString);
  if (frameRateFix) ffmpegArgs.push('-bsf:v:0', frameRateFix);
  if (MOV_FAMILY.has(path.extname(outputPath).toLowerCase())) {
    ffmpegArgs.push('-video_track_timescale', `${timescale}`);
  }

  if (ffmpegConfig.preserveAspectRatio && metadata.dar) {
    ffmpegArgs.push('-aspect', metadata.dar);
  }
  if (ffmpegConfig.copyMetadata && !timeline) {
    ffmpegArgs.push('-map_metadata', '1');
  }
  // MP4 and MOV get their index at the front, so playback can start before
  // the whole file is read, unless the encoding arguments set movflags themselves.
  const movflags = movflagsFor(outputPath, ffmpegConfig);
  if (movflags.length > 0) {
    ffmpegArgs.push('-movflags', movflags.join(','));
  }

  ffmpegArgs.push('-y', outputPath);

  if (input.previewEnabled === false) return ffmpegArgs;

  // Preview output: JPEG frames to stdout
  ffmpegArgs.push('-map', '0:v:0');
  const height = Math.max(180, Math.min(1080, Math.floor((input.previewHeight ?? 720) / 2) * 2));
  const previewFps = Math.max(0.1, Math.min(5, input.previewFps ?? 1));
  ffmpegArgs.push('-vf', `fps=${previewFps},scale=-2:${height}`); // 1 fps preview, max height 720p
  ffmpegArgs.push('-f', 'image2pipe');
  ffmpegArgs.push('-c:v', 'mjpeg');
  ffmpegArgs.push('-pix_fmt', 'yuvj422p'); // YUV422 with full range
  ffmpegArgs.push('-q:v', '1'); // Quality 1 = highest quality (100%)
  ffmpegArgs.push('pipe:1');

  return ffmpegArgs;
}

/** The movflags for the main output. */
export function movflagsFor(outputPath: string, ffmpegConfig: Partial<FFmpegConfig>): string[] {
  const movflags = [...(ffmpegConfig.movflags ?? [])];
  if (ffmpegConfig.fastStart !== false && MOV_FAMILY.has(path.extname(outputPath).toLowerCase()) && !ffmpegConfig.videoArgs?.includes('-movflags')
    && !movflags.includes('+faststart')) {
    movflags.push('+faststart');
  }
  return movflags;
}

/** Bare flags a profile's encoder run drops: it has no audio, subtitles or file. */
const PROFILE_DROPPED_FLAGS = new Set(['-an', '-sn', '-dn', '-y', '-n']);
/** Flags with a value that are about tracks, the container or the file, not the video encode. */
const PROFILE_DROPPED_VALUE_FLAGS = new Set([
  ...GLOBAL_AUDIO_VALUE_FLAGS,
  '-movflags', '-map', '-map_metadata', '-map_chapters', '-f', '-c:s', '-scodec', '-metadata', '-disposition',
  '-fps_mode', '-enc_time_base', '-video_track_timescale',
]);
/** The same for one stream: `-c:a:0 aac`, `-metadata:s:a:1 language=eng`, `-disposition:s:0 default`. */
const PROFILE_DROPPED_STREAM_FLAG = /^-(?:c|codec|b|ab|ac|ar|af|filter|q|metadata|disposition)(?::s)?:[as](?::\d+)?$/;

/**
 * The user's video encoding arguments for a profile's encoder run, with
 * everything about audio, subtitles, the container and the file taken out.
 * In both encoding modes: renders strip audio flags in simple mode only.
 */
export function profileVideoArgs(videoArgs: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < videoArgs.length; i++) {
    const token = videoArgs[i];
    if (PROFILE_DROPPED_FLAGS.has(token)) continue;
    if (PROFILE_DROPPED_VALUE_FLAGS.has(token) || PROFILE_DROPPED_STREAM_FLAG.test(token) || /^-fps_mode:v/.test(token) || /^-enc_time_base:v/.test(token)) {
      i++;
      continue;
    }
    kept.push(token);
  }
  return kept;
}

/**
 * ffmpeg for a profile's encoder run: the Matroska stream from vspipe, the
 * user's video encode, no audio or subtitles, into the null muxer. No
 * preview. The timestamps pass through as in a render.
 */
export function profileEncoderArgs(outputInfo: OutputInfo, videoArgs: string[]): string[] {
  return [
    '-hide_banner', '-nostats', '-loglevel', 'warning', ...pipeInputArgs(outputInfo),
    '-map', '0:v:0', ...profileVideoArgs(videoArgs), ...pixelFormatFixFor(videoArgs), '-fps_mode:v:0', 'passthrough',
    '-an', '-sn', '-f', 'null', '-',
  ];
}
