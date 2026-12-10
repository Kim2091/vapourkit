/** Track ordinals are per type, so "first audio" can be applied across a batch. */
export interface ContainerTrack {
  type: 'audio' | 'subtitle';
  index: number;
  ordinal: number;
  codec: string;
  language?: string;
  title?: string;
  isDefault: boolean;
  forced: boolean;
  channels?: number;
  channelLayout?: string;
  sampleRate?: number;
  bitrateKbps?: number;
}

function findTagIgnoreCase(tags: Record<string, unknown>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(tags)) {
    if (k.toLowerCase() === target && typeof v === 'string') {
      const trimmed = v.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function findBpsTag(tags: Record<string, unknown>): number | undefined {
  const exact = findTagIgnoreCase(tags, 'bps');
  if (exact) {
    const parsed = Number(exact);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  for (const [k, v] of Object.entries(tags)) {
    if (/^bps[-_]/i.test(k) && (typeof v === 'string' || typeof v === 'number')) {
      const parsed = Number(v);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : undefined;
}

/**
 * Parses tracks from `ffprobe -v quiet -print_format json -show_streams` output.
 * Returns null when the input is not valid ffprobe stream JSON, or the parsed tracks.
 */
export function tryParseFfprobeTracks(jsonOutput: string): ContainerTrack[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonOutput);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { streams?: unknown }).streams)) {
    return null;
  }

  const streams = (parsed as { streams: unknown[] }).streams;
  const tracks: ContainerTrack[] = [];
  let audioOrdinal = 0;
  let subtitleOrdinal = 0;

  for (const raw of streams) {
    if (!raw || typeof raw !== 'object') continue;
    const stream = raw as Record<string, unknown>;
    if (stream.codec_type !== 'audio' && stream.codec_type !== 'subtitle') continue;

    const type: 'audio' | 'subtitle' = stream.codec_type;
    const ordinal = type === 'audio' ? audioOrdinal++ : subtitleOrdinal++;
    const index = typeof stream.index === 'number' && Number.isInteger(stream.index) && stream.index >= 0
      ? stream.index
      : tracks.length;
    const codec = typeof stream.codec_name === 'string' && stream.codec_name.trim()
      ? stream.codec_name.trim()
      : 'unknown';

    const tags = stream.tags && typeof stream.tags === 'object'
      ? stream.tags as Record<string, unknown>
      : {};
    const disposition = stream.disposition && typeof stream.disposition === 'object'
      ? stream.disposition as Record<string, unknown>
      : {};

    const language = findTagIgnoreCase(tags, 'language');
    const title = findTagIgnoreCase(tags, 'title');
    const channels = type === 'audio' ? parsePositiveInt(stream.channels) : undefined;
    const channelLayout = type === 'audio' && typeof stream.channel_layout === 'string' && stream.channel_layout.trim()
      ? stream.channel_layout.trim()
      : undefined;
    const sampleRate = type === 'audio' ? parsePositiveInt(stream.sample_rate) : undefined;
    const rawBps = parsePositiveInt(stream.bit_rate) ?? findBpsTag(tags);
    const bitrateKbps = rawBps !== undefined ? Math.max(1, Math.round(rawBps / 1000)) : undefined;

    tracks.push({
      type,
      index,
      ordinal,
      codec,
      ...(language ? { language } : {}),
      ...(title ? { title } : {}),
      isDefault: disposition.default === 1 || disposition.default === true,
      forced: disposition.forced === 1 || disposition.forced === true,
      ...(channels !== undefined ? { channels } : {}),
      ...(channelLayout ? { channelLayout } : {}),
      ...(sampleRate !== undefined ? { sampleRate } : {}),
      ...(bitrateKbps !== undefined ? { bitrateKbps } : {}),
    });
  }

  return tracks;
}

export function parseFfprobeTracks(jsonOutput: string): ContainerTrack[] {
  return tryParseFfprobeTracks(jsonOutput) ?? [];
}
export function parseContainerTracks(output: string): ContainerTrack[] {
  const tracks: ContainerTrack[] = [];
  let current: ContainerTrack | undefined;
  for (const line of output.split(/\r?\n/)) {
    if (/^\s*Stream #/.test(line)) {
      current = undefined;
      const match = /^\s*Stream #0:(\d+)(?:\[[^\]]+\])?(?:\(([^)]+)\))?[^\n]*?:\s*(Audio|Subtitle):\s*([^,\s]+)/i.exec(line);
      if (!match) continue;
      const type = match[3].toLowerCase() === 'audio' ? 'audio' : 'subtitle';
      current = { type, index: Number(match[1]), ordinal: tracks.filter(t => t.type === type).length,
        codec: match[4], ...(match[2] ? { language: match[2] } : {}),
        isDefault: /\(default\)/i.test(line), forced: /\(forced\)/i.test(line) };
      tracks.push(current);
    } else if (current) {
      const title = /^\s+title\s*:\s*(.+)$/i.exec(line);
      if (title) current.title = title[1].trim();
    }
  }
  return tracks;
}

/** undefined means keep all; an empty list means remove all tracks of this type. */
export function normalizeTrackSelection(value: unknown): number[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64 || !value.every(n => Number.isInteger(n) && n >= 0 && n < 1024)) return null;
  return [...new Set<number>(value)].sort((a, b) => a - b);
}

export type TrackAudioCodec = 'aac' | 'opus' | 'flac' | 'ac3' | 'pcm_s16le';
export const TRACK_AUDIO_CODECS: readonly TrackAudioCodec[] = ['aac', 'opus', 'flac', 'ac3', 'pcm_s16le'];
export const LOSSY_TRACK_AUDIO_CODECS: ReadonlySet<TrackAudioCodec> = new Set(['aac', 'opus', 'ac3']);
export const VALID_TRACK_CHANNELS: readonly number[] = [0, 1, 2, 6, 8];

export interface AudioTrackRule {
  ordinal: number;
  enabled: boolean;
  action: 'inherit' | 'copy' | 'encode';
  codec?: TrackAudioCodec;
  bitrateKbps?: number;
  channels?: number;
  gainDb?: number;
  loudnessNorm?: boolean;
  delayMs?: number;
  language?: string;
  title?: string;
  isDefault?: boolean;
}

export interface SubtitleTrackRule {
  ordinal: number;
  enabled: boolean;
  delayMs?: number;
  language?: string;
  title?: string;
  isDefault?: boolean;
  forced?: boolean;
  /** Drawn into the picture instead of kept as a track. One track at most is. */
  burnIn?: boolean;
}

export type ExternalTrackProbed = Pick<
  ContainerTrack,
  'codec' | 'channels' | 'channelLayout' | 'sampleRate' | 'bitrateKbps' | 'language' | 'title'
>;

export interface ExternalTrack {
  id: string;
  type: 'audio' | 'subtitle';
  path: string;
  /**
   * Which stream of its type in the file (`N:a:k` / `N:s:k`). A file with
   * several streams is added as one track per stream; tracks saved before
   * that have none, and mean the file's first.
   */
  streamIndex?: number;
  enabled: boolean;
  action?: 'copy' | 'encode';
  codec?: TrackAudioCodec;
  bitrateKbps?: number;
  channels?: number;
  gainDb?: number;
  loudnessNorm?: boolean;
  delayMs?: number;
  language?: string;
  title?: string;
  isDefault?: boolean;
  forced?: boolean;
  /** A subtitle file drawn into the picture (SubtitleTrackRule.burnIn). */
  burnIn?: boolean;
  probed?: ExternalTrackProbed;
}

export interface TrackEncodingDefaults {
  mode: 'simple' | 'advanced';
  audioCodec?: 'copy' | 'aac' | 'ac3' | 'flac' | 'none';
  audioBitrateKbps?: number;
  audioChannels?: number;
}

export interface ResolvedAudioLane {
  token: string;
  origin: 'source' | 'external';
  ordinal?: number;
  external?: ExternalTrack;
  sourceTrack?: ContainerTrack;
  enabled: boolean;
  inheritMutedByGlobal: boolean;
  configuredAction: 'inherit' | 'copy' | 'encode';
  effectiveAction: 'copy' | 'encode';
  autoEncodedForDsp: boolean;
  codec?: TrackAudioCodec;
  bitrateKbps?: number;
  channels?: number;
  gainDb: number;
  loudnessNorm: boolean;
  delayMs: number;
  language?: string;
  title?: string;
  isDefault: boolean;
}

export interface ResolvedSubtitleLane {
  token: string;
  origin: 'source' | 'external';
  ordinal?: number;
  external?: ExternalTrack;
  sourceTrack?: ContainerTrack;
  enabled: boolean;
  delayMs: number;
  language?: string;
  title?: string;
  isDefault: boolean;
  forced: boolean;
  /**
   * Drawn into the picture, not muxed. Only the first enabled track asking
   * for it gets it: two sets of words on the picture at once is not a
   * setting anyone means, so the rest are kept as tracks.
   */
  burnIn: boolean;
}

const TRACK_LANGUAGE_RE = /^[a-zA-Z0-9_-]{1,16}$/;
const TRACK_ORDER_TOKEN_RE = /^(?:src:\d+|ext:.+)$/;

export function sanitizeTrackLanguage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return TRACK_LANGUAGE_RE.test(trimmed) ? trimmed : undefined;
}

export function sanitizeTrackTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\r\n\0]/g, ' ').trim().slice(0, 120);
  return cleaned.length > 0 ? cleaned : undefined;
}

function clampGainDb(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const clamped = Math.max(-24, Math.min(24, value));
  return Math.round(clamped * 10) / 10;
}

function clampDelayMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(-60000, Math.min(60000, Math.round(value)));
}

function clampBitrateKbps(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(32, Math.min(1536, Math.round(value)));
}

function normalizeAudioCommon(raw: Record<string, unknown>): {
  codec?: TrackAudioCodec;
  bitrateKbps?: number;
  channels?: number;
  gainDb?: number;
  loudnessNorm?: boolean;
  delayMs?: number;
  language?: string;
  title?: string;
  isDefault?: boolean;
} {
  const codec = TRACK_AUDIO_CODECS.includes(raw.codec as TrackAudioCodec)
    ? raw.codec as TrackAudioCodec
    : undefined;
  const bitrateKbps = clampBitrateKbps(raw.bitrateKbps);
  const channels = typeof raw.channels === 'number' && VALID_TRACK_CHANNELS.includes(raw.channels)
    ? raw.channels
    : undefined;
  const gainDb = clampGainDb(raw.gainDb);
  const loudnessNorm = typeof raw.loudnessNorm === 'boolean' ? raw.loudnessNorm : undefined;
  const delayMs = clampDelayMs(raw.delayMs);
  const language = sanitizeTrackLanguage(raw.language);
  const title = sanitizeTrackTitle(raw.title);
  const isDefault = typeof raw.isDefault === 'boolean' ? raw.isDefault : undefined;
  return {
    ...(codec !== undefined ? { codec } : {}),
    ...(bitrateKbps !== undefined ? { bitrateKbps } : {}),
    ...(channels !== undefined ? { channels } : {}),
    ...(gainDb !== undefined ? { gainDb } : {}),
    ...(loudnessNorm !== undefined ? { loudnessNorm } : {}),
    ...(delayMs !== undefined ? { delayMs } : {}),
    ...(language !== undefined ? { language } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(isDefault !== undefined ? { isDefault } : {}),
  };
}

export function normalizeAudioTrackRules(value: unknown): AudioTrackRule[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64) return null;
  const byOrdinal = new Map<number, AudioTrackRule>();
  for (const item of value) {
    if (!item || typeof item !== 'object') return null;
    const raw = item as Record<string, unknown>;
    if (typeof raw.ordinal !== 'number' || !Number.isInteger(raw.ordinal) || raw.ordinal < 0 || raw.ordinal >= 1024) {
      return null;
    }
    const action = raw.action === 'copy' || raw.action === 'encode' || raw.action === 'inherit'
      ? raw.action
      : 'inherit';
    byOrdinal.set(raw.ordinal, {
      ordinal: raw.ordinal,
      enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
      action,
      ...normalizeAudioCommon(raw),
    });
  }
  return [...byOrdinal.values()].sort((a, b) => a.ordinal - b.ordinal);
}

export function normalizeSubtitleTrackRules(value: unknown): SubtitleTrackRule[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64) return null;
  const byOrdinal = new Map<number, SubtitleTrackRule>();
  for (const item of value) {
    if (!item || typeof item !== 'object') return null;
    const raw = item as Record<string, unknown>;
    if (typeof raw.ordinal !== 'number' || !Number.isInteger(raw.ordinal) || raw.ordinal < 0 || raw.ordinal >= 1024) {
      return null;
    }
    const delayMs = clampDelayMs(raw.delayMs);
    const language = sanitizeTrackLanguage(raw.language);
    const title = sanitizeTrackTitle(raw.title);
    byOrdinal.set(raw.ordinal, {
      ordinal: raw.ordinal,
      enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
      ...(delayMs !== undefined ? { delayMs } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(typeof raw.isDefault === 'boolean' ? { isDefault: raw.isDefault } : {}),
      ...(typeof raw.forced === 'boolean' ? { forced: raw.forced } : {}),
      ...(raw.burnIn === true ? { burnIn: true } : {}),
    });
  }
  return [...byOrdinal.values()].sort((a, b) => a.ordinal - b.ordinal);
}

/** One audio or subtitle stream of a file the user picked to add. */
export interface ExternalStreamPick {
  type: 'audio' | 'subtitle';
  /** Its place among the file's streams of its type. */
  streamIndex: number;
  probed?: ExternalTrackProbed;
  isDefault: boolean;
  forced: boolean;
}

/** A file the user picked to add, with every audio and subtitle stream in it. */
export interface ExternalFilePick {
  path: string;
  streams: ExternalStreamPick[];
}

export function externalProbedOf(track: ContainerTrack): ExternalTrackProbed {
  return {
    codec: track.codec,
    ...(track.channels !== undefined ? { channels: track.channels } : {}),
    ...(track.channelLayout ? { channelLayout: track.channelLayout } : {}),
    ...(track.sampleRate !== undefined ? { sampleRate: track.sampleRate } : {}),
    ...(track.bitrateKbps !== undefined ? { bitrateKbps: track.bitrateKbps } : {}),
    ...(track.language ? { language: track.language } : {}),
    ...(track.title ? { title: track.title } : {}),
  };
}

/**
 * Every audio and subtitle stream of a picked file, whichever kind the user
 * asked to add: a Matroska audio file can carry subtitles too, and leaving
 * them behind is not what adding the file means. A file the probe could not
 * read is taken as one stream of `fallbackType`.
 */
export function externalFilePick(
  filePath: string,
  tracks: ContainerTrack[] | null | undefined,
  fallbackType: 'audio' | 'subtitle',
): ExternalFilePick {
  const usable = (tracks ?? []).filter(track => track.type === 'audio' || track.type === 'subtitle');
  if (usable.length === 0) {
    return { path: filePath, streams: [{ type: fallbackType, streamIndex: 0, isDefault: false, forced: false }] };
  }
  return {
    path: filePath,
    streams: usable.map(track => ({
      type: track.type,
      streamIndex: track.ordinal,
      probed: externalProbedOf(track),
      isDefault: track.isDefault,
      forced: track.forced,
    })),
  };
}

/** The stream of its type in an added file a track reads: its own, or the first. */
export function externalStreamIndex(track: Pick<ExternalTrack, 'streamIndex'>): number {
  return track.streamIndex ?? 0;
}

/** Text subtitles with styles that name fonts, which a Matroska file may carry as attachments. */
export function isStyledSubtitleCodec(codec: string | undefined): boolean {
  const lower = codec?.trim().toLowerCase();
  return lower === 'ass' || lower === 'ssa';
}

/** Containers that hold attachments, so the fonts a styled subtitle track names can go with it. WebM cannot. */
export function holdsAttachments(outputPath: string): boolean {
  return /\.(mkv|mka|mks)$/i.test(outputPath);
}

function normalizeExternalProbed(value: unknown): ExternalTrackProbed | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.codec !== 'string' || !raw.codec.trim()) return undefined;
  const channels = parsePositiveInt(raw.channels);
  const channelLayout = typeof raw.channelLayout === 'string' && raw.channelLayout.trim()
    ? raw.channelLayout.trim()
    : undefined;
  const sampleRate = parsePositiveInt(raw.sampleRate);
  const bitrateKbps = parsePositiveInt(raw.bitrateKbps);
  const language = sanitizeTrackLanguage(raw.language);
  const title = sanitizeTrackTitle(raw.title);
  return {
    codec: raw.codec.trim(),
    ...(channels !== undefined ? { channels } : {}),
    ...(channelLayout !== undefined ? { channelLayout } : {}),
    ...(sampleRate !== undefined ? { sampleRate } : {}),
    ...(bitrateKbps !== undefined ? { bitrateKbps } : {}),
    ...(language !== undefined ? { language } : {}),
    ...(title !== undefined ? { title } : {}),
  };
}

/**
 * True for a path FFmpeg opens as a plain local file: an absolute POSIX path,
 * a Windows drive path (C: then a slash) or a Windows network share (two
 * backslashes, server, share). Rejects relative paths, URLs and FFmpeg
 * protocols (http:, file:, concat:, "subfile,,...:", pipe:, "-") and the
 * Windows device namespaces (two backslashes then "." or "?"). Added track
 * paths come from workflow files, so a shared workflow must not make FFmpeg
 * fetch a URL or read a device. Whether the path is an existing regular file
 * is checked in the main process before a render.
 */
export function isLocalTrackPath(file: string): boolean {
  if (/[\0\r\n]/.test(file)) return false;
  if (file.startsWith('/')) return !file.startsWith('//');
  if (/^[A-Za-z]:[\\/]/.test(file)) return true;
  return /^\\\\[^\\/?.][^\\/]*[\\/][^\\/]+/.test(file);
}

/**
 * The added track files a render would read that are not there: enabled ones
 * of a type the encode keeps. FFmpeg would stop on them with only "No such
 * file or directory"; the run checks first so the message can name the track.
 */
export function missingExternalTracks(
  tracks: ExternalTrack[] | undefined,
  exists: (file: string) => boolean,
  dropped: { audio?: boolean; subtitle?: boolean } = {},
): ExternalTrack[] {
  return (tracks ?? []).filter(track => track.enabled && !dropped[track.type] && !exists(track.path));
}

/** What a run that stopped on a missing added track file says. */
export function missingExternalTrackMessage(missing: ExternalTrack[]): string {
  // A file added with several streams is one file to put back, named once.
  const byPath = new Map<string, Set<ExternalTrack['type']>>();
  for (const track of missing) {
    const types = byPath.get(track.path) ?? new Set();
    types.add(track.type);
    byPath.set(track.path, types);
  }
  const names = [...byPath].map(([file, types]) => {
    const kind = types.size > 1 ? 'audio and subtitle' : types.has('audio') ? 'audio' : 'subtitle';
    return `the added ${kind} file ${file}`;
  });
  return `Cannot find ${names.join(', and ')}. Put the file back, or remove the track in Audio & Subtitles.`;
}

/**
 * The added track files a render would read that are not plain local files:
 * a URL or protocol, or a path that exists but is not a regular file (a
 * folder, a device, a pipe). isRegularFile answers false for a missing path,
 * which missingExternalTracks reports instead.
 */
export function unusableExternalTracks(
  tracks: ExternalTrack[] | undefined,
  exists: (file: string) => boolean,
  isRegularFile: (file: string) => boolean,
  dropped: { audio?: boolean; subtitle?: boolean } = {},
): ExternalTrack[] {
  return (tracks ?? []).filter(track => track.enabled && !dropped[track.type]
    && (!isLocalTrackPath(track.path) || (exists(track.path) && !isRegularFile(track.path))));
}

/** What a run that stopped on an added track that is not a local file says. */
export function unusableExternalTrackMessage(unusable: ExternalTrack[]): string {
  const files = [...new Set(unusable.map(track => track.path))];
  return `The added track file${files.length > 1 ? 's' : ''} ${files.join(', ')} ${files.length > 1 ? 'are' : 'is'} not a local file. Remove the track in Audio & Subtitles and add the file again.`;
}

export function normalizeExternalTracks(value: unknown): ExternalTrack[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64) return null;
  const byId = new Map<string, ExternalTrack>();
  for (const item of value) {
    if (!item || typeof item !== 'object') return null;
    const raw = item as Record<string, unknown>;
    if (typeof raw.id !== 'string' || !raw.id.trim() || typeof raw.path !== 'string' || !raw.path.trim()) {
      return null;
    }
    if (raw.type !== 'audio' && raw.type !== 'subtitle') return null;
    const id = raw.id.trim().slice(0, 80);
    const trackPath = raw.path.replace(/\0/g, '').trim();
    if (!trackPath) return null;
    // Not a local file (a URL, an FFmpeg protocol, a relative path): drop the
    // track, keep the rest of the settings.
    if (!isLocalTrackPath(trackPath)) continue;
    const probed = normalizeExternalProbed(raw.probed);
    const streamIndex = typeof raw.streamIndex === 'number' && Number.isInteger(raw.streamIndex)
      && raw.streamIndex >= 0 && raw.streamIndex < 1024
      ? { streamIndex: raw.streamIndex }
      : {};
    if (raw.type === 'audio') {
      const action = raw.action === 'encode' ? 'encode' : 'copy';
      byId.set(id, {
        id,
        type: 'audio',
        path: trackPath,
        ...streamIndex,
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
        action,
        ...normalizeAudioCommon(raw),
        ...(probed ? { probed } : {}),
      });
    } else {
      const delayMs = clampDelayMs(raw.delayMs);
      const language = sanitizeTrackLanguage(raw.language);
      const title = sanitizeTrackTitle(raw.title);
      byId.set(id, {
        id,
        type: 'subtitle',
        path: trackPath,
        ...streamIndex,
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
        ...(delayMs !== undefined ? { delayMs } : {}),
        ...(language !== undefined ? { language } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(typeof raw.isDefault === 'boolean' ? { isDefault: raw.isDefault } : {}),
        ...(typeof raw.forced === 'boolean' ? { forced: raw.forced } : {}),
        ...(raw.burnIn === true ? { burnIn: true } : {}),
        ...(probed ? { probed } : {}),
      });
    }
  }
  return [...byId.values()];
}

export function normalizeTrackOrder(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 128) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !TRACK_ORDER_TOKEN_RE.test(item)) return null;
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function hasCustomTrackConfig(config: {
  audioTrackRules?: AudioTrackRule[];
  subtitleTrackRules?: SubtitleTrackRule[];
  externalTracks?: ExternalTrack[];
  audioTrackOrder?: string[];
  subtitleTrackOrder?: string[];
}): boolean {
  return Boolean(
    (config.audioTrackRules && config.audioTrackRules.length > 0) ||
    (config.subtitleTrackRules && config.subtitleTrackRules.length > 0) ||
    (config.externalTracks && config.externalTracks.length > 0) ||
    (config.audioTrackOrder && config.audioTrackOrder.length > 0) ||
    (config.subtitleTrackOrder && config.subtitleTrackOrder.length > 0)
  );
}

function resolveOrderedTokens(
  sourceCount: number,
  externalIds: string[],
  order: string[] | undefined,
): string[] {
  const knownSource = new Set<number>();
  for (let i = 0; i < sourceCount; i++) knownSource.add(i);
  const knownExternal = new Set(externalIds);
  const result: string[] = [];
  const added = new Set<string>();

  if (order) {
    for (const token of order) {
      if (added.has(token)) continue;
      if (token.startsWith('src:')) {
        const ord = Number(token.slice(4));
        if (knownSource.has(ord)) {
          added.add(token);
          result.push(token);
        }
      } else if (token.startsWith('ext:')) {
        const id = token.slice(4);
        if (knownExternal.has(id)) {
          added.add(token);
          result.push(token);
        }
      }
    }
  }

  for (let i = 0; i < sourceCount; i++) {
    const token = `src:${i}`;
    if (!added.has(token)) {
      added.add(token);
      result.push(token);
    }
  }

  for (const id of externalIds) {
    const token = `ext:${id}`;
    if (!added.has(token)) {
      added.add(token);
      result.push(token);
    }
  }

  return result;
}

function defaultTranscodeCodec(defaults: TrackEncodingDefaults): TrackAudioCodec {
  if (defaults.mode === 'simple') {
    if (defaults.audioCodec === 'ac3') return 'ac3';
    if (defaults.audioCodec === 'flac') return 'flac';
  }
  return 'aac';
}

function resolveAudioEncodingFields(
  action: 'inherit' | 'copy' | 'encode',
  rule: {
    codec?: TrackAudioCodec;
    bitrateKbps?: number;
    channels?: number;
    gainDb?: number;
    loudnessNorm?: boolean;
  },
  defaults: TrackEncodingDefaults,
): {
  inheritMutedByGlobal: boolean;
  effectiveAction: 'copy' | 'encode';
  autoEncodedForDsp: boolean;
  codec?: TrackAudioCodec;
  bitrateKbps?: number;
  channels?: number;
  gainDb: number;
  loudnessNorm: boolean;
} {
  const gainDb = rule.gainDb ?? 0;
  const loudnessNorm = rule.loudnessNorm ?? false;
  const inheritMutedByGlobal = action === 'inherit' && defaults.mode === 'simple' && defaults.audioCodec === 'none';

  let baseAction: 'copy' | 'encode' = 'copy';
  let inheritedCodec: TrackAudioCodec | undefined;
  let inheritedBitrate: number | undefined;
  let inheritedChannels: number | undefined;

  if (action === 'encode') {
    baseAction = 'encode';
    inheritedCodec = defaultTranscodeCodec(defaults);
    inheritedBitrate = defaults.mode === 'simple' ? (defaults.audioBitrateKbps ?? 192) : 192;
    inheritedChannels = defaults.mode === 'simple' ? (defaults.audioChannels ?? 0) : 0;
  } else if (action === 'inherit' && defaults.mode === 'simple' && defaults.audioCodec && defaults.audioCodec !== 'copy' && defaults.audioCodec !== 'none') {
    baseAction = 'encode';
    inheritedCodec = defaults.audioCodec;
    inheritedBitrate = defaults.audioBitrateKbps ?? 192;
    inheritedChannels = defaults.audioChannels ?? 0;
  }

  const effectiveChannels = rule.channels !== undefined ? rule.channels : (inheritedChannels ?? 0);
  const needsDspEncode = gainDb !== 0 || loudnessNorm || effectiveChannels > 0;

  let effectiveAction: 'copy' | 'encode' = baseAction;
  let autoEncodedForDsp = false;
  if (baseAction === 'copy' && needsDspEncode) {
    effectiveAction = 'encode';
    autoEncodedForDsp = true;
  }

  if (effectiveAction === 'copy') {
    return {
      inheritMutedByGlobal,
      effectiveAction: 'copy',
      autoEncodedForDsp: false,
      gainDb,
      loudnessNorm,
    };
  }

  const codec = rule.codec ?? inheritedCodec ?? defaultTranscodeCodec(defaults);
  const bitrateKbps = LOSSY_TRACK_AUDIO_CODECS.has(codec)
    ? (rule.bitrateKbps ?? inheritedBitrate ?? (codec === 'opus' ? 160 : 192))
    : undefined;

  return {
    inheritMutedByGlobal,
    effectiveAction: 'encode',
    autoEncodedForDsp,
    codec,
    ...(bitrateKbps !== undefined ? { bitrateKbps } : {}),
    ...(effectiveChannels > 0 ? { channels: effectiveChannels } : {}),
    gainDb,
    loudnessNorm,
  };
}

export function resolveAudioTrackPlan(params: {
  sourceTracks?: ContainerTrack[];
  sourceCount?: number;
  audioTracks?: number[];
  audioTrackRules?: AudioTrackRule[];
  externalTracks?: ExternalTrack[];
  audioTrackOrder?: string[];
  defaults: TrackEncodingDefaults;
}): ResolvedAudioLane[] {
  const srcAudioTracks = (params.sourceTracks ?? []).filter(t => t.type === 'audio');
  const sourceCount = params.sourceTracks ? srcAudioTracks.length : Math.max(0, params.sourceCount ?? 0);
  const srcByOrdinal = new Map<number, ContainerTrack>(srcAudioTracks.map(t => [t.ordinal, t]));
  const ruleByOrdinal = new Map<number, AudioTrackRule>((params.audioTrackRules ?? []).map(r => [r.ordinal, r]));
  const extAudio = (params.externalTracks ?? []).filter(t => t.type === 'audio');
  const extById = new Map<string, ExternalTrack>(extAudio.map(t => [t.id, t]));

  const tokens = resolveOrderedTokens(sourceCount, extAudio.map(t => t.id), params.audioTrackOrder);
  return tokens.map(token => {
    if (token.startsWith('src:')) {
      const ordinal = Number(token.slice(4));
      const sourceTrack = srcByOrdinal.get(ordinal);
      const rule = ruleByOrdinal.get(ordinal);
      const legacyEnabled = params.audioTracks === undefined || params.audioTracks.includes(ordinal);
      const ruleEnabled = rule ? rule.enabled : legacyEnabled;
      const action = rule?.action ?? 'inherit';
      const resolved = resolveAudioEncodingFields(action, rule ?? {}, params.defaults);
      return {
        token,
        origin: 'source',
        ordinal,
        sourceTrack,
        enabled: ruleEnabled && !resolved.inheritMutedByGlobal,
        inheritMutedByGlobal: resolved.inheritMutedByGlobal,
        configuredAction: action,
        effectiveAction: resolved.effectiveAction,
        autoEncodedForDsp: resolved.autoEncodedForDsp,
        ...(resolved.codec !== undefined ? { codec: resolved.codec } : {}),
        ...(resolved.bitrateKbps !== undefined ? { bitrateKbps: resolved.bitrateKbps } : {}),
        ...(resolved.channels !== undefined ? { channels: resolved.channels } : {}),
        gainDb: resolved.gainDb,
        loudnessNorm: resolved.loudnessNorm,
        delayMs: rule?.delayMs ?? 0,
        ...(rule?.language !== undefined ? { language: rule.language } : (sourceTrack?.language ? { language: sourceTrack.language } : {})),
        ...(rule?.title !== undefined ? { title: rule.title } : (sourceTrack?.title ? { title: sourceTrack.title } : {})),
        isDefault: rule?.isDefault !== undefined ? rule.isDefault : (sourceTrack?.isDefault ?? false),
      };
    }

    const id = token.slice(4);
    const ext = extById.get(id)!;
    const action = ext.action === 'encode' ? 'encode' : 'copy';
    const resolved = resolveAudioEncodingFields(action, ext, params.defaults);
    return {
      token,
      origin: 'external',
      external: ext,
      enabled: ext.enabled,
      inheritMutedByGlobal: false,
      configuredAction: action,
      effectiveAction: resolved.effectiveAction,
      autoEncodedForDsp: resolved.autoEncodedForDsp,
      ...(resolved.codec !== undefined ? { codec: resolved.codec } : {}),
      ...(resolved.bitrateKbps !== undefined ? { bitrateKbps: resolved.bitrateKbps } : {}),
      ...(resolved.channels !== undefined ? { channels: resolved.channels } : {}),
      gainDb: resolved.gainDb,
      loudnessNorm: resolved.loudnessNorm,
      delayMs: ext.delayMs ?? 0,
      ...(ext.language !== undefined ? { language: ext.language } : (ext.probed?.language ? { language: ext.probed.language } : {})),
      ...(ext.title !== undefined ? { title: ext.title } : (ext.probed?.title ? { title: ext.probed.title } : {})),
      isDefault: ext.isDefault ?? false,
    };
  });
}

export function resolveSubtitleTrackPlan(params: {
  sourceTracks?: ContainerTrack[];
  sourceCount?: number;
  subtitleTracks?: number[];
  subtitleTrackRules?: SubtitleTrackRule[];
  externalTracks?: ExternalTrack[];
  subtitleTrackOrder?: string[];
}): ResolvedSubtitleLane[] {
  const srcSubTracks = (params.sourceTracks ?? []).filter(t => t.type === 'subtitle');
  const sourceCount = params.sourceTracks ? srcSubTracks.length : Math.max(0, params.sourceCount ?? 0);
  const srcByOrdinal = new Map<number, ContainerTrack>(srcSubTracks.map(t => [t.ordinal, t]));
  const ruleByOrdinal = new Map<number, SubtitleTrackRule>((params.subtitleTrackRules ?? []).map(r => [r.ordinal, r]));
  const extSubs = (params.externalTracks ?? []).filter(t => t.type === 'subtitle');
  const extById = new Map<string, ExternalTrack>(extSubs.map(t => [t.id, t]));

  const tokens = resolveOrderedTokens(sourceCount, extSubs.map(t => t.id), params.subtitleTrackOrder);
  let burnTaken = false;
  const burn = (enabled: boolean, wanted: boolean | undefined): boolean => {
    if (!enabled || !wanted || burnTaken) return false;
    burnTaken = true;
    return true;
  };
  return tokens.map((token): ResolvedSubtitleLane => {
    if (token.startsWith('src:')) {
      const ordinal = Number(token.slice(4));
      const sourceTrack = srcByOrdinal.get(ordinal);
      const rule = ruleByOrdinal.get(ordinal);
      const legacyEnabled = params.subtitleTracks === undefined || params.subtitleTracks.includes(ordinal);
      const enabled = rule ? rule.enabled : legacyEnabled;
      return {
        token,
        origin: 'source',
        ordinal,
        sourceTrack,
        enabled,
        burnIn: burn(enabled, rule?.burnIn),
        delayMs: rule?.delayMs ?? 0,
        ...(rule?.language !== undefined ? { language: rule.language } : (sourceTrack?.language ? { language: sourceTrack.language } : {})),
        ...(rule?.title !== undefined ? { title: rule.title } : (sourceTrack?.title ? { title: sourceTrack.title } : {})),
        isDefault: rule?.isDefault !== undefined ? rule.isDefault : (sourceTrack?.isDefault ?? false),
        forced: rule?.forced !== undefined ? rule.forced : (sourceTrack?.forced ?? false),
      };
    }

    const id = token.slice(4);
    const ext = extById.get(id)!;
    return {
      token,
      origin: 'external',
      external: ext,
      enabled: ext.enabled,
      burnIn: burn(ext.enabled, ext.burnIn),
      delayMs: ext.delayMs ?? 0,
      ...(ext.language !== undefined ? { language: ext.language } : (ext.probed?.language ? { language: ext.probed.language } : {})),
      ...(ext.title !== undefined ? { title: ext.title } : (ext.probed?.title ? { title: ext.probed.title } : {})),
      isDefault: ext.isDefault ?? false,
      forced: ext.forced ?? false,
    };
  });
}
