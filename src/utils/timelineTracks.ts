// src/utils/timelineTracks.ts — the video's audio and subtitle tracks as the
// timeline's rows: the same order, names and on/off as the Audio & Subtitles
// panel resolves them, so the two never disagree about what is in the output.

import type { EncodingSettings, VideoInfo } from '../electron.d';
import { externalStreamIndex, resolveAudioTrackPlan, resolveSubtitleTrackPlan } from '../../electron/mediaTracks';
import { buildEncodingDefaults, formatTrackHeadline } from './trackStudio';
import type { TrackRow } from '../components/TimelinePanel';

export function timelineTrackRows(
  video: VideoInfo | null,
  encoding: EncodingSettings,
): { audio: TrackRow[]; subtitles: TrackRow[] } {
  if (!video) return { audio: [], subtitles: [] };
  const sourceTracks = video.tracks;
  const audio = resolveAudioTrackPlan({
    sourceTracks,
    audioTracks: encoding.audioTracks,
    audioTrackRules: encoding.audioTrackRules,
    externalTracks: encoding.externalTracks,
    audioTrackOrder: encoding.audioTrackOrder,
    defaults: buildEncodingDefaults(encoding),
  });
  const subtitles = resolveSubtitleTrackPlan({
    sourceTracks,
    subtitleTracks: encoding.subtitleTracks,
    subtitleTrackRules: encoding.subtitleTrackRules,
    externalTracks: encoding.externalTracks,
    subtitleTrackOrder: encoding.subtitleTrackOrder,
  });
  // "English · Commentary": the language first, then a title that adds to it.
  const name = (type: 'audio' | 'subtitle', index: number, lane: typeof audio[number] | typeof subtitles[number]) => {
    const headline = formatTrackHeadline({
      type,
      index,
      ordinal: lane.ordinal,
      origin: lane.origin,
      externalPath: lane.external?.path,
      language: lane.language,
      title: lane.title,
    });
    return headline.secondary ? `${headline.primary} · ${headline.secondary}` : headline.primary;
  };
  return {
    audio: audio.map((lane, index) => ({
      name: name('audio', index, lane),
      enabled: lane.enabled,
      isDefault: lane.isDefault,
      sourceOrdinal: lane.origin === 'source' ? lane.ordinal : undefined,
      externalPath: lane.origin === 'external' ? lane.external?.path : undefined,
      externalStream: lane.origin === 'external' && lane.external ? externalStreamIndex(lane.external) : undefined,
    })),
    subtitles: subtitles.map((lane, index) => ({ name: name('subtitle', index, lane), enabled: lane.enabled, isDefault: lane.isDefault })),
  };
}
