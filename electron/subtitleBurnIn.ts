// electron/subtitleBurnIn.ts
//
// Subtitles drawn into the picture at the encode, after every step of the
// workflow, so they land on the upscaled frame at its own resolution and
// nothing in the chain (a sharpen, an upscaler) works on the letters.
//
// Text subtitles (SRT, ASS, WebVTT) are extracted beside the script and drawn
// by libass (ffmpeg's `subtitles` filter). ffmpeg runs in the script's folder
// and is handed the file's bare name, so no path, with its drive colon or a
// quote in a user name, ever has to survive filter-graph escaping. Picture
// subtitles (PGS, VobSub, DVB) are laid over the picture with `overlay`,
// scaled from the source's frame to the output's. Pure: upscaleHandlers
// writes the file, ffmpegPipeArgs places what this returns.

import * as path from 'path';

/** What to draw, as upscaleHandlers prepared it. */
export type BurnIn =
  | {
    kind: 'text';
    /** The extracted subtitles, beside the script (ffmpeg's working folder). */
    file: string;
    /** The track's delay: positive shows each line later. */
    delayMs: number;
    /** The fonts the file carried for a styled track, beside the script, for libass. */
    fontsDir?: string;
  }
  | {
    kind: 'picture';
    /** The file the subtitle stream is in: the source, or an added file. */
    path: string;
    /** Which subtitle stream of that file (0:s:N). */
    ordinal: number;
    delayMs: number;
  };

/** Where a run's burn-in subtitles are written, beside its script. */
export function burnInPathFor(scriptPath: string, format: 'srt' | 'ass'): string {
  return path.join(path.dirname(scriptPath), `${path.basename(scriptPath)}.burn.${format}`);
}

/** Where the fonts a burned-in styled track names are put, beside the script. */
export function burnInFontsDirFor(scriptPath: string): string {
  return path.join(path.dirname(scriptPath), `${path.basename(scriptPath)}.burn.fonts`);
}

const FONT_EXTENSIONS = new Set(['ttf', 'otf', 'ttc', 'otc', 'woff', 'woff2']);

/**
 * The font attachments in `ffprobe -show_streams` JSON: each one's place
 * among the file's attachments (`-dump_attachment:t:N`) and the extension to
 * write it under. A Matroska file with styled subtitles carries the fonts
 * the styles name; libass, drawing an extracted copy, finds them only if
 * they are written out.
 */
export function fontAttachmentsOf(json: string): Array<{ index: number; ext: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  const streams = (parsed as { streams?: unknown })?.streams;
  if (!Array.isArray(streams)) return [];
  const fonts: Array<{ index: number; ext: string }> = [];
  let index = 0;
  for (const raw of streams) {
    if (!raw || typeof raw !== 'object' || (raw as { codec_type?: unknown }).codec_type !== 'attachment') continue;
    const tags = ((raw as { tags?: unknown }).tags ?? {}) as Record<string, unknown>;
    const mimetype = typeof tags.mimetype === 'string' ? tags.mimetype.toLowerCase() : '';
    const filename = typeof tags.filename === 'string' ? tags.filename.toLowerCase() : '';
    const fileExt = filename.includes('.') ? filename.slice(filename.lastIndexOf('.') + 1) : '';
    const isFont = FONT_EXTENSIONS.has(fileExt) || /font|truetype|opentype|sfnt/.test(mimetype);
    if (isFont) fonts.push({ index, ext: FONT_EXTENSIONS.has(fileExt) ? fileExt : /opentype|otf/.test(mimetype) ? 'otf' : 'ttf' });
    index++;
  }
  return fonts;
}

/**
 * The fonts to write, a batch per ffmpeg run: about 40 characters of
 * arguments each (bare names, in the fonts folder), so a batch stays near
 * 8,000 characters, well inside Windows' 32,767, however many fonts a file has.
 */
export function fontDumpBatches<T>(fonts: T[], size = 200): T[][] {
  const batches: T[][] = [];
  for (let at = 0; at < fonts.length; at += size) batches.push(fonts.slice(at, at + size));
  return batches;
}

const VIDEO_FILTER_FLAGS =new Set(['-vf', '-filter:v', '-filter:v:0']);

/**
 * The encoding arguments with their video filter taken out, and that filter.
 * A stream fed by a filter graph cannot also take -vf, so the burn-in graph
 * runs the user's filter (the BT.709 tags, a scale) itself, after drawing.
 */
export function takeVideoFilter(args: string[]): { rest: string[]; filter: string | null } {
  const rest: string[] = [];
  const filters: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (VIDEO_FILTER_FLAGS.has(args[i]) && i + 1 < args.length) {
      filters.push(args[++i]);
      continue;
    }
    rest.push(args[i]);
  }
  // ffmpeg keeps the last -vf it is given; so does this.
  return { rest, filter: filters.length > 0 ? filters[filters.length - 1] : null };
}

const seconds = (value: number) => value.toFixed(6);

/** `PTS` moved by `shift` seconds, as an ffmpeg expression. */
const movedPts = (shift: number) => (shift >= 0 ? `PTS+${seconds(shift)}/TB` : `PTS-${seconds(-shift)}/TB`);

/**
 * The graph that draws a text track onto input 0's video, ending at
 * `[vkburn]`. The picture's first frame is at 0, which is `start` seconds
 * into the source (a segment's in point; 0 for a whole video or a timeline,
 * whose subtitles were cut to its clock). The picture is moved onto the
 * subtitles' clock for libass and back, rather than the other way around,
 * because libass reads the file itself.
 */
export function textBurnInGraph(burn: Extract<BurnIn, { kind: 'text' }>, start: number, after: string | null): string {
  const shift = start - burn.delayMs / 1000;
  const name = path.basename(burn.file);
  const moved = Math.abs(shift) >= 0.0005;
  const chain = [
    ...(moved ? [`setpts=${movedPts(shift)}`] : []),
    `subtitles=filename=${name}${burn.fontsDir ? `:fontsdir=${path.basename(burn.fontsDir)}` : ''}`,
    ...(moved ? [`setpts=${movedPts(-shift)}`] : []),
    ...(after ? [after] : []),
  ];
  return `[0:v]${chain.join(',')}[vkburn]`;
}

/**
 * The graph that lays a picture subtitle stream (input `input`, its
 * subtitle stream `ordinal`) over input 0's video, scaled from the source
 * frame it was made for to the output's size ("WxH"; left as it is when unknown).
 */
export function pictureBurnInGraph(input: number, ordinal: number, size: string | null, after: string | null): string {
  const match = size?.match(/^(\d+)x(\d+)$/);
  const fit = match ? `scale=${match[1]}:${match[2]}` : 'null';
  return `[${input}:s:${ordinal}]${fit}[vkburnsub];`
    + `[0:v][vkburnsub]overlay=eof_action=pass:format=auto${after ? `,${after}` : ''}[vkburn]`;
}
