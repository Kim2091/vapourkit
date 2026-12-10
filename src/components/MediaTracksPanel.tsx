import { memo, useState, type DragEvent } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  GripVertical,
  Plus,
  RotateCcw,
  Star,
  Trash2,
} from 'lucide-react';
import type { EncodingSettings, TrackAudioCodec, VideoInfo } from '../electron.d';
import { withSimpleEncoding } from '../../electron/encodingSettings';
import {
  LOSSY_TRACK_AUDIO_CODECS,
  TRACK_AUDIO_CODECS,
  resolveAudioTrackPlan,
  resolveSubtitleTrackPlan,
  sanitizeTrackLanguage,
  sanitizeTrackTitle,
  type ResolvedAudioLane,
  type ResolvedSubtitleLane,
} from '../../electron/mediaTracks';
import {
  addExternalFileToEncoding,
  buildEncodingDefaults,
  codecLabel,
  cutAudioFor,
  cutAudioNote,
  externalBadgeTitle,
  formatAudioOutputBadge,
  formatTrackHeadline,
  formatTrackSectionMeta,
  formatTrackSpecSummary,
  getTrackCompatibilityWarnings,
  moveTrackInOrder,
  patchAudioLane,
  patchSubtitleLane,
  removeExternalTrackFromEncoding,
  reorderTrackOrder,
  setAllTracksEnabled,
  toggleAudioSolo,
  setBurnInTrack,
  toggleExclusiveDefault,
  type CutAudio,
} from '../utils/trackStudio';
import { Section, SectionButton } from './Section';

const FIELD =
  'w-full min-w-0 h-7 bg-ink-900 border border-ink-750 rounded px-2 text-[11px] text-ink-200 focus:outline-none focus:border-accent-500 disabled:opacity-50';

const BITRATE_OPTIONS = [96, 128, 160, 192, 256, 320, 384, 448, 640];

interface MediaTracksPanelProps {
  video: VideoInfo | null;
  encoding: EncodingSettings;
  onChange: (encoding: EncodingSettings) => void;
  disabled: boolean;
  outputFormat: string;
  isBatch?: boolean;
  /** Tracks is open with clips: every track is cut, so Copy is encoded (cutAudioFor). */
  timeline?: boolean;
}

export const MediaTracksPanel = memo<MediaTracksPanelProps>(({
  video,
  encoding,
  onChange,
  disabled,
  outputFormat,
  isBatch = false,
  timeline = false,
}) => {
  const [expandedTokens, setExpandedTokens] = useState<Record<string, boolean>>({});
  const [dragState, setDragState] = useState<{
    type: 'audio' | 'subtitle';
    draggedToken: string | null;
    overToken: string | null;
  }>({ type: 'audio', draggedToken: null, overToken: null });
  const [pickingKind, setPickingKind] = useState<'audio' | 'subtitle' | null>(null);

  if (!video) return null;

  const sourceTracks = video.tracks;
  const audioLanes = resolveAudioTrackPlan({
    sourceTracks,
    audioTracks: encoding.audioTracks,
    audioTrackRules: encoding.audioTrackRules,
    externalTracks: encoding.externalTracks,
    audioTrackOrder: encoding.audioTrackOrder,
    defaults: buildEncodingDefaults(encoding),
  });
  const subtitleLanes = resolveSubtitleTrackPlan({
    sourceTracks,
    subtitleTracks: encoding.subtitleTracks,
    subtitleTrackRules: encoding.subtitleTrackRules,
    externalTracks: encoding.externalTracks,
    subtitleTrackOrder: encoding.subtitleTrackOrder,
  });

  const audioTokens = audioLanes.map(l => l.token);
  const subtitleTokens = subtitleLanes.map(l => l.token);
  const enabledAudioCount = audioLanes.filter(l => l.enabled).length;
  const enabledSubtitleCount = subtitleLanes.filter(l => l.enabled).length;
  const customModeHasAn = encoding.mode === 'advanced' && /(?:^|\s)-an(?:\s|$)/.test(encoding.customArgs);
  const globalAudioNone = encoding.mode === 'simple' && encoding.simple.audioCodec === 'none';

  const globalDefaultSummary = encoding.mode === 'simple'
    ? encoding.simple.audioCodec === 'none'
      ? 'Remove all'
      : encoding.simple.audioCodec && encoding.simple.audioCodec !== 'copy'
        ? `${encoding.simple.audioCodec.toUpperCase()} ${encoding.simple.audioBitrateKbps ?? 192}k`
        : 'Copy'
    : 'Copy (Custom)';

  const toggleExpanded = (tokenKey: string) => {
    setExpandedTokens(prev => ({ ...prev, [tokenKey]: !prev[tokenKey] }));
  };

  const handleAddExternal = async (kind: 'audio' | 'subtitle') => {
    if (disabled || pickingKind) return;
    setPickingKind(kind);
    try {
      const picked = await window.electronAPI.selectExternalTrack({ kind });
      if (!picked) return;
      const { encoding: updated, added } = addExternalFileToEncoding(
        encoding,
        picked,
        { audio: audioTokens, subtitle: subtitleTokens },
        { audio: audioLanes.some(l => l.isDefault), subtitle: subtitleLanes.some(l => l.isDefault) },
      );
      onChange(updated);
      // One new track opens for its settings; a file of several stays a list to read.
      const tokens = [...added.audio.map(t => `audio:${t}`), ...added.subtitle.map(t => `subtitle:${t}`)];
      if (tokens.length === 1) {
        setExpandedTokens(prev => ({ ...prev, [tokens[0]]: true }));
      }
    } finally {
      setPickingKind(null);
    }
  };

  const makeDragHandlers = (type: 'audio' | 'subtitle', token: string, tokens: string[]) => ({
    onDragStart: (e: DragEvent) => {
      e.dataTransfer.effectAllowed = 'move';
      setDragState({ type, draggedToken: token, overToken: null });
    },
    onDragOver: (e: DragEvent) => {
      if (dragState.type !== type || !dragState.draggedToken || dragState.draggedToken === token) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (dragState.overToken !== token) {
        setDragState(prev => ({ ...prev, overToken: token }));
      }
    },
    onDragLeave: () => {
      if (dragState.overToken === token) {
        setDragState(prev => ({ ...prev, overToken: null }));
      }
    },
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      const orderKey = type === 'audio' ? 'audioTrackOrder' : 'subtitleTrackOrder';
      if (dragState.type === type && dragState.draggedToken) {
        const nextOrder = reorderTrackOrder(tokens, dragState.draggedToken, token);
        if (nextOrder) {
          onChange({ ...encoding, [orderKey]: nextOrder });
        }
      }
      setDragState({ type, draggedToken: null, overToken: null });
    },
    onDragEnd: () => {
      setDragState({ type, draggedToken: null, overToken: null });
    },
  });

  const cut = timeline ? cutAudioFor(encoding, outputFormat) : null;
  const warnings = getTrackCompatibilityWarnings({
    outputFormat,
    audioLanes,
    subtitleLanes,
    isBatch,
    hasExternalTracks: Boolean(encoding.externalTracks?.length),
    cut,
  });

  const sectionMeta = formatTrackSectionMeta(
    enabledAudioCount,
    audioLanes.length,
    enabledSubtitleCount,
    subtitleLanes.length,
  );

  return (
    <Section title="Audio & subtitles" meta={sectionMeta}>
      <fieldset disabled={disabled} className="min-w-0 p-3 space-y-3 text-xs disabled:opacity-50">
        {sourceTracks === undefined && !encoding.externalTracks?.length ? (
          <p className="text-ink-400">
            Track information is unavailable. Reload the video after repairing FFmpeg in setup, or attach an external track below.
          </p>
        ) : (
          <p className="text-[11px] text-ink-500">
            Click any track for codecs, gain & sync.{isBatch ? ' Batch jobs match source tracks by order.' : ''}
          </p>
        )}

        {/* Audio Group */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-display text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-300">
              Audio{audioLanes.length > 0 ? ` (${enabledAudioCount}/${audioLanes.length})` : ''}
            </span>
            <div className="flex items-center gap-1">
              {(audioLanes.length > 1 || (audioLanes.length === 1 && enabledAudioCount === 0)) && (
                <SectionButton
                  title="Enable all audio tracks"
                  disabled={disabled}
                  onClick={() => onChange(setAllTracksEnabled(encoding, 'audio', true, sourceTracks))}
                >
                  Keep all
                </SectionButton>
              )}
              {audioLanes.length > 1 && (
                <SectionButton
                  title="Mute all audio tracks"
                  disabled={disabled}
                  onClick={() => onChange(setAllTracksEnabled(encoding, 'audio', false, sourceTracks))}
                >
                  Mute all
                </SectionButton>
              )}
              <SectionButton
                title="Attach external audio file"
                disabled={disabled || pickingKind !== null}
                onClick={() => { void handleAddExternal('audio'); }}
              >
                <Plus className="w-3 h-3" />
                Add
              </SectionButton>
            </div>
          </div>

          {globalAudioNone && (
            <div className="flex items-center justify-between gap-2 px-2 py-1.5 rounded bg-warn-900/30 border border-warn-700/40 text-warn-300 text-[11px]">
              <span>Global audio is set to Remove all; lanes on Inherit are muted.</span>
              <button
                type="button"
                className="flex-shrink-0 px-2 py-0.5 rounded bg-ink-850 border border-warn-600/50 text-warn-200 hover:bg-ink-800"
                onClick={() => onChange(withSimpleEncoding(encoding, { ...encoding.simple, audioCodec: 'copy' }))}
              >
                Use Copy
              </button>
            </div>
          )}

          {customModeHasAn && (
            <p className="px-2 py-1.5 rounded bg-warn-900/30 border border-warn-700/40 text-warn-300 text-[11px]">
              Custom FFmpeg arguments contain <code className="font-mono">-an</code>, which removes all audio output.
            </p>
          )}

          {audioLanes.length === 0 ? (
            <p className="text-[11px] text-ink-500 py-1">No audio tracks. Click Add to attach an external audio file.</p>
          ) : (
            <div className="space-y-1.5">
              {audioLanes.map((lane, index) => (
                <AudioLaneCard
                  key={lane.token}
                  lane={lane}
                  index={index}
                  total={audioLanes.length}
                  expanded={Boolean(expandedTokens[`audio:${lane.token}`])}
                  isDragOver={dragState.type === 'audio' && dragState.overToken === lane.token}
                  globalDefaultSummary={globalDefaultSummary}
                  cut={cut}
                  disabled={disabled}
                  onToggleExpand={() => toggleExpanded(`audio:${lane.token}`)}
                  onToggleMute={() => onChange(patchAudioLane(encoding, lane.token, sourceTracks, { enabled: !lane.enabled }))}
                  onToggleSolo={() => onChange(toggleAudioSolo(encoding, lane.token, sourceTracks))}
                  onToggleDefault={() => onChange(toggleExclusiveDefault(encoding, 'audio', lane.token, sourceTracks))}
                  onPatchRule={patch => onChange(patchAudioLane(encoding, lane.token, sourceTracks, patch))}
                  onMove={delta => {
                    const nextOrder = moveTrackInOrder(audioTokens, lane.token, delta);
                    if (nextOrder) onChange({ ...encoding, audioTrackOrder: nextOrder });
                  }}
                  onRemoveExternal={lane.external
                    ? () => onChange(removeExternalTrackFromEncoding(encoding, 'audio', lane.external!.id))
                    : undefined}
                  dragHandlers={makeDragHandlers('audio', lane.token, audioTokens)}
                />
              ))}
            </div>
          )}
        </div>

        {/* Subtitle Group */}
        <div className="space-y-1.5 pt-2 border-t border-ink-900">
          <div className="flex items-center justify-between gap-2">
            <span className="font-display text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-300">
              Subtitles{subtitleLanes.length > 0 ? ` (${enabledSubtitleCount}/${subtitleLanes.length})` : ''}
            </span>
            <div className="flex items-center gap-1">
              {(subtitleLanes.length > 1 || (subtitleLanes.length === 1 && enabledSubtitleCount === 0)) && (
                <SectionButton
                  title="Enable all subtitle tracks"
                  disabled={disabled}
                  onClick={() => onChange(setAllTracksEnabled(encoding, 'subtitle', true, sourceTracks))}
                >
                  Keep all
                </SectionButton>
              )}
              {subtitleLanes.length > 1 && (
                <SectionButton
                  title="Remove all subtitle tracks"
                  disabled={disabled}
                  onClick={() => onChange(setAllTracksEnabled(encoding, 'subtitle', false, sourceTracks))}
                >
                  Remove all
                </SectionButton>
              )}
              <SectionButton
                title="Attach external subtitle file"
                disabled={disabled || pickingKind !== null}
                onClick={() => { void handleAddExternal('subtitle'); }}
              >
                <Plus className="w-3 h-3" />
                Add
              </SectionButton>
            </div>
          </div>

          {subtitleLanes.length === 0 ? (
            <p className="text-[11px] text-ink-500 py-1">No subtitle tracks. Click Add to attach .srt / .ass / .sup subtitles.</p>
          ) : (
            <div className="space-y-1.5">
              {subtitleLanes.map((lane, index) => (
                <SubtitleLaneCard
                  key={lane.token}
                  lane={lane}
                  index={index}
                  total={subtitleLanes.length}
                  expanded={Boolean(expandedTokens[`subtitle:${lane.token}`])}
                  isDragOver={dragState.type === 'subtitle' && dragState.overToken === lane.token}
                  disabled={disabled}
                  onToggleExpand={() => toggleExpanded(`subtitle:${lane.token}`)}
                  onToggleMute={() => onChange(patchSubtitleLane(encoding, lane.token, sourceTracks, { enabled: !lane.enabled }))}
                  onToggleDefault={() => onChange(toggleExclusiveDefault(encoding, 'subtitle', lane.token, sourceTracks))}
                  onToggleForced={() => onChange(patchSubtitleLane(encoding, lane.token, sourceTracks, { forced: !lane.forced }))}
                  onToggleBurnIn={() => onChange(lane.burnIn
                    ? patchSubtitleLane(encoding, lane.token, sourceTracks, { burnIn: false })
                    : setBurnInTrack(encoding, lane.token, sourceTracks))}
                  onPatchRule={patch => onChange(patchSubtitleLane(encoding, lane.token, sourceTracks, patch))}
                  onMove={delta => {
                    const nextOrder = moveTrackInOrder(subtitleTokens, lane.token, delta);
                    if (nextOrder) onChange({ ...encoding, subtitleTrackOrder: nextOrder });
                  }}
                  onRemoveExternal={lane.external
                    ? () => onChange(removeExternalTrackFromEncoding(encoding, 'subtitle', lane.external!.id))
                    : undefined}
                  dragHandlers={makeDragHandlers('subtitle', lane.token, subtitleTokens)}
                />
              ))}
            </div>
          )}
        </div>

        {warnings.map((warning, i) => (
          <p key={i} className="text-[11px] text-warn-400 leading-relaxed">
            {warning}
          </p>
        ))}
      </fieldset>
    </Section>
  );
});

MediaTracksPanel.displayName = 'MediaTracksPanel';

const AudioLaneCard = memo<{
  lane: ResolvedAudioLane;
  index: number;
  total: number;
  expanded: boolean;
  isDragOver: boolean;
  globalDefaultSummary: string;
  /** Set on an edited timeline: what a Copy track is encoded as. */
  cut: CutAudio | null;
  disabled: boolean;
  onToggleExpand: () => void;
  onToggleMute: () => void;
  onToggleSolo: () => void;
  onToggleDefault: () => void;
  onPatchRule: (patch: Record<string, unknown>) => void;
  onMove: (delta: -1 | 1) => void;
  onRemoveExternal?: () => void;
  dragHandlers: {
    onDragStart: (e: DragEvent) => void;
    onDragOver: (e: DragEvent) => void;
    onDragLeave: () => void;
    onDrop: (e: DragEvent) => void;
    onDragEnd: () => void;
  };
}>(({
  lane,
  index,
  total,
  expanded,
  isDragOver,
  globalDefaultSummary,
  cut,
  disabled,
  onToggleExpand,
  onToggleMute,
  onToggleSolo,
  onToggleDefault,
  onPatchRule,
  onMove,
  onRemoveExternal,
  dragHandlers,
}) => {
  const isExternal = lane.origin === 'external';
  const badgeText = isExternal ? 'EXT' : `A${(lane.ordinal ?? 0) + 1}`;
  const specText = formatTrackSpecSummary(isExternal ? lane.external?.probed : lane.sourceTrack);
  const headline = formatTrackHeadline({
    type: 'audio',
    index,
    ordinal: lane.ordinal,
    origin: lane.origin,
    externalPath: lane.external?.path,
    language: lane.language,
    title: lane.title,
  });
  const outputBadge = formatAudioOutputBadge(lane, cut);
  const cutNote = cutAudioNote(lane, cut);
  const currentRuleCodec = lane.codec ?? 'aac';
  const showEncodeOptions = lane.configuredAction === 'encode' || lane.effectiveAction === 'encode';
  const showBitrate = showEncodeOptions && LOSSY_TRACK_AUDIO_CODECS.has(currentRuleCodec);
  const hasModifiers = lane.enabled && (lane.gainDb !== 0 || lane.loudnessNorm || lane.delayMs !== 0 || lane.autoEncodedForDsp);

  return (
    <div
      draggable={!disabled && total > 1}
      {...dragHandlers}
      className={`rounded border border-l-2 transition-colors ${
        isDragOver
          ? 'border-accent-500 border-l-accent-400 bg-ink-850'
          : lane.enabled
            ? 'border-ink-800 border-l-accent-500/75 bg-ink-900/75'
            : 'border-ink-800 border-l-ink-700 bg-ink-900/50 opacity-60'
      }`}
    >
      <div className="px-2 py-1.5 flex items-center gap-2 min-w-0">
        {total > 1 && (
          <span
            className="text-ink-600 hover:text-ink-400 cursor-grab active:cursor-grabbing flex-shrink-0 -mr-0.5"
            title="Drag to reorder output track"
          >
            <GripVertical className="w-3.5 h-3.5" />
          </span>
        )}
        <span
          title={externalBadgeTitle(lane.external)}
          className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold flex-shrink-0 ${
            isExternal
              ? 'bg-accent-500/20 text-accent-300 border border-accent-500/30'
              : 'bg-ink-850 text-accent-300 border border-ink-750'
          }`}
        >
          {badgeText}
        </span>

        <button
          type="button"
          onClick={onToggleExpand}
          className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent-500 rounded px-0.5"
        >
          <div className="flex items-baseline gap-1.5 min-w-0">
            <span className="max-w-full flex-shrink-0 text-[11.5px] font-medium text-ink-100 truncate">{headline.primary}</span>
            {headline.secondary && (
              <span className="min-w-0 text-[10.5px] text-ink-400 truncate">· {headline.secondary}</span>
            )}
          </div>
          <div className="flex items-center gap-1.5 min-w-0 text-[10.5px] mt-0.5">
            {specText && <span className="text-ink-400 truncate">{specText}</span>}
            <span
              className={`flex-shrink-0 font-medium ${
                !lane.enabled
                  ? 'text-bad-400'
                  : lane.autoEncodedForDsp || cutNote
                    ? 'text-warn-300'
                    : lane.effectiveAction === 'encode'
                      ? 'text-accent-400'
                      : 'text-ink-500'
              }`}
              title={cutNote ?? undefined}
            >
              {specText ? `→ ${outputBadge}` : outputBadge}
            </span>
          </div>
          {hasModifiers && (
            <div className="flex flex-wrap items-center gap-1 mt-1">
              {lane.gainDb !== 0 && (
                <span className="px-1.5 rounded text-[10px] font-mono bg-ink-850 border border-ink-750 text-ink-300">
                  {lane.gainDb > 0 ? `+${lane.gainDb}` : lane.gainDb} dB
                </span>
              )}
              {lane.loudnessNorm && (
                <span className="px-1.5 rounded text-[10px] font-mono bg-accent-500/15 border border-accent-500/30 text-accent-300">
                  R128
                </span>
              )}
              {lane.delayMs !== 0 && (
                <span className="px-1.5 rounded text-[10px] font-mono bg-ink-850 border border-ink-750 text-ink-300">
                  {lane.delayMs > 0 ? `+${lane.delayMs}` : lane.delayMs}ms
                </span>
              )}
            </div>
          )}
        </button>

        <div className="flex items-center gap-1 flex-shrink-0">
          <button
            type="button"
            title={lane.enabled ? 'Mute (remove track from output)' : 'Unmute track'}
            aria-label={`Mute ${badgeText}`}
            aria-pressed={!lane.enabled}
            onClick={onToggleMute}
            className={`w-6 h-5 rounded text-[10px] font-mono font-semibold border transition-colors ${
              !lane.enabled
                ? 'bg-bad-900/50 border-bad-600/60 text-bad-300'
                : 'bg-ink-850 border-ink-750 text-ink-400 hover:text-ink-200'
            }`}
          >
            M
          </button>
          {total > 1 && (
            <button
              type="button"
              title="Solo (mute other audio tracks)"
              aria-label={`Solo ${badgeText}`}
              onClick={onToggleSolo}
              className="w-6 h-5 rounded text-[10px] font-mono font-semibold border bg-ink-850 border-ink-750 text-ink-400 hover:text-ink-200"
            >
              S
            </button>
          )}
          <button
            type="button"
            title={lane.isDefault ? 'Default audio stream' : 'Mark as default audio stream'}
            aria-label={`Default ${badgeText}`}
            aria-pressed={lane.isDefault}
            onClick={onToggleDefault}
            className={`w-6 h-5 rounded inline-flex items-center justify-center border transition-colors ${
              lane.isDefault
                ? 'bg-accent-500/20 border-accent-500/50 text-accent-400'
                : 'bg-ink-850 border-ink-750 text-ink-500 hover:text-ink-200'
            }`}
          >
            <Star className="w-3 h-3" fill={lane.isDefault ? 'currentColor' : 'none'} />
          </button>
          <button
            type="button"
            title={expanded ? 'Collapse track inspector' : 'Expand track inspector'}
            aria-expanded={expanded}
            onClick={onToggleExpand}
            className="w-5 h-5 rounded inline-flex items-center justify-center text-ink-400 hover:text-ink-200"
          >
            {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="px-2.5 py-2 border-t border-ink-800 bg-ink-950/60 space-y-2 text-[11px]">
          {cutNote && <p className="text-[10.5px] text-warn-300 leading-snug">{cutNote}</p>}
          <div className="grid grid-cols-2 gap-2">
            <label className="block min-w-0">
              <span className="text-[10px] text-ink-400 block mb-0.5">Mode</span>
              <select
                className={FIELD}
                value={lane.configuredAction}
                onChange={e => {
                  const val = e.target.value as 'inherit' | 'copy' | 'encode';
                  onPatchRule({
                    action: val,
                    ...(val === 'encode' && !lane.codec ? { codec: 'aac' as TrackAudioCodec, bitrateKbps: 192 } : {}),
                  });
                }}
              >
                {!isExternal && <option value="inherit">Inherit ({globalDefaultSummary})</option>}
                <option value="copy">Copy (passthrough)</option>
                <option value="encode">Encode per-track</option>
              </select>
            </label>

            {showEncodeOptions ? (
              <label className="block min-w-0">
                <span className="text-[10px] text-ink-400 block mb-0.5">Codec</span>
                <select
                  className={FIELD}
                  value={currentRuleCodec}
                  onChange={e => onPatchRule({
                    action: 'encode',
                    codec: e.target.value as TrackAudioCodec,
                  })}
                >
                  {TRACK_AUDIO_CODECS.map(c => (
                    <option key={c} value={c}>{codecLabel(c)}</option>
                  ))}
                </select>
              </label>
            ) : (
              <label className="block min-w-0">
                <span className="text-[10px] text-ink-400 block mb-0.5">Sync offset (ms)</span>
                <div className="flex gap-1">
                  <input
                    type="number"
                    min={-60000}
                    max={60000}
                    step={10}
                    className={FIELD}
                    value={lane.delayMs}
                    onChange={e => {
                      const val = Number(e.target.value);
                      onPatchRule({ delayMs: Number.isFinite(val) ? Math.max(-60000, Math.min(60000, Math.round(val))) : 0 });
                    }}
                  />
                  {lane.delayMs !== 0 && (
                    <button
                      type="button"
                      title="Reset sync offset"
                      onClick={() => onPatchRule({ delayMs: 0 })}
                      className="px-1.5 rounded bg-ink-850 border border-ink-750 text-ink-400 hover:text-ink-200"
                    >
                      <RotateCcw className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </label>
            )}
          </div>

          {showEncodeOptions && (
            <div className="grid grid-cols-3 gap-2">
              {showBitrate && (
                <label className="block min-w-0">
                  <span className="text-[10px] text-ink-400 block mb-0.5">Bitrate</span>
                  <select
                    className={FIELD}
                    value={lane.bitrateKbps ?? 192}
                    onChange={e => onPatchRule({ bitrateKbps: Number(e.target.value) })}
                  >
                    {BITRATE_OPTIONS.map(rate => (
                      <option key={rate} value={rate}>{rate} kbps</option>
                    ))}
                  </select>
                </label>
              )}
              <label className="block min-w-0">
                <span className="text-[10px] text-ink-400 block mb-0.5">Channels</span>
                <select
                  className={FIELD}
                  value={lane.channels ?? 0}
                  onChange={e => onPatchRule({ channels: Number(e.target.value) })}
                >
                  <option value={0}>Keep source</option>
                  <option value={1}>Mono (1.0)</option>
                  <option value={2}>Stereo (2.0)</option>
                  <option value={6}>5.1 surround</option>
                  <option value={8}>7.1 surround</option>
                </select>
              </label>
              <label className="block min-w-0">
                <span className="text-[10px] text-ink-400 block mb-0.5">Sync (ms)</span>
                <input
                  type="number"
                  min={-60000}
                  max={60000}
                  step={10}
                  className={FIELD}
                  value={lane.delayMs}
                  onChange={e => {
                    const val = Number(e.target.value);
                    onPatchRule({ delayMs: Number.isFinite(val) ? Math.max(-60000, Math.min(60000, Math.round(val))) : 0 });
                  }}
                />
              </label>
            </div>
          )}

          {/* Gain & Loudness */}
          <div className="space-y-1.5 pt-1 border-t border-ink-900">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] text-ink-400">
                Gain: <strong className="font-mono text-ink-200">{lane.gainDb > 0 ? `+${lane.gainDb}` : lane.gainDb} dB</strong>
              </span>
              {lane.gainDb !== 0 && (
                <button
                  type="button"
                  onClick={() => onPatchRule({ gainDb: 0 })}
                  className="text-[10px] text-accent-400 hover:underline"
                >
                  Reset 0 dB
                </button>
              )}
            </div>
            <input
              type="range"
              min={-24}
              max={24}
              step={0.5}
              value={lane.gainDb}
              onChange={e => onPatchRule({ gainDb: Number(e.target.value) })}
              className="w-full h-1.5 bg-ink-850 rounded-lg appearance-none cursor-pointer accent-accent-500"
            />
            <label className="flex items-center gap-2 text-[11px] text-ink-300">
              <input
                type="checkbox"
                checked={lane.loudnessNorm}
                onChange={e => onPatchRule({ loudnessNorm: e.target.checked })}
              />
              <span>Loudness normalize (EBU R128)</span>
            </label>
            {lane.autoEncodedForDsp && (
              <p className="text-[10px] text-warn-300">
                DSP or channel downmix requires re-encoding; stream auto-encodes as {codecLabel(currentRuleCodec)}.
              </p>
            )}
          </div>

          {/* Language & Title */}
          <div className="grid grid-cols-3 gap-2">
            <label className="block min-w-0">
              <span className="text-[10px] text-ink-400 block mb-0.5">Language</span>
              <input
                type="text"
                maxLength={16}
                placeholder={lane.sourceTrack?.language ?? 'eng'}
                className={FIELD}
                value={lane.language ?? ''}
                onChange={e => onPatchRule({ language: e.target.value === '' ? undefined : sanitizeTrackLanguage(e.target.value) ?? lane.language })}
              />
            </label>
            <label className="block min-w-0 col-span-2">
              <span className="text-[10px] text-ink-400 block mb-0.5">Stream title</span>
              <input
                type="text"
                maxLength={120}
                placeholder={lane.sourceTrack?.title ?? 'Track title'}
                className={FIELD}
                value={lane.title ?? ''}
                onChange={e => onPatchRule({ title: e.target.value.replace(/[\r\n\0]/g, '').slice(0, 120) })}
                onBlur={e => onPatchRule({ title: sanitizeTrackTitle(e.target.value) })}
              />
            </label>
          </div>

          {/* Reorder / Remove footer */}
          {(total > 1 || onRemoveExternal) && (
            <div className="flex items-center justify-between pt-1 border-t border-ink-900">
              <div className="flex items-center gap-1">
                {total > 1 && (
                  <>
                    <button
                      type="button"
                      disabled={disabled || index === 0}
                      onClick={() => onMove(-1)}
                      className="px-1.5 py-0.5 rounded bg-ink-850 border border-ink-750 text-[10px] text-ink-300 inline-flex items-center gap-0.5 disabled:opacity-40"
                    >
                      <ChevronUp className="w-3 h-3" /> Up
                    </button>
                    <button
                      type="button"
                      disabled={disabled || index === total - 1}
                      onClick={() => onMove(1)}
                      className="px-1.5 py-0.5 rounded bg-ink-850 border border-ink-750 text-[10px] text-ink-300 inline-flex items-center gap-0.5 disabled:opacity-40"
                    >
                      <ChevronDown className="w-3 h-3" /> Down
                    </button>
                  </>
                )}
              </div>
              {onRemoveExternal && (
                <button
                  type="button"
                  onClick={onRemoveExternal}
                  className="px-1.5 py-0.5 rounded bg-bad-900/30 border border-bad-700/40 text-bad-300 text-[10px] inline-flex items-center gap-1 hover:bg-bad-900/50"
                >
                  <Trash2 className="w-3 h-3" /> Remove
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

AudioLaneCard.displayName = 'AudioLaneCard';

const SubtitleLaneCard = memo<{
  lane: ResolvedSubtitleLane;
  index: number;
  total: number;
  expanded: boolean;
  isDragOver: boolean;
  disabled: boolean;
  onToggleExpand: () => void;
  onToggleMute: () => void;
  onToggleDefault: () => void;
  onToggleForced: () => void;
  onToggleBurnIn: () => void;
  onPatchRule: (patch: Record<string, unknown>) => void;
  onMove: (delta: -1 | 1) => void;
  onRemoveExternal?: () => void;
  dragHandlers: {
    onDragStart: (e: DragEvent) => void;
    onDragOver: (e: DragEvent) => void;
    onDragLeave: () => void;
    onDrop: (e: DragEvent) => void;
    onDragEnd: () => void;
  };
}>(({
  lane,
  index,
  total,
  expanded,
  isDragOver,
  disabled,
  onToggleExpand,
  onToggleMute,
  onToggleDefault,
  onToggleForced,
  onToggleBurnIn,
  onPatchRule,
  onMove,
  onRemoveExternal,
  dragHandlers,
}) => {
  const isExternal = lane.origin === 'external';
  const badgeText = isExternal ? 'EXT' : `S${(lane.ordinal ?? 0) + 1}`;
  const specText = formatTrackSpecSummary(isExternal ? lane.external?.probed : lane.sourceTrack);
  const headline = formatTrackHeadline({
    type: 'subtitle',
    index,
    ordinal: lane.ordinal,
    origin: lane.origin,
    externalPath: lane.external?.path,
    language: lane.language,
    title: lane.title,
  });

  return (
    <div
      draggable={!disabled && total > 1}
      {...dragHandlers}
      className={`rounded border border-l-2 transition-colors ${
        isDragOver
          ? 'border-accent-500 border-l-chain-400 bg-ink-850'
          : lane.enabled
            ? 'border-ink-800 border-l-chain-400/75 bg-ink-900/75'
            : 'border-ink-800 border-l-ink-700 bg-ink-900/50 opacity-60'
      }`}
    >
      <div className="px-2 py-1.5 flex items-center gap-2 min-w-0">
        {total > 1 && (
          <span
            className="text-ink-600 hover:text-ink-400 cursor-grab active:cursor-grabbing flex-shrink-0 -mr-0.5"
            title="Drag to reorder output subtitle"
          >
            <GripVertical className="w-3.5 h-3.5" />
          </span>
        )}
        <span
          title={externalBadgeTitle(lane.external)}
          className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold flex-shrink-0 ${
            isExternal
              ? 'bg-accent-500/20 text-accent-300 border border-accent-500/30'
              : 'bg-ink-850 text-chain-300 border border-ink-750'
          }`}
        >
          {badgeText}
        </span>

        <button
          type="button"
          onClick={onToggleExpand}
          className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent-500 rounded px-0.5"
        >
          <div className="flex items-baseline gap-1.5 min-w-0">
            <span className="max-w-full flex-shrink-0 text-[11.5px] font-medium text-ink-100 truncate">{headline.primary}</span>
            {headline.secondary && (
              <span className="min-w-0 text-[10.5px] text-ink-400 truncate">· {headline.secondary}</span>
            )}
          </div>
          <div className="flex items-center gap-1.5 min-w-0 text-[10.5px] mt-0.5">
            {specText && <span className="text-ink-400 truncate">{specText}</span>}
            {!lane.enabled ? (
              <span className="flex-shrink-0 whitespace-nowrap text-bad-400 font-medium">{specText ? '→ Removed' : 'Removed'}</span>
            ) : (
              <>
                {lane.burnIn && (
                  <span className="flex-shrink-0 whitespace-nowrap px-1 rounded text-[9.5px] font-medium bg-warn-900/40 border border-warn-600/40 text-warn-300">
                    Burned in
                  </span>
                )}
                {lane.forced && (
                  <span className="flex-shrink-0 whitespace-nowrap px-1 rounded text-[9.5px] font-medium bg-chain-900/50 border border-chain-600/40 text-chain-300">
                    Forced
                  </span>
                )}
                {lane.delayMs !== 0 && (
                  <span className="flex-shrink-0 whitespace-nowrap text-ink-400 font-mono">
                    {lane.delayMs > 0 ? `+${lane.delayMs}` : lane.delayMs}ms
                  </span>
                )}
              </>
            )}
          </div>
        </button>

        <div className="flex items-center gap-1 flex-shrink-0">
          <button
            type="button"
            title={lane.enabled ? 'Remove subtitle from output' : 'Keep subtitle in output'}
            aria-label={`Remove ${badgeText}`}
            aria-pressed={!lane.enabled}
            onClick={onToggleMute}
            className={`w-6 h-5 rounded text-[10px] font-mono font-semibold border transition-colors ${
              !lane.enabled
                ? 'bg-bad-900/50 border-bad-600/60 text-bad-300'
                : 'bg-ink-850 border-ink-750 text-ink-400 hover:text-ink-200'
            }`}
          >
            M
          </button>
          <button
            type="button"
            title={lane.forced ? 'Forced subtitle flag on' : 'Mark as forced subtitle'}
            aria-label={`Forced ${badgeText}`}
            aria-pressed={lane.forced}
            onClick={onToggleForced}
            className={`w-6 h-5 rounded text-[10px] font-mono font-semibold border transition-colors ${
              lane.forced
                ? 'bg-chain-500/20 border-chain-500/50 text-chain-300'
                : 'bg-ink-850 border-ink-750 text-ink-500 hover:text-ink-200'
            }`}
          >
            F
          </button>
          <button
            type="button"
            title={lane.burnIn
              ? 'Burned into the picture. Click to keep it as a track instead'
              : 'Burn into the picture: drawn on the finished frame, and no longer a track viewers can turn off'}
            aria-label={`Burn in ${badgeText}`}
            aria-pressed={lane.burnIn}
            disabled={disabled}
            onClick={onToggleBurnIn}
            className={`w-6 h-5 rounded text-[10px] font-mono font-semibold border transition-colors ${
              lane.burnIn
                ? 'bg-warn-500/20 border-warn-500/50 text-warn-300'
                : 'bg-ink-850 border-ink-750 text-ink-500 hover:text-ink-200'
            }`}
          >
            B
          </button>
          <button
            type="button"
            title={lane.isDefault ? 'Default subtitle stream' : 'Mark as default subtitle stream'}
            aria-label={`Default ${badgeText}`}
            aria-pressed={lane.isDefault}
            onClick={onToggleDefault}
            className={`w-6 h-5 rounded inline-flex items-center justify-center border transition-colors ${
              lane.isDefault
                ? 'bg-accent-500/20 border-accent-500/50 text-accent-400'
                : 'bg-ink-850 border-ink-750 text-ink-500 hover:text-ink-200'
            }`}
          >
            <Star className="w-3 h-3" fill={lane.isDefault ? 'currentColor' : 'none'} />
          </button>
          <button
            type="button"
            title={expanded ? 'Collapse subtitle inspector' : 'Expand subtitle inspector'}
            aria-expanded={expanded}
            onClick={onToggleExpand}
            className="w-5 h-5 rounded inline-flex items-center justify-center text-ink-400 hover:text-ink-200"
          >
            {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="px-2.5 py-2 border-t border-ink-800 bg-ink-950/60 space-y-2 text-[11px]">
          <div className="grid grid-cols-3 gap-2">
            <label className="block min-w-0">
              <span className="text-[10px] text-ink-400 block mb-0.5">Language</span>
              <input
                type="text"
                maxLength={16}
                placeholder={lane.sourceTrack?.language ?? 'eng'}
                className={FIELD}
                value={lane.language ?? ''}
                onChange={e => onPatchRule({ language: e.target.value === '' ? undefined : sanitizeTrackLanguage(e.target.value) ?? lane.language })}
              />
            </label>
            <label className="block min-w-0">
              <span className="text-[10px] text-ink-400 block mb-0.5">Sync (ms)</span>
              <input
                type="number"
                min={-60000}
                max={60000}
                step={10}
                className={FIELD}
                value={lane.delayMs}
                onChange={e => {
                  const val = Number(e.target.value);
                  onPatchRule({ delayMs: Number.isFinite(val) ? Math.max(-60000, Math.min(60000, Math.round(val))) : 0 });
                }}
              />
            </label>
            <label className="block min-w-0">
              <span className="text-[10px] text-ink-400 block mb-0.5">Title</span>
              <input
                type="text"
                maxLength={120}
                placeholder={lane.sourceTrack?.title ?? 'Subtitle'}
                className={FIELD}
                value={lane.title ?? ''}
                onChange={e => onPatchRule({ title: e.target.value.replace(/[\r\n\0]/g, '').slice(0, 120) })}
                onBlur={e => onPatchRule({ title: sanitizeTrackTitle(e.target.value) })}
              />
            </label>
          </div>

          {(total > 1 || onRemoveExternal) && (
            <div className="flex items-center justify-between pt-1 border-t border-ink-900">
              <div className="flex items-center gap-1">
                {total > 1 && (
                  <>
                    <button
                      type="button"
                      disabled={disabled || index === 0}
                      onClick={() => onMove(-1)}
                      className="px-1.5 py-0.5 rounded bg-ink-850 border border-ink-750 text-[10px] text-ink-300 inline-flex items-center gap-0.5 disabled:opacity-40"
                    >
                      <ChevronUp className="w-3 h-3" /> Up
                    </button>
                    <button
                      type="button"
                      disabled={disabled || index === total - 1}
                      onClick={() => onMove(1)}
                      className="px-1.5 py-0.5 rounded bg-ink-850 border border-ink-750 text-[10px] text-ink-300 inline-flex items-center gap-0.5 disabled:opacity-40"
                    >
                      <ChevronDown className="w-3 h-3" /> Down
                    </button>
                  </>
                )}
              </div>
              {onRemoveExternal && (
                <button
                  type="button"
                  onClick={onRemoveExternal}
                  className="px-1.5 py-0.5 rounded bg-bad-900/30 border border-bad-700/40 text-bad-300 text-[10px] inline-flex items-center gap-1 hover:bg-bad-900/50"
                >
                  <Trash2 className="w-3 h-3" /> Remove
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

SubtitleLaneCard.displayName = 'SubtitleLaneCard';
