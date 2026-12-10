// electron/outputTracks.ts
//
// What each audio and subtitle track becomes in the output file: for the
// render (ffmpegPipeArgs.ts, timelineTracks.ts) and for the panels that say
// what will happen, so the two never disagree. Pure, so the renderer can
// import it (src/rendererImports.test.ts).

import type { ResolvedAudioLane, TrackAudioCodec } from './mediaTracks';
import { LOSSY_TRACK_AUDIO_CODECS } from './mediaTracks';

/** The extension of an output path, or a bare format name, lower case and without the dot. */
function extensionOf(output: string): string {
  const match = output.match(/\.([^./\\]+)$/);
  return (match ? match[1] : output).toLowerCase();
}

/** Containers of the MP4 family: their only text subtitle format is mov_text. */
const MOV_FAMILY = new Set(['mp4', 'm4v', 'mov']);

/* ------------------------------------------------------------------ */
/* Subtitles                                                           */
/* ------------------------------------------------------------------ */

/** Text subtitle codecs: they can be retimed, drawn by libass, and converted to another text format. */
export function isTextSubtitle(codec: string | undefined): boolean {
  return ['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'vtt', 'mov_text', 'text'].includes((codec ?? '').toLowerCase());
}

/**
 * How a subtitle track goes into the output: copied as it is, converted to
 * the one text format the container takes (mov_text in MP4 and MOV, WebVTT
 * in WebM), or null when the container cannot hold it at all (picture
 * subtitles in any of those). A track whose codec is not known is taken as
 * text: SRT is by far the most common added file.
 */
export function subtitleOutputCodec(output: string, codec: string | undefined): 'copy' | 'mov_text' | 'webvtt' | null {
  const ext = extensionOf(output);
  const text = codec === undefined || isTextSubtitle(codec);
  if (MOV_FAMILY.has(ext)) return text ? 'mov_text' : null;
  if (ext === 'webm') return text ? 'webvtt' : null;
  return 'copy';
}

/* ------------------------------------------------------------------ */
/* Audio on an edited timeline                                         */
/* ------------------------------------------------------------------ */

/** How the timeline's audio is encoded where a track says Copy. */
export interface TimelineAudioEncoding {
  /** ffmpeg's encoder name. */
  codec: string;
  /** Absent for a lossless codec. */
  bitrateKbps?: number;
  channels: number;
  sampleRate: number;
}

const LAYOUT_CHANNELS = new Set([1, 2, 6, 8]);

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
  const channels = defaults?.audioChannels && LAYOUT_CHANNELS.has(defaults.audioChannels) ? defaults.audioChannels : 2;
  if (extensionOf(outputPath) === 'webm') {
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

const ffmpegAudioEncoder = (codec: TrackAudioCodec) => (codec === 'opus' ? 'libopus' : codec);

/**
 * What one track of an edited timeline is encoded as: its own codec when it
 * is set to encode, the run's fallback (timelineAudioEncoding) when it is
 * set to Copy, Opus in WebM. `codec` is ffmpeg's encoder name; `bitrateKbps`
 * is absent for a lossless codec.
 */
export function cutAudioEncoding(
  lane: Pick<ResolvedAudioLane, 'effectiveAction' | 'codec' | 'bitrateKbps'>,
  outputPath: string,
  fallback: TimelineAudioEncoding,
): { codec: string; bitrateKbps?: number } {
  if (extensionOf(outputPath) === 'webm') {
    return { codec: 'libopus', ...(fallback.bitrateKbps ? { bitrateKbps: fallback.bitrateKbps } : {}) };
  }
  if (lane.effectiveAction === 'encode') {
    const codec = lane.codec ?? 'aac';
    return {
      codec: ffmpegAudioEncoder(codec),
      ...(LOSSY_TRACK_AUDIO_CODECS.has(codec) && lane.bitrateKbps ? { bitrateKbps: lane.bitrateKbps } : {}),
    };
  }
  return { codec: fallback.codec, ...(fallback.codec !== 'flac' && fallback.bitrateKbps ? { bitrateKbps: fallback.bitrateKbps } : {}) };
}

/** An ffmpeg audio encoder or codec name as people read it: AAC, Opus, FLAC, AC-3, PCM. */
export function audioCodecName(codec: string): string {
  switch (codec.toLowerCase()) {
    case 'aac': return 'AAC';
    case 'opus': case 'libopus': return 'Opus';
    case 'flac': return 'FLAC';
    case 'ac3': return 'AC-3';
    case 'eac3': return 'E-AC-3';
    case 'pcm_s16le': return 'PCM';
    case 'mp3': case 'libmp3lame': return 'MP3';
    case 'vorbis': case 'libvorbis': return 'Vorbis';
    default: return codec.toUpperCase();
  }
}

/* ------------------------------------------------------------------ */
/* Combinations that always fail                                       */
/* ------------------------------------------------------------------ */

/** Audio codecs MOV cannot hold (FFmpeg: "only supported in MP4"). */
const NOT_IN_MOV = new Set(['flac', 'opus', 'libopus']);

/**
 * Why this output cannot be written, in plain sentences, or none. Only the
 * combinations FFmpeg always refuses: MOV holds no AV1 video and no FLAC or
 * Opus audio. `videoEncoder` is the -c:v of the run; `audioCodecs` what each
 * kept audio track is written as (its own codec when copied).
 */
export function outputContainerProblems(params: {
  output: string;
  videoEncoder: string | null | undefined;
  audioCodecs: Array<string | undefined>;
}): string[] {
  const ext = extensionOf(params.output);
  if (ext !== 'mov') return [];
  const problems: string[] = [];
  if (params.videoEncoder && /av1/i.test(params.videoEncoder)) {
    problems.push('MOV can\'t hold AV1 video. Choose MP4 or MKV as the format, or another video codec.');
  }
  const refused = [...new Set(params.audioCodecs
    .filter((codec): codec is string => !!codec && NOT_IN_MOV.has(codec.toLowerCase()))
    .map(audioCodecName))];
  if (refused.length > 0) {
    problems.push(`MOV can't hold ${refused.join(' or ')} audio. Choose MP4 or MKV as the format, or set those audio tracks to AAC in Audio & Subtitles.`);
  }
  return problems;
}

/**
 * What each kept audio track is written as, for outputContainerProblems: on
 * an edited timeline what cutAudioEncoding says, otherwise its encode codec,
 * or the codec of its source when copied.
 */
export function writtenAudioCodecs(
  lanes: ResolvedAudioLane[],
  timeline: { outputPath: string; fallback: TimelineAudioEncoding | null } | null,
): Array<string | undefined> {
  return lanes.filter(lane => lane.enabled).map(lane => {
    if (timeline) return timeline.fallback ? cutAudioEncoding(lane, timeline.outputPath, timeline.fallback).codec : undefined;
    if (lane.effectiveAction === 'encode') return lane.codec ?? 'aac';
    return lane.sourceTrack?.codec ?? lane.external?.probed?.codec;
  });
}
