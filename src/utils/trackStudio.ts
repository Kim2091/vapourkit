import type {
  AudioTrackRule,
  ContainerTrack,
  EncodingSettings,
  ExternalFilePick,
  ExternalTrack,
  SubtitleTrackRule,
  TrackAudioCodec,
} from '../electron.d';
import {
  LOSSY_TRACK_AUDIO_CODECS,
  resolveAudioTrackPlan,
  resolveSubtitleTrackPlan,
  type ResolvedAudioLane,
  type ResolvedSubtitleLane,
} from '../../electron/mediaTracks';
import { resolveEncodingArgs, splitArgs } from '../../electron/encodingSettings';
import {
  audioCodecName,
  cutAudioEncoding,
  outputContainerProblems,
  subtitleOutputCodec,
  timelineAudioEncoding,
  writtenAudioCodecs,
  type TimelineAudioEncoding,
} from '../../electron/outputTracks';
import { videoEncoderOf } from '../../electron/sourceTiming';

export function buildEncodingDefaults(encoding: EncodingSettings) {
  return {
    mode: encoding.mode,
    ...(encoding.mode === 'simple'
      ? {
          audioCodec: encoding.simple.audioCodec,
          audioBitrateKbps: encoding.simple.audioBitrateKbps,
          audioChannels: encoding.simple.audioChannels,
        }
      : {}),
  };
}

function getSourceTracksByType(sourceTracks: ContainerTrack[] | undefined, type: 'audio' | 'subtitle'): ContainerTrack[] {
  return (sourceTracks ?? []).filter(t => t.type === type);
}

function syncAudioSelection(
  rules: AudioTrackRule[] | undefined,
  sourceAudioTracks: ContainerTrack[],
  previousSelection: number[] | undefined,
): number[] | undefined {
  if (sourceAudioTracks.length === 0) return previousSelection;
  const ruleByOrdinal = new Map((rules ?? []).map(r => [r.ordinal, r]));
  const enabledOrdinals = sourceAudioTracks
    .map(t => t.ordinal)
    .filter(ord => {
      const rule = ruleByOrdinal.get(ord);
      if (rule) return rule.enabled;
      return previousSelection === undefined || previousSelection.includes(ord);
    });
  return enabledOrdinals.length === sourceAudioTracks.length ? undefined : enabledOrdinals;
}

function syncSubtitleSelection(
  rules: SubtitleTrackRule[] | undefined,
  sourceSubTracks: ContainerTrack[],
  previousSelection: number[] | undefined,
): number[] | undefined {
  if (sourceSubTracks.length === 0) return previousSelection;
  const ruleByOrdinal = new Map((rules ?? []).map(r => [r.ordinal, r]));
  const enabledOrdinals = sourceSubTracks
    .map(t => t.ordinal)
    .filter(ord => {
      const rule = ruleByOrdinal.get(ord);
      if (rule) return rule.enabled;
      return previousSelection === undefined || previousSelection.includes(ord);
    });
  return enabledOrdinals.length === sourceSubTracks.length ? undefined : enabledOrdinals;
}

function upsertAudioRule(
  encoding: EncodingSettings,
  ordinal: number,
  sourceTracks: ContainerTrack[] | undefined,
  patch: Partial<Omit<AudioTrackRule, 'ordinal'>>,
): AudioTrackRule[] {
  const existing = [...(encoding.audioTrackRules ?? [])];
  const idx = existing.findIndex(r => r.ordinal === ordinal);
  if (idx >= 0) {
    existing[idx] = { ...existing[idx], ...patch };
  } else {
    const legacyEnabled = encoding.audioTracks === undefined || encoding.audioTracks.includes(ordinal);
    const base: AudioTrackRule = {
      ordinal,
      enabled: legacyEnabled,
      action: 'inherit',
      ...patch,
    };
    existing.push(base);
  }
  const sourceAudio = getSourceTracksByType(sourceTracks, 'audio');
  // Preserve explicit default awareness for any untouched source tracks when needed.
  void sourceAudio;
  return existing.sort((a, b) => a.ordinal - b.ordinal);
}

function upsertSubtitleRule(
  encoding: EncodingSettings,
  ordinal: number,
  patch: Partial<Omit<SubtitleTrackRule, 'ordinal'>>,
): SubtitleTrackRule[] {
  const existing = [...(encoding.subtitleTrackRules ?? [])];
  const idx = existing.findIndex(r => r.ordinal === ordinal);
  if (idx >= 0) {
    existing[idx] = { ...existing[idx], ...patch };
  } else {
    const legacyEnabled = encoding.subtitleTracks === undefined || encoding.subtitleTracks.includes(ordinal);
    existing.push({
      ordinal,
      enabled: legacyEnabled,
      ...patch,
    });
  }
  return existing.sort((a, b) => a.ordinal - b.ordinal);
}

export function patchAudioLane(
  encoding: EncodingSettings,
  token: string,
  sourceTracks: ContainerTrack[] | undefined,
  patch: Partial<Omit<AudioTrackRule, 'ordinal'>>,
): EncodingSettings {
  const sourceAudio = getSourceTracksByType(sourceTracks, 'audio');
  if (token.startsWith('src:')) {
    const ordinal = Number(token.slice(4));
    const audioTrackRules = upsertAudioRule(encoding, ordinal, sourceTracks, patch);
    return {
      ...encoding,
      audioTrackRules,
      audioTracks: syncAudioSelection(audioTrackRules, sourceAudio, encoding.audioTracks),
    };
  }
  const id = token.slice(4);
  const externalTracks = (encoding.externalTracks ?? []).map(ext => {
    if (ext.id !== id || ext.type !== 'audio') return ext;
    const { action: patchAction, ...restPatch } = patch;
    const action: 'copy' | 'encode' | undefined =
      patchAction === 'encode' ? 'encode' : patchAction === 'copy' ? 'copy' : ext.action;
    return { ...ext, ...restPatch, ...(action ? { action } : {}) };
  });
  return { ...encoding, externalTracks };
}

export function patchSubtitleLane(
  encoding: EncodingSettings,
  token: string,
  sourceTracks: ContainerTrack[] | undefined,
  patch: Partial<Omit<SubtitleTrackRule, 'ordinal'>>,
): EncodingSettings {
  const sourceSubs = getSourceTracksByType(sourceTracks, 'subtitle');
  if (token.startsWith('src:')) {
    const ordinal = Number(token.slice(4));
    const subtitleTrackRules = upsertSubtitleRule(encoding, ordinal, patch);
    return {
      ...encoding,
      subtitleTrackRules,
      subtitleTracks: syncSubtitleSelection(subtitleTrackRules, sourceSubs, encoding.subtitleTracks),
    };
  }
  const id = token.slice(4);
  const externalTracks = (encoding.externalTracks ?? []).map(ext =>
    ext.id === id && ext.type === 'subtitle' ? { ...ext, ...patch } : ext,
  );
  return { ...encoding, externalTracks };
}

export function toggleAudioSolo(
  encoding: EncodingSettings,
  targetToken: string,
  sourceTracks: ContainerTrack[] | undefined,
): EncodingSettings {
  const plan = resolveAudioTrackPlan({
    sourceTracks,
    audioTracks: encoding.audioTracks,
    audioTrackRules: encoding.audioTrackRules,
    externalTracks: encoding.externalTracks,
    audioTrackOrder: encoding.audioTrackOrder,
    defaults: buildEncodingDefaults(encoding),
  });
  if (plan.length <= 1) {
    return patchAudioLane(encoding, targetToken, sourceTracks, { enabled: true });
  }
  const targetLane = plan.find(l => l.token === targetToken);
  const enabledCount = plan.filter(l => l.enabled).length;
  const alreadySoloed = Boolean(targetLane?.enabled) && enabledCount === 1;

  let next = encoding;
  for (const lane of plan) {
    const shouldEnable = alreadySoloed ? true : lane.token === targetToken;
    next = patchAudioLane(next, lane.token, sourceTracks, { enabled: shouldEnable });
  }
  return next;
}

export function toggleExclusiveDefault(
  encoding: EncodingSettings,
  type: 'audio' | 'subtitle',
  targetToken: string,
  sourceTracks: ContainerTrack[] | undefined,
): EncodingSettings {
  if (type === 'audio') {
    const plan = resolveAudioTrackPlan({
      sourceTracks,
      audioTracks: encoding.audioTracks,
      audioTrackRules: encoding.audioTrackRules,
      externalTracks: encoding.externalTracks,
      audioTrackOrder: encoding.audioTrackOrder,
      defaults: buildEncodingDefaults(encoding),
    });
    const current = plan.find(l => l.token === targetToken);
    const turningOff = Boolean(current?.isDefault);
    let next = encoding;
    for (const lane of plan) {
      next = patchAudioLane(next, lane.token, sourceTracks, {
        isDefault: turningOff ? false : lane.token === targetToken,
      });
    }
    return next;
  }

  const plan = resolveSubtitleTrackPlan({
    sourceTracks,
    subtitleTracks: encoding.subtitleTracks,
    subtitleTrackRules: encoding.subtitleTrackRules,
    externalTracks: encoding.externalTracks,
    subtitleTrackOrder: encoding.subtitleTrackOrder,
  });
  const current = plan.find(l => l.token === targetToken);
  const turningOff = Boolean(current?.isDefault);
  let next = encoding;
  for (const lane of plan) {
    next = patchSubtitleLane(next, lane.token, sourceTracks, {
      isDefault: turningOff ? false : lane.token === targetToken,
    });
  }
  return next;
}

/**
 * Draw one subtitle track into the picture, and no other: two tracks drawn
 * at once would put two sets of words on the frame. The track is switched on.
 */
export function setBurnInTrack(
  encoding: EncodingSettings,
  targetToken: string,
  sourceTracks: ContainerTrack[] | undefined,
): EncodingSettings {
  const plan = resolveSubtitleTrackPlan({
    sourceTracks,
    subtitleTracks: encoding.subtitleTracks,
    subtitleTrackRules: encoding.subtitleTrackRules,
    externalTracks: encoding.externalTracks,
    subtitleTrackOrder: encoding.subtitleTrackOrder,
  });
  let next = encoding;
  for (const lane of plan) {
    if (lane.token === targetToken) {
      next = patchSubtitleLane(next, lane.token, sourceTracks, { enabled: true, burnIn: true });
    } else if (lane.burnIn || ruleAsksBurnIn(encoding, lane.token)) {
      next = patchSubtitleLane(next, lane.token, sourceTracks, { burnIn: false });
    }
  }
  return next;
}

/** The track's own setting, whether or not it is the one drawn. */
function ruleAsksBurnIn(encoding: EncodingSettings, token: string): boolean {
  if (token.startsWith('src:')) {
    return Boolean(encoding.subtitleTrackRules?.find(rule => rule.ordinal === Number(token.slice(4)))?.burnIn);
  }
  return Boolean(encoding.externalTracks?.find(ext => ext.id === token.slice(4))?.burnIn);
}

export function setAllTracksEnabled(
  encoding: EncodingSettings,
  type: 'audio' | 'subtitle',
  enabled: boolean,
  sourceTracks: ContainerTrack[] | undefined,
): EncodingSettings {
  const externalTracks = (encoding.externalTracks ?? []).map(ext =>
    ext.type === type ? { ...ext, enabled } : ext,
  );
  const hasExt = (encoding.externalTracks ?? []).some(ext => ext.type === type);

  if (type === 'audio') {
    const sourceAudio = getSourceTracksByType(sourceTracks, 'audio');
    const ordinals = new Set<number>(sourceAudio.map(t => t.ordinal));
    for (const r of encoding.audioTrackRules ?? []) ordinals.add(r.ordinal);
    const rules: AudioTrackRule[] = [...ordinals]
      .sort((a, b) => a - b)
      .map(ordinal => {
        const prev = (encoding.audioTrackRules ?? []).find(r => r.ordinal === ordinal);
        return { ...(prev ?? { ordinal, action: 'inherit' as const }), ordinal, enabled };
      });
    return {
      ...encoding,
      audioTracks: enabled ? undefined : [],
      ...(rules.length > 0 ? { audioTrackRules: rules } : {}),
      ...(hasExt ? { externalTracks } : {}),
    };
  }

  const sourceSubs = getSourceTracksByType(sourceTracks, 'subtitle');
  const ordinals = new Set<number>(sourceSubs.map(t => t.ordinal));
  for (const r of encoding.subtitleTrackRules ?? []) ordinals.add(r.ordinal);
  const rules: SubtitleTrackRule[] = [...ordinals]
    .sort((a, b) => a - b)
    .map(ordinal => {
      const prev = (encoding.subtitleTrackRules ?? []).find(r => r.ordinal === ordinal);
      return { ...(prev ?? { ordinal }), ordinal, enabled };
    });
  return {
    ...encoding,
    subtitleTracks: enabled ? undefined : [],
    ...(rules.length > 0 ? { subtitleTrackRules: rules } : {}),
    ...(hasExt ? { externalTracks } : {}),
  };
}

export function reorderTrackOrder(
  tokens: string[],
  draggedToken: string,
  targetToken: string,
): string[] | null {
  if (draggedToken === targetToken) return null;
  const from = tokens.indexOf(draggedToken);
  const to = tokens.indexOf(targetToken);
  if (from === -1 || to === -1) return null;
  const next = [...tokens];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

export function moveTrackInOrder(tokens: string[], token: string, delta: -1 | 1): string[] | null {
  const index = tokens.indexOf(token);
  if (index === -1) return null;
  const nextIndex = index + delta;
  if (nextIndex < 0 || nextIndex >= tokens.length) return null;
  const next = [...tokens];
  const [moved] = next.splice(index, 1);
  next.splice(nextIndex, 0, moved);
  return next;
}

/**
 * Adds a picked file as one track per audio and subtitle stream in it, all
 * switched on: the user chose the file for what is in it, and a track they
 * do not want is one click to mute. A stream the file marks default stays
 * default only when no track of its type is default yet, so adding a file
 * never takes the default from the video's own tracks. Returns the settings
 * and the new tracks' tokens by type.
 */
export function addExternalFileToEncoding(
  encoding: EncodingSettings,
  picked: ExternalFilePick,
  currentTokens: { audio: string[]; subtitle: string[] },
  hasDefault: { audio: boolean; subtitle: boolean } = { audio: false, subtitle: false },
): { encoding: EncodingSettings; added: { audio: string[]; subtitle: string[] } } {
  const stamp = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const tracks: ExternalTrack[] = [];
  const added = { audio: [] as string[], subtitle: [] as string[] };
  const defaultTaken = { ...hasDefault };
  // Only a file with several streams needs a number on each id; one stream keeps the old form.
  const several = picked.streams.length > 1;
  picked.streams.forEach((stream, i) => {
    const id = several ? `ext_${stamp}_${i}` : `ext_${stamp}`;
    const isDefault = stream.isDefault && !defaultTaken[stream.type];
    if (isDefault) defaultTaken[stream.type] = true;
    tracks.push({
      id,
      type: stream.type,
      path: picked.path,
      streamIndex: stream.streamIndex,
      enabled: true,
      ...(stream.type === 'audio' ? { action: 'copy' as const } : {}),
      ...(stream.probed?.language ? { language: stream.probed.language } : {}),
      ...(stream.probed?.title ? { title: stream.probed.title } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      ...(stream.type === 'subtitle' && stream.forced ? { forced: true } : {}),
      ...(stream.probed ? { probed: stream.probed } : {}),
    });
    added[stream.type].push(`ext:${id}`);
  });
  const next: EncodingSettings = {
    ...encoding,
    externalTracks: [...(encoding.externalTracks ?? []), ...tracks],
    ...(added.audio.length > 0 ? { audioTrackOrder: [...currentTokens.audio, ...added.audio] } : {}),
    ...(added.subtitle.length > 0 ? { subtitleTrackOrder: [...currentTokens.subtitle, ...added.subtitle] } : {}),
  };
  return { encoding: next, added };
}

export function removeExternalTrackFromEncoding(
  encoding: EncodingSettings,
  type: 'audio' | 'subtitle',
  id: string,
): EncodingSettings {
  const externalTracks = (encoding.externalTracks ?? []).filter(t => t.id !== id);
  const orderKey = type === 'audio' ? 'audioTrackOrder' : 'subtitleTrackOrder';
  const filteredOrder = encoding[orderKey]?.filter(token => token !== `ext:${id}`);
  return {
    ...encoding,
    externalTracks: externalTracks.length > 0 ? externalTracks : undefined,
    [orderKey]: filteredOrder && filteredOrder.length > 0 ? filteredOrder : undefined,
  };
}

export function formatChannelLayoutShort(channels?: number, layout?: string): string | null {
  if (layout && layout.trim()) {
    const cleaned = layout.trim();
    if (cleaned === 'stereo') return 'Stereo';
    if (cleaned === 'mono') return 'Mono';
    return cleaned.replace(/\(side\)/gi, '').trim();
  }
  if (!channels) return null;
  if (channels === 1) return 'Mono';
  if (channels === 2) return '2.0';
  if (channels === 6) return '5.1';
  if (channels === 8) return '7.1';
  return `${channels}ch`;
}

const LANGUAGE_NAMES: Record<string, string> = {
  eng: 'English', en: 'English',
  jpn: 'Japanese', ja: 'Japanese',
  fra: 'French', fre: 'French', fr: 'French',
  spa: 'Spanish', es: 'Spanish',
  deu: 'German', ger: 'German', de: 'German',
  ita: 'Italian', it: 'Italian',
  por: 'Portuguese', pt: 'Portuguese',
  rus: 'Russian', ru: 'Russian',
  zho: 'Chinese', chi: 'Chinese', zh: 'Chinese',
  kor: 'Korean', ko: 'Korean',
  ara: 'Arabic', ar: 'Arabic',
  hin: 'Hindi', hi: 'Hindi',
  nld: 'Dutch', dut: 'Dutch', nl: 'Dutch',
  pol: 'Polish', pl: 'Polish',
  swe: 'Swedish', sv: 'Swedish',
  tur: 'Turkish', tr: 'Turkish',
  vie: 'Vietnamese', vi: 'Vietnamese',
  tha: 'Thai', th: 'Thai',
  und: 'Unknown',
};

const CODEC_LABELS: Record<string, string> = {
  ac3: 'AC-3',
  eac3: 'E-AC-3',
  aac: 'AAC',
  opus: 'Opus',
  flac: 'FLAC',
  truehd: 'TrueHD',
  dts: 'DTS',
  pcm_s16le: 'PCM',
  pcm_s24le: 'PCM 24-bit',
  mp3: 'MP3',
  vorbis: 'Vorbis',
  subrip: 'SRT',
  srt: 'SRT',
  ass: 'ASS',
  ssa: 'SSA',
  hdmv_pgs_subtitle: 'PGS',
  dvd_subtitle: 'VobSub',
  mov_text: 'TX3G',
  webvtt: 'WebVTT',
};

const GENERIC_LAYOUT_TITLES = new Set(['stereo', 'mono', '5.1', '7.1', '2.0', 'surround']);

export function formatLanguageName(code?: string): string | null {
  if (!code) return null;
  const trimmed = code.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const base = lower.split(/[-_]/)[0];
  return LANGUAGE_NAMES[lower] ?? LANGUAGE_NAMES[base] ?? trimmed.toUpperCase();
}

export function formatCodecLabel(codec?: string): string {
  if (!codec) return '';
  const trimmed = codec.trim();
  if (!trimmed) return '';
  return CODEC_LABELS[trimmed.toLowerCase()] ?? trimmed.toUpperCase();
}

export function formatTrackHeadline(params: {
  type: 'audio' | 'subtitle';
  index: number;
  ordinal?: number;
  origin: 'source' | 'external';
  externalPath?: string;
  language?: string;
  title?: string;
}): { primary: string; secondary?: string } {
  const langName = formatLanguageName(params.language);
  const rawTitle = params.title?.trim();
  const extFilename = params.origin === 'external' && params.externalPath
    ? basenameOfPath(params.externalPath)
    : undefined;

  const isRedundantTitle = Boolean(
    rawTitle && (
      GENERIC_LAYOUT_TITLES.has(rawTitle.toLowerCase()) ||
      (langName && rawTitle.toLowerCase() === langName.toLowerCase()) ||
      (params.language && rawTitle.toLowerCase() === params.language.trim().toLowerCase())
    ),
  );

  const meaningfulTitle = rawTitle && !isRedundantTitle ? rawTitle : undefined;
  const fallback = extFilename ?? `${params.type === 'audio' ? 'Audio' : 'Subtitle'} ${(params.ordinal ?? params.index) + 1}`;

  if (langName && meaningfulTitle) {
    return { primary: langName, secondary: meaningfulTitle };
  }
  if (langName) {
    return { primary: langName, ...(extFilename ? { secondary: extFilename } : {}) };
  }
  if (meaningfulTitle) {
    return { primary: meaningfulTitle };
  }
  return { primary: fallback };
}

export function formatTrackSectionMeta(
  enabledAudio: number,
  totalAudio: number,
  enabledSubtitles: number,
  totalSubtitles: number,
): string | undefined {
  const parts: string[] = [];
  if (totalAudio > 0) {
    parts.push(enabledAudio === totalAudio ? `${totalAudio} audio` : `${enabledAudio}/${totalAudio} audio`);
  }
  if (totalSubtitles > 0) {
    parts.push(enabledSubtitles === totalSubtitles ? `${totalSubtitles} sub` : `${enabledSubtitles}/${totalSubtitles} sub`);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export function formatTrackSpecSummary(track?: {
  codec?: string;
  channels?: number;
  channelLayout?: string;
  sampleRate?: number;
  bitrateKbps?: number;
}): string {
  if (!track) return '';
  const parts: string[] = [];
  const codec = formatCodecLabel(track.codec);
  if (codec) parts.push(codec);
  const ch = formatChannelLayoutShort(track.channels, track.channelLayout);
  if (ch) parts.push(ch);
  if (track.sampleRate) parts.push(`${Math.round(track.sampleRate / 100) / 10} kHz`);
  if (track.bitrateKbps) parts.push(`${track.bitrateKbps} kbps`);
  return parts.join(' · ');
}

/**
 * How an edited timeline writes its audio: every track is cut, so it is new
 * sound and is encoded, a Copy track with the run's audio default
 * (timelineAudioEncoding). Null fallback: the run has no audio.
 */
export interface CutAudio {
  outputPath: string;
  fallback: TimelineAudioEncoding | null;
}

/** The CutAudio of these settings, for an edited timeline written as `outputFormat`. */
export function cutAudioFor(encoding: EncodingSettings, outputFormat: string): CutAudio {
  const outputPath = `output.${outputFormat}`;
  const noAudio = encoding.mode === 'advanced' && /(?:^|\s)-an(?:\s|$)/.test(encoding.customArgs);
  const defaults = encoding.mode === 'simple'
    ? { audioCodec: encoding.simple.audioCodec, audioBitrateKbps: encoding.simple.audioBitrateKbps, audioChannels: encoding.simple.audioChannels }
    : undefined;
  return { outputPath, fallback: noAudio ? null : timelineAudioEncoding(outputPath, defaults) };
}

/** What an enabled track is written as on an edited timeline, e.g. "AAC 192k". */
function cutAudioLabel(lane: ResolvedAudioLane, cut: CutAudio): string | null {
  if (!cut.fallback) return null;
  const encoding = cutAudioEncoding(lane, cut.outputPath, cut.fallback);
  return `${audioCodecName(encoding.codec)}${encoding.bitrateKbps ? ` ${encoding.bitrateKbps}k` : ''}`;
}

/**
 * Why an audio track set to Copy is encoded on an edited timeline, for its
 * tooltip and inspector, or null when nothing differs from what it says.
 */
export function cutAudioNote(lane: ResolvedAudioLane, cut: CutAudio | null | undefined): string | null {
  if (!cut || !lane.enabled || lane.effectiveAction !== 'copy') return null;
  const label = cutAudioLabel(lane, cut);
  if (!label) return null;
  return `The video is cut on the timeline, so this track is cut too. Cut sound is new sound and can't be copied: it is encoded as ${label}, the audio setting in Output. Close Tracks, or leave the video uncut, to copy it.`;
}

export function formatAudioOutputBadge(lane: ResolvedAudioLane, cut?: CutAudio | null): string {
  if (!lane.enabled) {
    return lane.inheritMutedByGlobal ? 'Muted (Global None)' : 'Muted';
  }
  if (cut && lane.effectiveAction === 'copy') {
    const label = cutAudioLabel(lane, cut);
    if (label) return `${label} (cut)`;
  }
  if (lane.effectiveAction === 'copy') return 'Copy';
  const codec = (lane.codec ?? 'aac').toUpperCase();
  const bitrate = lane.codec && LOSSY_TRACK_AUDIO_CODECS.has(lane.codec) && lane.bitrateKbps ? ` ${lane.bitrateKbps}k` : '';
  const ch = lane.channels ? ` ${formatChannelLayoutShort(lane.channels)}` : '';
  return `${lane.autoEncodedForDsp ? 'Auto ' : ''}${codec}${bitrate}${ch}`;
}

/**
 * Why these settings cannot be written as `outputFormat` at all, in plain
 * sentences (outputContainerProblems), or none. `timeline` when Tracks is
 * open with clips: its audio is encoded as cutAudioFor says.
 */
export function outputProblemsFor(params: {
  encoding: EncodingSettings;
  outputFormat: string;
  sourceTracks: ContainerTrack[] | undefined;
  timeline: boolean;
}): string[] {
  const { encoding, outputFormat } = params;
  const args = resolveEncodingArgs(encoding);
  const noAudio = encoding.mode === 'simple' ? encoding.simple.audioCodec === 'none' : /(?:^|\s)-an(?:\s|$)/.test(args);
  const lanes = noAudio ? [] : resolveAudioTrackPlan({
    sourceTracks: params.sourceTracks,
    audioTracks: encoding.audioTracks,
    audioTrackRules: encoding.audioTrackRules,
    externalTracks: encoding.externalTracks,
    audioTrackOrder: encoding.audioTrackOrder,
    defaults: buildEncodingDefaults(encoding),
  });
  return outputContainerProblems({
    output: outputFormat,
    videoEncoder: videoEncoderOf(splitArgs(args)),
    audioCodecs: writtenAudioCodecs(lanes, params.timeline ? cutAudioFor(encoding, outputFormat) : null),
  });
}

export function getTrackCompatibilityWarnings(params: {
  outputFormat: string;
  audioLanes: ResolvedAudioLane[];
  subtitleLanes: ResolvedSubtitleLane[];
  isBatch?: boolean;
  hasExternalTracks?: boolean;
  /** Set on an edited timeline: its audio is encoded as this says. */
  cut?: CutAudio | null;
}): string[] {
  const warnings: string[] = [];
  const ext = params.outputFormat.toLowerCase();
  const enabledSubs = params.subtitleLanes.filter(l => l.enabled && !l.burnIn);
  const enabledAudio = params.audioLanes.filter(l => l.enabled);
  const subtitleCodec = (lane: ResolvedSubtitleLane) => lane.sourceTrack?.codec
    ?? lane.external?.probed?.codec
    ?? (lane.external?.path.match(/\.([^./\\]+)$/)?.[1]);

  const pictures = enabledSubs.filter(lane => subtitleOutputCodec(ext, subtitleCodec(lane)) === null);
  if (pictures.length > 0) {
    warnings.push(`Picture subtitles (PGS, VobSub) can't go into .${ext}, so ${pictures.length === 1 ? 'that track is' : `those ${pictures.length} tracks are`} left out. Choose MKV to keep them, or burn one in.`);
  }
  const styled = enabledSubs.filter(lane => subtitleOutputCodec(ext, subtitleCodec(lane)) !== 'copy'
    && /^(ass|ssa)$/i.test(subtitleCodec(lane) ?? ''));
  if (styled.length > 0) {
    warnings.push(`ASS subtitles are written to .${ext} as plain text, without their fonts, colours and positions. Choose MKV to keep the styling.`);
  }

  const audioProblems = outputContainerProblems({ output: ext, videoEncoder: null, audioCodecs: writtenAudioCodecs(enabledAudio, params.cut ?? null) });
  warnings.push(...audioProblems);

  if (ext === 'webm' && !params.cut) {
    const incompatibleWebm = enabledAudio.some(l => {
      const codec = l.effectiveAction === 'encode'
        ? l.codec
        : (l.sourceTrack?.codec ?? l.external?.probed?.codec)?.toLowerCase();
      return codec && !['opus', 'vorbis'].includes(codec);
    });
    if (incompatibleWebm) {
      warnings.push('WebM requires Opus or Vorbis audio. Set enabled audio tracks to Opus or choose MKV.');
    }
  }

  if (params.isBatch && params.hasExternalTracks) {
    warnings.push('Batch mode is active: external tracks you attach here will be muxed into every queued video.');
  }

  return warnings;
}

export function codecLabel(codec: TrackAudioCodec): string {
  switch (codec) {
    case 'aac': return 'AAC';
    case 'opus': return 'Opus';
    case 'flac': return 'FLAC (lossless)';
    case 'ac3': return 'AC-3';
    case 'pcm_s16le': return 'PCM 16-bit';
  }
}

export function basenameOfPath(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

/** The tooltip of an added track's badge: its file, and which stream of it when the file was added by stream. */
export function externalBadgeTitle(external: ExternalTrack | undefined): string | undefined {
  if (!external) return undefined;
  if (external.streamIndex === undefined) return external.path;
  return `${external.path} (${external.type} stream ${external.streamIndex + 1})`;
}
