// electron/sourceTiming.ts

/**
 * Where a generated script's BestSource writes the source's timecodes (v2,
 * one frame start time in milliseconds per line), beside the script.
 */
export function timecodesPathFor(scriptPath: string): string {
  return scriptPath.replace(/\.vpy$/i, '') + '.timecodes.txt';
}

/**
 * Frame start times in seconds from the text of a timecodes v2 file (a
 * comment header, then one start time in milliseconds per frame). The list is
 * empty when the text holds none, or when any line is not a number.
 */
export function parseTimecodesV2(text: string): number[] {
  const times: number[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const ms = Number(line);
    if (!Number.isFinite(ms)) return [];
    times.push(ms / 1000);
  }
  return times;
}

export interface TimingSegment {
  enabled: boolean;
  startFrame: number;
  /** Exclusive; -1 means the end of the video. */
  endFrame: number;
}

/** Where the copied audio and subtitles start (input -ss) and how long they run (input -t), in seconds. */
export interface AudioTrim {
  start: number | null;
  duration: number | null;
  /** True when the times come from the source's own frame timestamps. */
  exact: boolean;
}

/** Offsets smaller than this are left alone; one audio sample at 48 kHz is about 0.02 ms. */
const MIN_OFFSET = 0.0005;

/**
 * The trim that lines the source's audio and subtitles up with the output
 * video, which starts at the first output frame and lasts until the frame
 * after the last.
 *
 * `frameTimes` are the source's frame start times as its container states
 * them. `formatStart` is the file's start time (ffmpeg's "start:"), the
 * earliest of its streams, which an input -ss counts from; a video that
 * starts after its audio needs the audio cut by the difference even in a full
 * run. Without frame times the trim falls back to frame / `fallbackFps`,
 * which is exact only for a constant frame rate.
 */
export function audioTrimFor(
  frameTimes: number[],
  formatStart: number | null,
  segment?: TimingSegment,
  fallbackFps?: number,
): AudioTrim {
  const useSegment = !!segment?.enabled;
  if (frameTimes.length > 0) {
    const first = useSegment ? Math.min(Math.max(segment!.startFrame, 0), frameTimes.length - 1) : 0;
    const startTime = frameTimes[first];
    const offset = startTime - (formatStart ?? 0);
    const end = useSegment && segment!.endFrame > 0 && segment!.endFrame < frameTimes.length
      ? frameTimes[segment!.endFrame]
      : null;
    return {
      start: offset >= MIN_OFFSET ? offset : null,
      duration: end !== null ? end - startTime : null,
      exact: true,
    };
  }
  if (useSegment && fallbackFps && fallbackFps > 0) {
    const start = segment!.startFrame / fallbackFps;
    const duration = segment!.endFrame > 0 ? (segment!.endFrame - segment!.startFrame) / fallbackFps : null;
    return { start, duration, exact: false };
  }
  return { start: null, duration: null, exact: false };
}

/**
 * The time base, as ticks per second, the encoder and an MP4/MOV track use
 * for the output video. A constant n/d rate gets a multiple of n of at least
 * 10000, as ffmpeg itself would choose, on which every frame lands exactly.
 * A variable rate, or a constant one whose numerator is too large for that,
 * gets microseconds, the resolution vspipe writes its timestamps in.
 */
export function videoTimescaleFor(fpsString: string | null, variableFrameRate: boolean): number {
  const MICROSECONDS = 1000000;
  const match = fpsString?.match(/^(\d+)\/(\d+)$/);
  if (variableFrameRate || !match) return MICROSECONDS;
  let timescale = parseInt(match[1], 10);
  if (timescale <= 0 || timescale > MICROSECONDS) return MICROSECONDS;
  while (timescale < 10000) timescale *= 2;
  return timescale;
}

/** The encoder the video arguments choose: the last -c:v (or a spelling of it). */
export function videoEncoderOf(videoArgs: readonly string[]): string | null {
  let encoder: string | null = null;
  videoArgs.forEach((arg, index) => {
    if (/^-(?:c|codec):v(?::0)?$|^-vcodec$/.test(arg) && index + 1 < videoArgs.length) encoder = videoArgs[index + 1];
  });
  return encoder;
}

/**
 * A bitstream filter that writes the output's real frame rate into an x264
 * stream's timing info, or null when none is needed.
 *
 * With passthrough timing, libx264 has no frame rate to go on and writes the
 * encoder time base (videoTimescaleFor) as the rate instead: a 24 fps run is
 * marked 12288 fps. Players follow the container's timestamps and never
 * notice, but BestSource takes the stream's word for it, so processing a
 * Vapourkit output again squeezed every frame into about a millisecond.
 * H.264 counts fields, so the tick rate is twice the frame rate. Only
 * libx264 is covered: x265 already writes the real rate. A variable rate
 * gets its average. Arguments that set a filter of their own are left alone.
 */
export function frameRateFixFor(videoArgs: readonly string[], fpsString: string | null): string | null {
  const encoder = videoEncoderOf(videoArgs);
  if (encoder !== 'libx264' && encoder !== 'libx264rgb') return null;
  if (videoArgs.some(arg => /^-(?:bsf|absf|vbsf)(?::v(?::0)?)?$/.test(arg))) return null;
  const match = fpsString?.match(/^(\d+)\/(\d+)$/);
  if (!match) return null;
  const num = parseInt(match[1], 10);
  const den = parseInt(match[2], 10);
  if (num <= 0 || den <= 0) return null;
  return `h264_metadata=tick_rate=${num * 2}/${den}`;
}

/** An exact frame rate, num/den frames a second. */
export interface FrameRate {
  num: number;
  den: number;
}

/** The rates sources usually have, as vk_runtime's _VK_COMMON_RATES lists them. */
const COMMON_RATES: FrameRate[] = [
  { num: 24000, den: 1001 }, { num: 24, den: 1 }, { num: 25, den: 1 }, { num: 30000, den: 1001 },
  { num: 30, den: 1 }, { num: 48, den: 1 }, { num: 50, den: 1 }, { num: 60000, den: 1001 },
  { num: 60, den: 1 }, { num: 120, den: 1 },
];

/**
 * The exact rate behind a rate the app shows rounded (23.98 for 24000/1001):
 * a common rate within 0.011 of it, otherwise the number itself in thousandths.
 */
export function exactRateFor(fps: number): FrameRate {
  for (const rate of COMMON_RATES) {
    if (Math.abs(rate.num / rate.den - fps) < 0.011) return rate;
  }
  return { num: Math.max(1, Math.round(fps * 1000)), den: 1000 };
}

/** The rate vspipe --info gives a clip ("FPS: 24000/1001 (23.976 fps)"), or null. */
export function parseVspipeRate(output: string): FrameRate | null {
  const match = output.match(/^FPS:\s*(\d+)\/(\d+)/m);
  if (!match) return null;
  const num = parseInt(match[1], 10);
  const den = parseInt(match[2], 10);
  return num > 0 && den > 0 ? { num, den } : null;
}

/**
 * The time, in seconds from the file's start, to give ffmpeg as an input -ss
 * so that the first frame it decodes is frame `frame` as BestSource (and so
 * every render) numbers the frames.
 *
 * ffmpeg's input seek drops every frame that starts before the time given and
 * counts the time from the file's start (`formatStart`). Aiming exactly at a
 * frame's start can land on the next frame when the times are rounded, so the
 * time aimed at is halfway between the frame's start and the previous frame's.
 * With the source's own frame start times (`frameTimes`, in seconds, as
 * BestSource writes them) this holds for a variable frame rate too; without
 * them the exact `rate` places the frame, which is right for a constant one.
 */
export function frameSeekTime(
  frame: number,
  frameTimes: readonly number[],
  formatStart: number | null,
  rate: FrameRate,
): number {
  const n = Math.max(0, Math.floor(frame));
  if (n === 0) return 0;
  if (frameTimes.length > 1) {
    const i = Math.min(n, frameTimes.length - 1);
    const origin = formatStart ?? frameTimes[0];
    return Math.max(0, (frameTimes[i - 1] + frameTimes[i]) / 2 - origin);
  }
  return Math.max(0, ((n - 0.5) * rate.den) / rate.num);
}
