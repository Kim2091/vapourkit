// src/components/TrackPopover.tsx — one audio or subtitle track's settings,
// opened from its name in the track editor.
//
// The same settings as the Audio & Subtitles panel, through the same helpers,
// so the two never disagree; this shows the ones changed most (on, copy or
// re-encode, the codec, default) beside the timeline that the track follows,
// and leaves the rest to the panel.

import { memo, useEffect, useRef } from 'react';
import type { EncodingSettings, TrackAudioCodec, VideoInfo } from '../electron.d';
import { LOSSY_TRACK_AUDIO_CODECS, TRACK_AUDIO_CODECS, resolveAudioTrackPlan, resolveSubtitleTrackPlan } from '../../electron/mediaTracks';
import { buildEncodingDefaults, codecLabel, cutAudioNote, formatAudioOutputBadge, formatCodecLabel, patchAudioLane, patchSubtitleLane, setBurnInTrack, toggleExclusiveDefault, type CutAudio } from '../utils/trackStudio';

export interface TrackPopoverTarget {
  kind: 'audio' | 'subtitle';
  index: number;
  name: string;
  /** Where the track's name is on screen, to sit beside it. */
  anchor: { left: number; top: number; bottom: number };
}

interface TrackPopoverProps {
  target: TrackPopoverTarget;
  video: VideoInfo;
  encoding: EncodingSettings;
  disabled: boolean;
  onChange: (encoding: EncodingSettings) => void;
  onClose: () => void;
  /** Open the Audio & Subtitles panel for everything else. */
  onMore: () => void;
  /** Set when the timeline cuts the video: what a Copy track is encoded as. */
  cut?: CutAudio | null;
}

const BITRATES = [96, 128, 160, 192, 256, 320];
/** Subtitles stored as text, which libass draws; anything else is pictures. */
const isTextCodec = (codec: string | undefined) =>
  ['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text'].includes((codec ?? '').toLowerCase());

const SEGMENT = 'flex-1 h-7 text-[11.5px] font-medium transition-colors disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-500';
const FIELD = 'h-7 w-full rounded border border-ink-750 bg-ink-900 px-1.5 text-[11.5px] text-ink-200 focus:outline-none focus:border-accent-500 disabled:opacity-50';

export const TrackPopover = memo<TrackPopoverProps>(({ target, video, encoding, disabled, onChange, onClose, onMore, cut }) => {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onDown);
    };
  }, [onClose]);

  const tracks = video.tracks;
  const lane = target.kind === 'audio'
    ? resolveAudioTrackPlan({
        sourceTracks: tracks,
        audioTracks: encoding.audioTracks,
        audioTrackRules: encoding.audioTrackRules,
        externalTracks: encoding.externalTracks,
        audioTrackOrder: encoding.audioTrackOrder,
        defaults: buildEncodingDefaults(encoding),
      })[target.index]
    : resolveSubtitleTrackPlan({
        sourceTracks: tracks,
        subtitleTracks: encoding.subtitleTracks,
        subtitleTrackRules: encoding.subtitleTrackRules,
        externalTracks: encoding.externalTracks,
        subtitleTrackOrder: encoding.subtitleTrackOrder,
      })[target.index];
  if (!lane) return null;

  const audio = target.kind === 'audio' ? lane as ReturnType<typeof resolveAudioTrackPlan>[number] : null;
  const subtitle = audio ? null : lane as ReturnType<typeof resolveSubtitleTrackPlan>[number];
  const mode = !lane.enabled ? 'off' : audio ? audio.effectiveAction : subtitle?.burnIn ? 'burn' : 'copy';
  const patch = (changes: Record<string, unknown>) => onChange(audio
    ? patchAudioLane(encoding, lane.token, tracks, changes)
    : patchSubtitleLane(encoding, lane.token, tracks, changes));
  const codec: TrackAudioCodec = audio?.codec ?? 'aac';
  // A track from an added file has the codec its file was probed for.
  const sourceCodec = lane.sourceTrack?.codec ?? lane.external?.probed?.codec;

  // Above the name when there is room, below otherwise.
  const above = target.anchor.top > 260;
  const style = {
    left: Math.max(8, target.anchor.left),
    ...(above ? { bottom: window.innerHeight - target.anchor.top + 6 } : { top: target.anchor.bottom + 6 }),
    // Kept inside the window; what does not fit scrolls.
    maxHeight: Math.max(120, above ? target.anchor.top - 14 : window.innerHeight - target.anchor.bottom - 14),
  };

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={`${target.name} settings`}
      className="fixed z-50 w-[300px] overflow-y-auto rounded-lg border border-ink-700 bg-ink-850 shadow-xl shadow-black/50 p-3 flex flex-col gap-2.5"
      style={style}
    >
      <div className="flex items-center gap-2 min-w-0">
        <span className="font-display text-[10px] font-semibold uppercase tracking-[0.12em] text-ink-500 flex-shrink-0">
          {target.kind === 'audio' ? 'A' : 'S'}{target.index + 1}
        </span>
        <span className="text-[12.5px] font-medium text-ink-100 truncate">{target.name}</span>
        {sourceCodec && <span className="text-[10.5px] px-1.5 rounded bg-ink-800 text-ink-400 flex-shrink-0">{formatCodecLabel(sourceCodec)}</span>}
        <button
          type="button"
          disabled={disabled}
          aria-pressed={lane.isDefault}
          onClick={() => onChange(toggleExclusiveDefault(encoding, target.kind, lane.token, tracks))}
          className={`ml-auto flex-shrink-0 h-6 px-2 rounded text-[10.5px] border transition-colors ${
            lane.isDefault ? 'border-accent-500/50 bg-accent-500/15 text-accent-300' : 'border-ink-750 text-ink-400 hover:text-ink-200'
          }`}
          title="The track players pick first"
        >
          Default
        </button>
      </div>

      <div className="flex rounded-md border border-ink-750 overflow-hidden bg-ink-950" role="radiogroup" aria-label="What happens to this track">
        {(audio ? ['off', 'copy', 'encode'] as const : ['off', 'copy', 'burn'] as const).map(option => (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={mode === option}
            disabled={disabled}
            onClick={() => {
              if (option === 'burn') onChange(setBurnInTrack(encoding, lane.token, tracks));
              else if (option === 'off') patch(audio ? { enabled: false } : { enabled: false, burnIn: false });
              else if (audio) patch({ enabled: true, action: option });
              else patch({ enabled: true, burnIn: false });
            }}
            title={option === 'burn' ? 'Draw these subtitles into the picture, on the finished frame. They can no longer be turned off.' : undefined}
            className={`${SEGMENT} ${mode === option ? 'bg-accent-500/20 text-accent-200' : 'text-ink-400 hover:text-ink-200'}`}
          >
            {option === 'off' ? 'Off' : option === 'copy' ? (audio ? 'Copy' : 'Keep') : option === 'burn' ? 'Burn in' : 'Re-encode'}
          </button>
        ))}
      </div>

      {audio && mode === 'encode' && (
        <div className="grid grid-cols-3 gap-1.5">
          <select
            aria-label="Codec"
            value={codec}
            disabled={disabled}
            onChange={event => patch({ codec: event.target.value as TrackAudioCodec })}
            className={FIELD}
          >
            {TRACK_AUDIO_CODECS.map(c => <option key={c} value={c}>{codecLabel(c)}</option>)}
          </select>
          <select
            aria-label="Bitrate"
            value={audio.bitrateKbps ?? 192}
            disabled={disabled || !LOSSY_TRACK_AUDIO_CODECS.has(codec)}
            onChange={event => patch({ bitrateKbps: Number(event.target.value) })}
            className={FIELD}
          >
            {BITRATES.map(b => <option key={b} value={b}>{b} kbps</option>)}
          </select>
          <select
            aria-label="Channels"
            value={audio.channels ?? 0}
            disabled={disabled}
            onChange={event => patch({ channels: Number(event.target.value) || undefined })}
            className={FIELD}
          >
            <option value={0}>As source</option>
            <option value={1}>Mono</option>
            <option value={2}>Stereo</option>
            <option value={6}>5.1</option>
          </select>
        </div>
      )}

      {subtitle && mode === 'burn' && (
        <p className="text-[10.5px] text-warn-300 leading-snug">
          {sourceCodec && !isTextCodec(sourceCodec)
            ? 'Picture subtitles are scaled to the output and laid over it. On an edited timeline they are left out.'
            : 'Drawn onto the finished picture, after every step, at the output’s size.'}
        </p>
      )}

      {subtitle && mode === 'copy' && sourceCodec && !isTextCodec(sourceCodec) && (
        <p className="text-[10.5px] text-ink-400 leading-snug">
          Picture subtitles can't be cut, so an edited timeline leaves them out. An unedited video keeps them.
        </p>
      )}

      {subtitle && mode !== 'burn' && (
        <label className="flex items-center gap-2 text-[11.5px] text-ink-300 select-none">
          <input
            type="checkbox"
            className="accent-accent-500"
            checked={subtitle.forced}
            disabled={disabled}
            onChange={event => patch({ forced: event.target.checked })}
          />
          Forced: shown even with subtitles off
        </label>
      )}

      {audio && cut && cutAudioNote(audio, cut) && (
        <p className="text-[10.5px] text-warn-300 leading-snug">
          Written as {formatAudioOutputBadge(audio, cut).replace(/ \(cut\)$/, '')}: cut sound is new sound, so it can't be copied. Set it in Output (audio) or Re-encode here.
        </p>
      )}

      <p className="text-[10.5px] text-ink-500 leading-snug">
        {target.kind === 'audio'
          ? 'Follows the video’s cuts. Cut sound is always new sound, so Copy is encoded when the video is cut.'
          : 'Follows the video’s cuts: lines in removed parts are dropped and the rest retimed.'}
      </p>

      <button type="button" onClick={onMore} className="self-start text-[11px] text-accent-400 hover:text-accent-300">
        {target.kind === 'audio' ? 'Gain, delay, loudness, language, title…' : 'Delay, language, title…'}
      </button>
    </div>
  );
});

TrackPopover.displayName = 'TrackPopover';
