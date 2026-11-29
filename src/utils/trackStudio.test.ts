import { describe, expect, it } from 'vitest';
import type { ContainerTrack, EncodingSettings } from '../electron.d';
import { DEFAULT_ENCODING } from '../../electron/encodingSettings';
import {
  addExternalTrackToEncoding,
  formatCodecLabel,
  formatLanguageName,
  formatTrackHeadline,
  formatTrackSectionMeta,
  formatTrackSpecSummary,
  getTrackCompatibilityWarnings,
  moveTrackInOrder,
  patchAudioLane,
  removeExternalTrackFromEncoding,
  reorderTrackOrder,
  toggleAudioSolo,
  toggleExclusiveDefault,
} from './trackStudio';
import { resolveAudioTrackPlan, resolveSubtitleTrackPlan } from '../../electron/mediaTracks';

const sourceTracks: ContainerTrack[] = [
  { type: 'audio', index: 1, ordinal: 0, codec: 'ac3', language: 'eng', isDefault: true, forced: false, channels: 6, channelLayout: '5.1' },
  { type: 'audio', index: 2, ordinal: 1, codec: 'aac', language: 'jpn', isDefault: false, forced: false, channels: 2, channelLayout: 'stereo' },
  { type: 'subtitle', index: 3, ordinal: 0, codec: 'subrip', language: 'eng', isDefault: true, forced: false },
];

describe('trackStudio helpers', () => {
  it('solos and un-solos audio lanes cleanly while syncing legacy audioTracks', () => {
    let enc: EncodingSettings = DEFAULT_ENCODING;
    enc = toggleAudioSolo(enc, 'src:1', sourceTracks);
    expect(enc.audioTracks).toEqual([1]);
    expect(enc.audioTrackRules).toMatchObject([
      { ordinal: 0, enabled: false },
      { ordinal: 1, enabled: true },
    ]);

    // Clicking Solo again restores all lanes
    enc = toggleAudioSolo(enc, 'src:1', sourceTracks);
    expect(enc.audioTracks).toBeUndefined();
    expect(enc.audioTrackRules).toMatchObject([
      { ordinal: 0, enabled: true },
      { ordinal: 1, enabled: true },
    ]);
  });

  it('toggles exclusive default across source + external lanes', () => {
    let enc = patchAudioLane(DEFAULT_ENCODING, 'src:0', sourceTracks, { enabled: true });
    enc = toggleExclusiveDefault(enc, 'audio', 'src:1', sourceTracks);
    expect(enc.audioTrackRules).toMatchObject([
      { ordinal: 0, isDefault: false },
      { ordinal: 1, isDefault: true },
    ]);

    // Clicking active Star clears default cleanly
    enc = toggleExclusiveDefault(enc, 'audio', 'src:1', sourceTracks);
    expect(enc.audioTrackRules).toMatchObject([
      { ordinal: 0, isDefault: false },
      { ordinal: 1, isDefault: false },
    ]);
  });

  it('adds, reorders and removes external tracks', () => {
    let enc = addExternalTrackToEncoding(
      DEFAULT_ENCODING,
      { path: 'C:/audio/commentary.mka', type: 'audio', probed: { codec: 'opus', channels: 2 } },
      ['src:0', 'src:1'],
    );
    const extId = enc.externalTracks![0].id;
    expect(enc.audioTrackOrder).toEqual(['src:0', 'src:1', `ext:${extId}`]);

    const reordered = reorderTrackOrder(enc.audioTrackOrder!, `ext:${extId}`, 'src:0');
    expect(reordered).toEqual([`ext:${extId}`, 'src:0', 'src:1']);
    expect(moveTrackInOrder(reordered!, 'src:0', 1)).toEqual([`ext:${extId}`, 'src:1', 'src:0']);

    enc = removeExternalTrackFromEncoding(enc, 'audio', extId);
    expect(enc.externalTracks).toBeUndefined();
    expect(enc.audioTrackOrder).toEqual(['src:0', 'src:1']);
  });

  it('reports container compatibility and batch external warnings', () => {
    const enc: EncodingSettings = {
      ...DEFAULT_ENCODING,
      audioTrackRules: [{ ordinal: 0, enabled: true, action: 'encode', codec: 'flac' }],
      externalTracks: [{ id: 'e1', type: 'audio', path: 'C:/a.flac', enabled: true }],
    };
    const audioLanes = resolveAudioTrackPlan({
      sourceTracks,
      audioTrackRules: enc.audioTrackRules,
      externalTracks: enc.externalTracks,
      defaults: { mode: 'simple', audioCodec: 'copy' },
    });
    const subtitleLanes = resolveSubtitleTrackPlan({ sourceTracks });

    const warnings = getTrackCompatibilityWarnings({
      outputFormat: 'mp4',
      audioLanes,
      subtitleLanes,
      isBatch: true,
      hasExternalTracks: true,
    });
    expect(warnings.some(w => w.includes('subtitle'))).toBe(true);
    expect(warnings.some(w => w.includes('FLAC/PCM'))).toBe(true);
    expect(warnings.some(w => w.includes('Batch mode'))).toBe(true);
  });

  it('formats readable headlines, codecs, specs and avoids duplicate language/layout labels', () => {
    expect(formatLanguageName('eng')).toBe('English');
    expect(formatLanguageName('jpn')).toBe('Japanese');
    expect(formatLanguageName('xyz')).toBe('XYZ');

    expect(formatCodecLabel('ac3')).toBe('AC-3');
    expect(formatCodecLabel('subrip')).toBe('SRT');

    expect(formatTrackHeadline({
      type: 'audio', index: 0, ordinal: 0, origin: 'source', language: 'eng', title: 'Stereo',
    })).toEqual({ primary: 'English' });

    expect(formatTrackHeadline({
      type: 'audio', index: 0, ordinal: 0, origin: 'source', language: 'eng', title: 'Director Commentary',
    })).toEqual({ primary: 'English', secondary: 'Director Commentary' });

    expect(formatTrackHeadline({
      type: 'subtitle', index: 0, ordinal: 0, origin: 'source', language: 'eng',
    })).toEqual({ primary: 'English' });

    expect(formatTrackSpecSummary({
      codec: 'ac3', channels: 2, channelLayout: 'stereo', sampleRate: 48000, bitrateKbps: 192,
    })).toBe('AC-3 · Stereo · 48 kHz · 192 kbps');

    expect(formatTrackSectionMeta(1, 1, 1, 1)).toBe('1 audio · 1 sub');
    expect(formatTrackSectionMeta(1, 2, 0, 1)).toBe('1/2 audio · 0/1 sub');
  });
});
