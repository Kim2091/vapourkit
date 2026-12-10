import { describe, expect, it } from 'vitest';
import type { ContainerTrack, EncodingSettings } from '../electron.d';
import { DEFAULT_ENCODING } from '../../electron/encodingSettings';
import {
  addExternalFileToEncoding,
  cutAudioFor,
  cutAudioNote,
  formatAudioOutputBadge,
  outputProblemsFor,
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
    let enc = addExternalFileToEncoding(
      DEFAULT_ENCODING,
      { path: 'C:/audio/commentary.mka', streams: [{ type: 'audio', streamIndex: 0, probed: { codec: 'opus', channels: 2 }, isDefault: false, forced: false }] },
      { audio: ['src:0', 'src:1'], subtitle: ['src:0'] },
    ).encoding;
    const extId = enc.externalTracks![0].id;
    expect(enc.audioTrackOrder).toEqual(['src:0', 'src:1', `ext:${extId}`]);

    const reordered = reorderTrackOrder(enc.audioTrackOrder!, `ext:${extId}`, 'src:0');
    expect(reordered).toEqual([`ext:${extId}`, 'src:0', 'src:1']);
    expect(moveTrackInOrder(reordered!, 'src:0', 1)).toEqual([`ext:${extId}`, 'src:1', 'src:0']);

    enc = removeExternalTrackFromEncoding(enc, 'audio', extId);
    expect(enc.externalTracks).toBeUndefined();
    expect(enc.audioTrackOrder).toEqual(['src:0', 'src:1']);
  });

  it('adds every audio and subtitle stream of a picked file as its own track', () => {
    const picked = {
      path: '/media/show.mka',
      streams: [
        { type: 'audio' as const, streamIndex: 0, probed: { codec: 'flac', language: 'eng', title: 'English Enhanced' }, isDefault: true, forced: false },
        { type: 'audio' as const, streamIndex: 1, probed: { codec: 'flac', language: 'hin', title: 'Hindi Enhanced' }, isDefault: false, forced: false },
        { type: 'audio' as const, streamIndex: 2, probed: { codec: 'ac3', language: 'eng', title: 'English' }, isDefault: false, forced: false },
        { type: 'subtitle' as const, streamIndex: 0, probed: { codec: 'ass', language: 'eng' }, isDefault: true, forced: false },
        { type: 'subtitle' as const, streamIndex: 1, probed: { codec: 'dvd_subtitle', language: 'eng' }, isDefault: false, forced: true },
      ],
    };
    const { encoding: enc, added } = addExternalFileToEncoding(DEFAULT_ENCODING, picked, { audio: [], subtitle: [] });
    expect(enc.externalTracks).toHaveLength(5);
    expect(enc.externalTracks!.map(t => [t.type, t.streamIndex, t.path])).toEqual([
      ['audio', 0, '/media/show.mka'],
      ['audio', 1, '/media/show.mka'],
      ['audio', 2, '/media/show.mka'],
      ['subtitle', 0, '/media/show.mka'],
      ['subtitle', 1, '/media/show.mka'],
    ]);
    expect(new Set(enc.externalTracks!.map(t => t.id)).size).toBe(5);
    expect(enc.externalTracks!.every(t => t.enabled)).toBe(true);
    expect(enc.audioTrackOrder).toEqual(added.audio);
    expect(enc.subtitleTrackOrder).toEqual(added.subtitle);
    expect(added.audio).toHaveLength(3);
    expect(added.subtitle).toHaveLength(2);

    const audio = resolveAudioTrackPlan({ externalTracks: enc.externalTracks, audioTrackOrder: enc.audioTrackOrder, defaults: { mode: 'simple', audioCodec: 'copy' } });
    expect(audio.map(l => [l.language, l.title, l.isDefault])).toEqual([
      ['eng', 'English Enhanced', true],
      ['hin', 'Hindi Enhanced', false],
      ['eng', 'English', false],
    ]);
    const subs = resolveSubtitleTrackPlan({ externalTracks: enc.externalTracks, subtitleTrackOrder: enc.subtitleTrackOrder });
    expect(subs.map(l => [l.isDefault, l.forced])).toEqual([[true, false], [false, true]]);
  });

  it('leaves the default with the video when it already has one', () => {
    const picked = {
      path: '/media/show.mka',
      streams: [
        { type: 'audio' as const, streamIndex: 0, probed: { codec: 'flac' }, isDefault: true, forced: false },
        { type: 'subtitle' as const, streamIndex: 0, probed: { codec: 'ass' }, isDefault: true, forced: false },
      ],
    };
    const { encoding: enc } = addExternalFileToEncoding(
      DEFAULT_ENCODING, picked, { audio: ['src:0'], subtitle: [] }, { audio: true, subtitle: false },
    );
    expect(enc.externalTracks!.map(t => t.isDefault ?? false)).toEqual([false, true]);
    expect(enc.audioTrackOrder).toEqual(['src:0', `ext:${enc.externalTracks![0].id}`]);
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
      outputFormat: 'mov',
      audioLanes,
      subtitleLanes,
      isBatch: true,
      hasExternalTracks: true,
    });
    // SRT becomes mov_text without a word; FLAC cannot go into MOV.
    expect(warnings.some(w => w.includes('subtitle'))).toBe(false);
    expect(warnings).toContain('MOV can\'t hold FLAC audio. Choose MP4 or MKV as the format, or set those audio tracks to AAC in Audio & Subtitles.');
    expect(warnings.some(w => w.includes('Batch mode'))).toBe(true);
    // MP4 holds FLAC.
    expect(getTrackCompatibilityWarnings({ outputFormat: 'mp4', audioLanes, subtitleLanes }).some(w => w.includes('FLAC'))).toBe(false);
  });

  it('says which subtitles a container leaves out or flattens', () => {
    const withPictures: ContainerTrack[] = [
      ...sourceTracks,
      { type: 'subtitle', index: 4, ordinal: 1, codec: 'hdmv_pgs_subtitle', language: 'jpn', isDefault: false, forced: false },
      { type: 'subtitle', index: 5, ordinal: 2, codec: 'ass', language: 'fre', isDefault: false, forced: false },
    ];
    const subtitleLanes = resolveSubtitleTrackPlan({ sourceTracks: withPictures });
    const mp4 = getTrackCompatibilityWarnings({ outputFormat: 'mp4', audioLanes: [], subtitleLanes });
    expect(mp4).toContain('Picture subtitles (PGS, VobSub) can\'t go into .mp4, so that track is left out. Choose MKV to keep them, or burn one in.');
    expect(mp4.some(w => w.startsWith('ASS subtitles are written to .mp4 as plain text'))).toBe(true);
    expect(getTrackCompatibilityWarnings({ outputFormat: 'mkv', audioLanes: [], subtitleLanes })).toEqual([]);
  });

  it('labels a Copy track on an edited timeline with what it is encoded as', () => {
    const lanes = resolveAudioTrackPlan({ sourceTracks, defaults: { mode: 'simple', audioCodec: 'copy' } });
    expect(formatAudioOutputBadge(lanes[0])).toBe('Copy');
    const cut = cutAudioFor(DEFAULT_ENCODING, 'mkv');
    expect(formatAudioOutputBadge(lanes[0], cut)).toBe('AAC 192k (cut)');
    expect(cutAudioNote(lanes[0], cut)).toContain('encoded as AAC 192k');
    // The audio setting in Output decides it; WebM is always Opus.
    const flac = { ...DEFAULT_ENCODING, simple: { ...DEFAULT_ENCODING.simple, audioCodec: 'flac' as const } };
    const flacLanes = resolveAudioTrackPlan({ sourceTracks, defaults: { mode: 'simple', audioCodec: 'flac' } });
    expect(formatAudioOutputBadge(flacLanes[0], cutAudioFor(flac, 'mkv'))).toBe('FLAC');
    expect(formatAudioOutputBadge(lanes[0], cutAudioFor(DEFAULT_ENCODING, 'webm'))).toBe('Opus 160k (cut)');
    // An encoded track says what it already said; no note.
    const encoded = resolveAudioTrackPlan({ sourceTracks, audioTrackRules: [{ ordinal: 0, enabled: true, action: 'encode', codec: 'opus', bitrateKbps: 96 }], defaults: { mode: 'simple' } });
    expect(cutAudioNote(encoded[0], cut)).toBeNull();
  });

  it('blocks outputs FFmpeg always refuses', () => {
    const av1 = { ...DEFAULT_ENCODING, simple: { ...DEFAULT_ENCODING.simple, codec: 'av1' as const, encoder: 'software' as const, preset: 'medium' as const, quality: 30 } };
    expect(outputProblemsFor({ encoding: av1, outputFormat: 'mov', sourceTracks, timeline: false })[0]).toMatch(/^MOV can't hold AV1 video/);
    expect(outputProblemsFor({ encoding: av1, outputFormat: 'mp4', sourceTracks, timeline: false })).toEqual([]);
    const flacSource: ContainerTrack[] = [{ type: 'audio', index: 1, ordinal: 0, codec: 'flac', isDefault: true, forced: false }];
    expect(outputProblemsFor({ encoding: DEFAULT_ENCODING, outputFormat: 'mov', sourceTracks: flacSource, timeline: false })[0]).toMatch(/^MOV can't hold FLAC audio/);
    // Cut, it is encoded as AAC, which MOV holds.
    expect(outputProblemsFor({ encoding: DEFAULT_ENCODING, outputFormat: 'mov', sourceTracks: flacSource, timeline: true })).toEqual([]);
    const advanced = { ...DEFAULT_ENCODING, mode: 'advanced' as const, customArgs: '-c:v libsvtav1 -crf 30 -an' };
    expect(outputProblemsFor({ encoding: advanced, outputFormat: 'mov', sourceTracks: flacSource, timeline: false })).toHaveLength(1);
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
