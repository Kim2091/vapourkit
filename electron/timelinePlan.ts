// electron/timelinePlan.ts
//
// An edited timeline on its way to a render. The renderer sends a plan (the
// stretches of its sources, in order); this turns it into the two things a
// run needs: the lines of the script that assemble the picture
// (vk_runtime.vk_timeline), and ffmpeg's arguments that cut the sound the
// same way. No I/O and no app state, so both are pinned by tests.
//
// The picture is the authority on timing. The app knows a source's frame
// rate only to two decimals, so it cannot say where frame 1000 falls in a
// source's audio; the script can, and writes what it cut - each stretch's
// start in its source and its duration, in seconds - beside itself (the
// "edl"). The audio is cut from that, never from the plan.

import type { TimelinePlan } from './ipc/types';
import { pyPath } from './pythonLiteral';

export type { TimelinePlan, TimelinePlanItem } from './ipc/types';

/** Where a generated script writes what its timeline cut, beside the script. */
export function timelineEdlPathFor(scriptPath: string): string {
  return scriptPath.replace(/\.vpy$/i, '') + '.timeline.json';
}

/** The source the template opens for a timeline: its first clip's. */
export function timelineFirstSource(plan: TimelinePlan): string | null {
  return plan.items.find(item => item.path !== null)?.path ?? null;
}

/**
 * The plan with what cannot be rendered refused: a timeline of gaps only, or
 * a clip with no frames. The IPC schema has already checked the shapes.
 */
export function checkTimelinePlan(plan: TimelinePlan): TimelinePlan {
  if (!plan.items.some(item => item.path !== null)) {
    throw new Error('The timeline has no clips on it. Add a clip, or close the timeline to process the loaded video.');
  }
  plan.items.forEach((item, at) => {
    if (item.path !== null && item.out <= item.in) {
      throw new Error(`Clip ${at + 1} on the timeline is empty (frames ${item.in} to ${item.out}). Remove it and add it again.`);
    }
  });
  return plan;
}

/**
 * The script lines that replace the template's one source with the timeline.
 * They run where the steps would start, so `clip` is the first clip's source
 * as the template prepared it, and everything after - validation's trim, the
 * steps, the output conversion - meets the timeline as it would one video.
 *
 * The source timecodes are cleared because they describe one file: the
 * template's last line would otherwise give the output that file's variable
 * frame timing, and a timeline has a constant rate.
 */
export function timelineScriptCode(plan: TimelinePlan, platform: NodeJS.Platform, edlPath: string | null): string {
  checkTimelinePlan(plan);
  const items = plan.items.map(item => item.path === null
    ? `    (None, 0, 0, ${item.length}),`
    : `    (${pyPath(item.path, platform)}, ${item.in}, ${item.out}, ${item.length}),`);
  let code = '# Timeline: the edit, assembled from its sources in place of the one video\n';
  code += 'from vk_runtime import vk_timeline\n';
  code += 'clip = vk_timeline(clip, globals(), [\n';
  code += items.join('\n') + '\n';
  code += `], ${plan.width}, ${plan.height}, ${plan.fps}${edlPath ? `, edl=${pyPath(edlPath, platform)}` : ''})\n`;
  code += 'original_clip = clip\n';
  code += 'vk_source_fps = clip.fps\n';
  code += 'source_timecodes = ""\n\n';
  return code;
}

/** One stretch as the script cut it. A gap has no path and no start. */
export interface TimelineCut {
  path: string | null;
  /** Where the stretch starts in its source, in seconds of that source's own timestamps. */
  start: number;
  /** How long it runs on the timeline, in seconds. */
  duration: number;
}

export interface TimelineEdl {
  fps: [number, number];
  frames: number;
  items: TimelineCut[];
}

/** What the script wrote, or null when the text is not that. */
export function parseTimelineEdl(text: string): TimelineEdl | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const { fps, frames, items } = raw as { fps?: unknown; frames?: unknown; items?: unknown };
  if (!Array.isArray(fps) || fps.length !== 2 || !fps.every(n => typeof n === 'number' && n > 0)) return null;
  if (!Array.isArray(items) || items.length === 0) return null;
  const cuts: TimelineCut[] = [];
  for (const item of items as { path?: unknown; start?: unknown; duration?: unknown }[]) {
    if (typeof item !== 'object' || item === null) return null;
    if (typeof item.duration !== 'number' || !(item.duration > 0)) return null;
    if (item.path === null || item.path === undefined) {
      cuts.push({ path: null, start: 0, duration: item.duration });
    } else if (typeof item.path === 'string' && typeof item.start === 'number' && item.start >= 0) {
      cuts.push({ path: item.path, start: item.start, duration: item.duration });
    } else {
      return null;
    }
  }
  return { fps: [fps[0] as number, fps[1] as number], frames: typeof frames === 'number' ? frames : 0, items: cuts };
}

/** What the audio cut needs to know about one source file. */
export interface TimelineAudioSource {
  hasAudio: boolean;
  /** The file's start time (ffmpeg's "start:"), which an input -ss counts from. */
  formatStart: number | null;
}

/** How the timeline's one audio track is encoded. */
export interface TimelineAudioEncoding {
  /** ffmpeg's encoder name. */
  codec: string;
  /** Absent for a lossless codec. */
  bitrateKbps?: number;
  channels: number;
  sampleRate: number;
}

/** ffmpeg's arguments for a timeline's audio, for buildPipeFFmpegArgs to place. */
export interface TimelineAudio {
  /** The inputs, one per stretch that has sound; the first is ffmpeg's input 1. */
  inputArgs: string[];
  filterComplex: string;
  /** The filter graph's output, as -map takes it. */
  outputLabel: string;
  codecArgs: string[];
}

const LAYOUTS: Record<number, string> = { 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' };

/**
 * The encoding for a timeline's audio. The sound of an edit is always made
 * new (cut, padded, joined), so it cannot be copied: Copy becomes AAC, or
 * Opus in WebM, which takes nothing else. None stays none (null).
 */
export function timelineAudioEncoding(
  outputPath: string,
  defaults?: { audioCodec?: 'copy' | 'aac' | 'ac3' | 'flac' | 'none'; audioBitrateKbps?: number; audioChannels?: number },
): TimelineAudioEncoding | null {
  if (defaults?.audioCodec === 'none') return null;
  const channels = defaults?.audioChannels && LAYOUTS[defaults.audioChannels] ? defaults.audioChannels : 2;
  if (/\.webm$/i.test(outputPath)) {
    return { codec: 'libopus', bitrateKbps: defaults?.audioBitrateKbps ?? 160, channels, sampleRate: 48000 };
  }
  const codec = defaults?.audioCodec === 'ac3' || defaults?.audioCodec === 'flac' ? defaults.audioCodec : 'aac';
  return {
    codec,
    ...(codec === 'flac' ? {} : { bitrateKbps: defaults?.audioBitrateKbps ?? 192 }),
    channels,
    sampleRate: 48000,
  };
}

/** Starts closer to a file's own start than this are not sought to. */
const MIN_SEEK = 0.0005;

/**
 * The audio of a timeline: each stretch's sound cut from its source's first
 * audio track, silence for a gap or a source with no sound, every piece made
 * exactly as long as its picture and joined in order. Null when nothing on
 * the timeline has sound, or the encoding is none.
 *
 * Each stretch is an input of its own, sought to its start, so a cut late in
 * a long file is not decoded from the beginning. Every piece is padded and
 * then trimmed to its duration: audio rarely ends where a frame does, and a
 * few missing samples at each cut would add up to drift down the timeline.
 */
export function timelineAudioFor(
  edl: TimelineEdl,
  sourceOf: (path: string) => TimelineAudioSource | undefined,
  encoding: TimelineAudioEncoding | null,
): TimelineAudio | null {
  if (!encoding) return null;
  const sounding = (cut: TimelineCut) => cut.path !== null && !!sourceOf(cut.path)?.hasAudio;
  if (!edl.items.some(sounding)) return null;

  // Neighbouring silences are one piece.
  const pieces: TimelineCut[] = [];
  for (const cut of edl.items) {
    const last = pieces[pieces.length - 1];
    if (!sounding(cut) && last && last.path === null) last.duration += cut.duration;
    else pieces.push(sounding(cut) ? { ...cut } : { path: null, start: 0, duration: cut.duration });
  }

  const layout = LAYOUTS[encoding.channels] ?? 'stereo';
  const rate = encoding.sampleRate;
  const inputArgs: string[] = [];
  const chains: string[] = [];
  let input = 1;
  pieces.forEach((piece, at) => {
    const length = piece.duration.toFixed(6);
    const label = pieces.length === 1 ? '[vkaudio]' : `[vka${at}]`;
    if (piece.path === null) {
      chains.push(`anullsrc=r=${rate}:cl=${layout},atrim=end=${length}${label}`);
      return;
    }
    const seek = piece.start - (sourceOf(piece.path)?.formatStart ?? 0);
    if (seek >= MIN_SEEK) inputArgs.push('-ss', seek.toFixed(6));
    inputArgs.push('-t', length, '-vn', '-sn', '-dn', '-i', piece.path);
    chains.push(
      `[${input}:a:0]aresample=${rate}:async=1:first_pts=0,`
      + `aformat=sample_fmts=fltp:channel_layouts=${layout},`
      + `apad=whole_dur=${length},atrim=end=${length},asetpts=PTS-STARTPTS${label}`,
    );
    input++;
  });
  if (pieces.length > 1) {
    chains.push(`${pieces.map((_piece, at) => `[vka${at}]`).join('')}concat=n=${pieces.length}:v=0:a=1[vkaudio]`);
  }

  const codecArgs = ['-c:a', encoding.codec];
  if (encoding.bitrateKbps) codecArgs.push('-b:a', `${encoding.bitrateKbps}k`);
  return { inputArgs, filterComplex: chains.join(';'), outputLabel: '[vkaudio]', codecArgs };
}

/** A clip that runs its own workflow, where it sits on the timeline. */
export interface TimelineCustomClip {
  /** 1-based, counting clips only, as the timeline labels them. */
  number: number;
  /** Its frames on the timeline, [start, end). */
  start: number;
  end: number;
  workflow: object[];
}

/** The clips with their own workflow, in order, with their place on the timeline. */
export function timelineCustomClips(plan: TimelinePlan): TimelineCustomClip[] {
  const out: TimelineCustomClip[] = [];
  let at = 0;
  let number = 0;
  for (const item of plan.items) {
    if (item.path !== null) number += 1;
    if (item.path !== null && item.workflow) {
      out.push({ number, start: at, end: at + item.length, workflow: item.workflow });
    }
    at += item.length;
  }
  return out;
}
