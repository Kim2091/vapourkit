// electron/timelineTracks.ts
//
// The audio and subtitle tracks of a timeline run: every enabled track of the
// video, cut where the picture was cut and joined, keeping what the Audio &
// Subtitles panel set for it (codec, gain, loudness, delay, language, title,
// default, forced). Pure, like timelinePlan.ts: the cuts come from the edl the
// script wrote, the lanes from resolveAudioTrackPlan / resolveSubtitleTrackPlan.
//
// A cut track is always new sound, so a track set to Copy is encoded with the
// run's default audio codec instead. Text subtitles are cut by retiming their
// cues (retimeSubtitles); image subtitles cannot be cut that way and are left
// out by the caller, which says so.

import * as path from 'path';
import { samePath } from './chainGraph';
import type { ResolvedAudioLane, ResolvedSubtitleLane, TrackAudioCodec } from './mediaTracks';
import { externalStreamIndex, holdsAttachments, LOSSY_TRACK_AUDIO_CODECS } from './mediaTracks';
import type { TimelineAudio, TimelineAudioEncoding, TimelineAudioSource, TimelineCut, TimelineEdl } from './timelinePlan';

const LAYOUTS: Record<number, string> = { 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' };
const MIN_SEEK = 0.0005;

/** A subtitle track already cut to the edit (retimeSubtitles), as a file to mux. */
export interface CutSubtitle {
  file: string;
  lane: ResolvedSubtitleLane;
  /**
   * For a styled (ASS) track: the file it came from (the video or an added
   * file), whose attached fonts go with it into a container that holds them.
   */
  fontsFrom?: string;
}

const codecName = (codec: TrackAudioCodec) => (codec === 'opus' ? 'libopus' : codec);

/**
 * A value as one filter option in a filter graph: escaped once for the
 * option parser and once more for the graph parser, both of which read a
 * backslash before any character as that character. A path keeps its drive
 * colon, backslashes, quotes, commas, brackets and spaces.
 */
export function filterArg(value: string): string {
  const escape = (text: string) => text.replace(/[\\':=,;[\]\s]/g, '\\$&');
  return escape(escape(value));
}

/**
 * ffmpeg's inputs, graph, maps and codecs for every enabled track of a
 * timeline. `audio` and `subtitles` are the enabled lanes, in output order.
 * Input 0 is the video pipe; the subtitle files start at 1. The audio is read
 * inside the graph (amovie), so the inputs do not grow with the edit; the
 * graph does, and goes to ffmpeg as a file (filterGraphFileArgs).
 */
export function timelineTracksFor(params: {
  edl: TimelineEdl;
  /** A clip's file, or an added audio file (only its formatStart is read). */
  sourceOf: (path: string) => TimelineAudioSource | undefined;
  audio: ResolvedAudioLane[];
  subtitles: CutSubtitle[];
  /** What a lane set to Copy is encoded as; null when the run has no audio. */
  fallback: TimelineAudioEncoding | null;
  outputPath: string;
}): TimelineAudio {
  const { edl, sourceOf, fallback, outputPath } = params;
  const webm = /\.webm$/i.test(outputPath);
  const inputArgs: string[] = [];
  const chains: string[] = [];
  const maps: string[] = [];
  const codecArgs: string[] = [];
  let nextInput = 1;

  const audio = fallback ? params.audio : [];
  audio.forEach((lane, out) => {
    const encode = lane.effectiveAction === 'encode';
    const codec: TrackAudioCodec = webm ? 'opus' : encode ? (lane.codec ?? 'aac') : 'aac';
    const ffCodec = encode || webm ? codecName(codec) : fallback!.codec;
    const channels = (encode && lane.channels) || lane.sourceTrack?.channels || fallback!.channels;
    const layout = LAYOUTS[channels] ?? 'stereo';
    const rate = fallback!.sampleRate;
    const external = lane.origin === 'external' && lane.external ? lane.external.path : null;
    const ordinal = lane.origin === 'external' && lane.external ? externalStreamIndex(lane.external) : (lane.ordinal ?? 0);
    const delay = lane.delayMs / 1000;

    const pieces: string[] = [];
    edl.items.forEach((cut: TimelineCut, at) => {
      const label = `[vk${out}p${at}]`;
      const length = cut.duration.toFixed(6);
      const file = cut.path === null ? null : external ?? cut.path;
      const source = cut.path === null ? undefined : external ? { hasAudio: true, formatStart: 0 } : sourceOf(cut.path);
      const missingStream = !external && source?.audioStreams !== undefined && ordinal >= source.audioStreams;
      // A delay moves the sound later: it is read from earlier in the file.
      const start = cut.start - delay;
      const seek = start - (source?.formatStart ?? 0);
      const lead = seek < 0 ? -seek : 0;
      if (file === null || !source?.hasAudio || missingStream || cut.duration - lead <= MIN_SEEK) {
        chains.push(`anullsrc=r=${rate}:cl=${layout},atrim=end=${length}${label}`);
        pieces.push(label);
        return;
      }
      // Each stretch reads its file through amovie inside the graph, which
      // goes to ffmpeg as a file: the command line stays the same length
      // however many stretches there are (one -i each passed Windows'
      // 32,767-character limit at about 90 clips). The seek and trims are the
      // ones an input's -ss/-t made: `seek` counts from the file's own start
      // (amovie adds it, as -ss does), and the stretch's first moment, in the
      // file's timestamps (`zero`), becomes zero. A stretch that starts
      // before the file has its first sound at `lead`, and aresample fills
      // the silence before it. An added file is read as timed from its
      // start, so its real start comes from its own probe.
      const fileStart = (external ? sourceOf(external)?.formatStart : source.formatStart) ?? 0;
      const zero = fileStart + seek;
      const options = [`filename=${filterArg(file)}`, `streams=${filterArg(`a:${ordinal}`)}`];
      if (seek >= MIN_SEEK) options.push(`seek_point=${seek.toFixed(6)}`);
      const trimStart = seek > 0 ? `start=${zero.toFixed(6)}:` : '';
      chains.push(
        `amovie=${options.join(':')},atrim=${trimStart}end=${(zero + cut.duration).toFixed(6)},`
        + `asetpts=PTS${zero < 0 ? '+' : '-'}${Math.abs(zero).toFixed(6)}/TB,`
        + `aresample=${rate}:async=1:first_pts=0,`
        + `aformat=sample_fmts=fltp:channel_layouts=${layout},`
        + `apad=whole_dur=${length},atrim=end=${length},asetpts=PTS-STARTPTS${label}`,
      );
      pieces.push(label);
    });
    const after: string[] = [];
    if (lane.gainDb !== 0) after.push(`volume=${lane.gainDb}dB`);
    if (lane.loudnessNorm) after.push('loudnorm=I=-16:TP=-1.5:LRA=11');
    const joined = pieces.length > 1 ? `${pieces.join('')}concat=n=${pieces.length}:v=0:a=1` : `${pieces[0]}anull`;
    chains.push(`${joined}${after.length ? `,${after.join(',')}` : ''}[vkaudio${out}]`);
    maps.push(`[vkaudio${out}]`);

    codecArgs.push(`-c:a:${out}`, ffCodec);
    const bitrate = encode && !webm ? lane.bitrateKbps : fallback!.bitrateKbps;
    if (bitrate && (encode && !webm ? LOSSY_TRACK_AUDIO_CODECS.has(codec) : ffCodec !== 'flac')) {
      codecArgs.push(`-b:a:${out}`, `${bitrate}k`);
    }
    if (lane.language) codecArgs.push(`-metadata:s:a:${out}`, `language=${lane.language}`);
    if (lane.title) codecArgs.push(`-metadata:s:a:${out}`, `title=${lane.title}`);
    codecArgs.push(`-disposition:a:${out}`, lane.isDefault ? 'default' : '0');
  });

  const subtitleCodec = /\.(mp4|m4v|mov)$/i.test(outputPath) ? 'mov_text' : webm ? 'webvtt' : 'copy';
  params.subtitles.forEach(({ file, lane }, out) => {
    const index = nextInput++;
    inputArgs.push('-i', file);
    maps.push(`${index}:s:0`);
    codecArgs.push(`-c:s:${out}`, subtitleCodec);
    if (lane.language) codecArgs.push(`-metadata:s:s:${out}`, `language=${lane.language}`);
    if (lane.title) codecArgs.push(`-metadata:s:s:${out}`, `title=${lane.title}`);
    const flags = [lane.isDefault ? 'default' : '', lane.forced ? 'forced' : ''].filter(Boolean);
    codecArgs.push(`-disposition:s:${out}`, flags.length ? flags.join('+') : '0');
  });

  // A styled track's fonts: the cut file is text only, so they come from
  // the file it was cut from, opened once (and read no further than its
  // header) for every kept track that names it.
  if (holdsAttachments(outputPath)) {
    const fontFiles: string[] = [];
    for (const { fontsFrom } of params.subtitles) {
      if (fontsFrom && !fontFiles.some(file => samePath(file, fontsFrom))) fontFiles.push(fontsFrom);
    }
    for (const file of fontFiles) {
      const index = nextInput++;
      inputArgs.push('-t', '0', '-i', file);
      maps.push(`${index}:t?`);
    }
    if (fontFiles.length > 0) codecArgs.push('-c:t', 'copy');
  }

  if (audio.length === 0) codecArgs.push('-an');
  if (params.subtitles.length === 0) codecArgs.push('-sn');
  return { inputArgs, filterComplex: chains.join(';'), maps, codecArgs };
}

/* ------------------------------------------------------------------ */
/* Subtitles                                                           */
/* ------------------------------------------------------------------ */

/** Text subtitle codecs that can be cut by retiming their cues. */
export function isTextSubtitle(codec: string | undefined): boolean {
  return ['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'vtt', 'mov_text', 'text'].includes((codec ?? '').toLowerCase());
}

/** What a text subtitle track is extracted as: ASS keeps its styling, everything else becomes SRT. */
export function subtitleExtractFormat(codec: string | undefined): 'ass' | 'srt' {
  const name = (codec ?? '').toLowerCase();
  return name === 'ass' || name === 'ssa' ? 'ass' : 'srt';
}

const srtTime = (t: number) => {
  const ms = Math.max(0, Math.round(t * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
};
const assTime = (t: number) => {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};
const parseClock = (text: string): number | null => {
  const match = text.trim().match(/^(\d+):(\d{1,2}):(\d{1,2})[,.](\d{1,3})$/);
  if (!match) return null;
  const fraction = Number(match[4]) / 10 ** match[4].length;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + fraction;
};

/**
 * Where a cue at [a, b) in the source lands on the edit: once for every kept
 * stretch it overlaps, clipped to it. Cues in removed parts land nowhere.
 */
function placeCue(a: number, b: number, edl: TimelineEdl, sourcePath: string): [number, number][] {
  const placed: [number, number][] = [];
  let at = 0;
  for (const cut of edl.items) {
    if (cut.path !== null && samePath(cut.path, sourcePath)) {
      const start = Math.max(a, cut.start);
      const end = Math.min(b, cut.start + cut.duration);
      if (end > start) {
        const from = at + start - cut.start;
        const to = at + end - cut.start;
        // A split that kept the moment either side joins back into one cue.
        const last = placed[placed.length - 1];
        if (last && Math.abs(last[1] - from) < 0.002) last[1] = to;
        else placed.push([from, to]);
      }
    }
    at += cut.duration;
  }
  return placed;
}

/**
 * How a subtitle track's cue times become the source's own timestamps, which
 * the edl counts in. ffmpeg writes an extracted track counted from the file's
 * start time (its "start:"), and an added file is timed the same way against
 * the loaded video, so that start is added back; the track's delay (the
 * Audio & Subtitles panel's sync offset) moves every cue later on top.
 */
export function subtitleCueShift(formatStart: number | null | undefined, delayMs: number): number {
  return (formatStart ?? 0) + delayMs / 1000;
}

/**
 * A text subtitle track cut to the edit: every cue moved to where its moment
 * is on the timeline, split where the edit splits it, dropped where the edit
 * dropped its picture. `text` is the track as ffmpeg extracted it; `shift`
 * (subtitleCueShift) is added to every cue to put it in the source's timestamps.
 */
export function retimeSubtitles(text: string, format: 'srt' | 'ass', edl: TimelineEdl, sourcePath: string, shift = 0): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (format === 'ass') {
    const out: string[] = [];
    for (const line of lines) {
      const match = line.match(/^(Dialogue:\s*[^,]*,)([^,]*),([^,]*),(.*)$/);
      if (!match) {
        out.push(line);
        continue;
      }
      const a = parseClock(match[2]);
      const b = parseClock(match[3]);
      if (a === null || b === null) continue;
      for (const [start, end] of placeCue(a + shift, b + shift, edl, sourcePath)) {
        out.push(`${match[1]}${assTime(start)},${assTime(end)},${match[4]}`);
      }
    }
    return out.join('\n');
  }

  const cues: { start: number; end: number; body: string[] }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const timing = lines[i].match(/^\s*(\S+)\s*-->\s*(\S+)/);
    if (!timing) continue;
    const a = parseClock(timing[1]);
    const b = parseClock(timing[2]);
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== '') body.push(lines[j++]);
    i = j;
    if (a === null || b === null) continue;
    for (const [start, end] of placeCue(a + shift, b + shift, edl, sourcePath)) cues.push({ start, end, body });
  }
  cues.sort((x, y) => x.start - y.start);
  return cues.map((cue, n) => `${n + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${cue.body.join('\n')}\n`).join('\n');
}

/** Where a cut subtitle track is written for the run, beside the script. */
export function cutSubtitlePathFor(scriptPath: string, index: number, format: 'srt' | 'ass'): string {
  return path.join(path.dirname(scriptPath), `${path.basename(scriptPath)}.sub${index}.${format}`);
}
