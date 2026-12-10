import { describe, it, expect } from 'vitest';
import {
  parseContainerTracks,
  parseFfprobeTracks,
  tryParseFfprobeTracks,
  normalizeTrackSelection,
  normalizeAudioTrackRules,
  normalizeSubtitleTrackRules,
  normalizeExternalTracks,
  normalizeTrackOrder,
  resolveAudioTrackPlan,
  resolveSubtitleTrackPlan,
  missingExternalTrackMessage,
  missingExternalTracks,
  isLocalTrackPath,
  unusableExternalTrackMessage,
  unusableExternalTracks,
  externalFilePick,
  externalStreamIndex,
  type ContainerTrack,
  type ExternalTrack,
} from './mediaTracks';

describe('container tracks', () => {
  it('reads per-type ordinals, language, titles, defaults and forced subtitles', () => {
    const tracks = parseContainerTracks(`Input #0, matroska, from 'film.mkv':
  Stream #0:0: Video: h264, yuv420p, 128x96
  Stream #0:1[0x101](eng): Audio: aac (LC), 48000 Hz, stereo (default)
    Metadata:
      title           : English stereo
  Stream #0:2(fra): Audio: ac3, 48000 Hz, 5.1
  Stream #0:3(eng): Subtitle: subrip (forced)
    Metadata:
      title           : Forced English
`);
    expect(tracks).toEqual([
      { type: 'audio', index: 1, ordinal: 0, codec: 'aac', language: 'eng', title: 'English stereo', isDefault: true, forced: false },
      { type: 'audio', index: 2, ordinal: 1, codec: 'ac3', language: 'fra', isDefault: false, forced: false },
      { type: 'subtitle', index: 3, ordinal: 0, codec: 'subrip', language: 'eng', title: 'Forced English', isDefault: false, forced: true },
    ]);
  });
  it('distinguishes keep-all from remove-all and rejects invalid selectors', () => {
    expect(normalizeTrackSelection(undefined)).toBeUndefined();
    expect(normalizeTrackSelection([])).toEqual([]);
    expect(normalizeTrackSelection([2, 0, 2])).toEqual([0, 2]);
    for (const bad of [[-1], [0.5], ['0'], null, [Infinity], Array(65).fill(0)]) expect(normalizeTrackSelection(bad)).toBeNull();
  });

  it('parses rich audio/subtitle metadata from ffprobe JSON and handles invalid JSON', () => {
    expect(tryParseFfprobeTracks('not json')).toBeNull();
    expect(parseFfprobeTracks('{}')).toEqual([]);

    const tracks = parseFfprobeTracks(JSON.stringify({
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'hevc' },
        {
          index: 1,
          codec_type: 'audio',
          codec_name: 'eac3',
          channels: 6,
          channel_layout: '5.1(side)',
          sample_rate: '48000',
          bit_rate: '640000',
          disposition: { default: 1, forced: 0 },
          tags: { language: 'jpn', title: 'Japanese 5.1' },
        },
        {
          index: 2,
          codec_type: 'audio',
          codec_name: 'flac',
          channels: 2,
          channel_layout: 'stereo',
          sample_rate: 96000,
          disposition: { default: 0 },
          tags: { LANGUAGE: 'eng', 'BPS-eng': '1536000' },
        },
        {
          index: 3,
          codec_type: 'subtitle',
          codec_name: 'ass',
          disposition: { default: 0, forced: 1 },
          tags: { language: 'eng', title: 'Signs & Songs' },
        },
      ],
    }));

    expect(tracks).toEqual([
      {
        type: 'audio',
        index: 1,
        ordinal: 0,
        codec: 'eac3',
        language: 'jpn',
        title: 'Japanese 5.1',
        isDefault: true,
        forced: false,
        channels: 6,
        channelLayout: '5.1(side)',
        sampleRate: 48000,
        bitrateKbps: 640,
      },
      {
        type: 'audio',
        index: 2,
        ordinal: 1,
        codec: 'flac',
        language: 'eng',
        isDefault: false,
        forced: false,
        channels: 2,
        channelLayout: 'stereo',
        sampleRate: 96000,
        bitrateKbps: 1536,
      },
      {
        type: 'subtitle',
        index: 3,
        ordinal: 0,
        codec: 'ass',
        language: 'eng',
        title: 'Signs & Songs',
        isDefault: false,
        forced: true,
      },
    ]);
  });

  it('clamps/validates track rules, external tracks and ordering', () => {
    const audioRules = normalizeAudioTrackRules([
      { ordinal: 1, enabled: true, action: 'encode', codec: 'opus', bitrateKbps: 9999, channels: 2, gainDb: 33.44, loudnessNorm: true, delayMs: -99999, language: 'en', title: ' Commentary\r\n ' },
      { ordinal: 0, enabled: false, action: 'copy' },
    ]);
    expect(audioRules).toEqual([
      { ordinal: 0, enabled: false, action: 'copy' },
      { ordinal: 1, enabled: true, action: 'encode', codec: 'opus', bitrateKbps: 1536, channels: 2, gainDb: 24, loudnessNorm: true, delayMs: -60000, language: 'en', title: 'Commentary' },
    ]);
    expect(normalizeSubtitleTrackRules([{ ordinal: -1, enabled: true }])).toBeNull();
    expect(normalizeExternalTracks([{ id: 'e1', type: 'subtitle', path: '/media/subs.srt', enabled: true, forced: true }])).toHaveLength(1);
    expect(normalizeTrackOrder(['ext:e1', 'src:0', 'ext:e1'])).toEqual(['ext:e1', 'src:0']);
    expect(normalizeTrackOrder(['bad-token'])).toBeNull();
  });

  it('resolves ordered track plans with DSP auto-encode, global mute override and external tracks', () => {
    const sourceTracks: ContainerTrack[] = [
      { type: 'audio', index: 1, ordinal: 0, codec: 'ac3', language: 'eng', isDefault: true, forced: false },
      { type: 'audio', index: 2, ordinal: 1, codec: 'ac3', language: 'jpn', isDefault: false, forced: false },
      { type: 'subtitle', index: 3, ordinal: 0, codec: 'subrip', language: 'eng', isDefault: true, forced: false },
    ];

    const plan = resolveAudioTrackPlan({
      sourceTracks,
      audioTrackRules: [
        { ordinal: 0, enabled: true, action: 'inherit', gainDb: 3.5 },
        { ordinal: 1, enabled: true, action: 'copy' },
      ],
      externalTracks: [
        { id: 'ext1', type: 'audio', path: '/tmp/comm.mka', enabled: true, action: 'encode', codec: 'opus', bitrateKbps: 128, language: 'eng', title: 'Director' },
      ],
      audioTrackOrder: ['src:1', 'ext:ext1', 'src:0'],
      defaults: { mode: 'simple', audioCodec: 'copy' },
    });

    expect(plan.map(l => l.token)).toEqual(['src:1', 'ext:ext1', 'src:0']);
    expect(plan[0]).toMatchObject({ effectiveAction: 'copy', autoEncodedForDsp: false, language: 'jpn' });
    expect(plan[1]).toMatchObject({ origin: 'external', effectiveAction: 'encode', codec: 'opus', bitrateKbps: 128, title: 'Director' });
    expect(plan[2]).toMatchObject({ effectiveAction: 'encode', autoEncodedForDsp: true, codec: 'aac', gainDb: 3.5, isDefault: true });

    const mutedByGlobal = resolveAudioTrackPlan({
      sourceTracks,
      audioTrackRules: [{ ordinal: 1, enabled: true, action: 'copy' }],
      defaults: { mode: 'simple', audioCodec: 'none' },
    });
    expect(mutedByGlobal.map(l => [l.token, l.enabled, l.inheritMutedByGlobal])).toEqual([
      ['src:0', false, true],
      ['src:1', true, false],
    ]);

    const subPlan = resolveSubtitleTrackPlan({
      sourceTracks,
      subtitleTrackRules: [{ ordinal: 0, enabled: true, forced: true, isDefault: false }],
      externalTracks: [{ id: 's1', type: 'subtitle', path: '/tmp/signs.ass', enabled: true, language: 'eng', isDefault: true }],
      subtitleTrackOrder: ['ext:s1', 'src:0'],
    });
    expect(subPlan.map(s => [s.token, s.isDefault, s.forced])).toEqual([
      ['ext:s1', true, false],
      ['src:0', false, true],
    ]);
  });
});

describe('burning in subtitles', () => {
  const sourceTracks = [0, 1, 2].map(ordinal => ({
    type: 'subtitle' as const, index: ordinal + 1, ordinal, codec: 'subrip', isDefault: false, forced: false,
  }));

  it('draws the first enabled track that asks, and keeps the others as tracks', () => {
    const lanes = resolveSubtitleTrackPlan({
      sourceTracks,
      subtitleTrackRules: [
        { ordinal: 0, enabled: false, burnIn: true },
        { ordinal: 1, enabled: true, burnIn: true },
        { ordinal: 2, enabled: true, burnIn: true },
      ],
    });
    expect(lanes.map(lane => lane.burnIn)).toEqual([false, true, false]);
  });

  it('keeps the setting through normalising, and only when it is on', () => {
    expect(normalizeSubtitleTrackRules([{ ordinal: 0, burnIn: true }, { ordinal: 1, burnIn: 'yes' }]))
      .toEqual([{ ordinal: 0, enabled: true, burnIn: true }, { ordinal: 1, enabled: true }]);
  });
});

describe('added track files that are gone', () => {
  const tracks: ExternalTrack[] = [
    { id: 'a', type: 'audio', path: '/gone/dub.flac', enabled: true },
    { id: 's', type: 'subtitle', path: '/gone/en.srt', enabled: true },
    { id: 'off', type: 'subtitle', path: '/gone/off.srt', enabled: false },
    { id: 'here', type: 'audio', path: '/here/ok.flac', enabled: true },
  ];
  const exists = (file: string) => file.startsWith('/here/');

  it('lists the enabled ones the render would read', () => {
    expect(missingExternalTracks(tracks, exists).map(track => track.id)).toEqual(['a', 's']);
    expect(missingExternalTracks(tracks, exists, { audio: true }).map(track => track.id)).toEqual(['s']);
    expect(missingExternalTracks(undefined, exists)).toEqual([]);
  });

  it('names each file in the message', () => {
    const message = missingExternalTrackMessage(missingExternalTracks(tracks, exists));
    expect(message).toContain('audio file /gone/dub.flac');
    expect(message).toContain('subtitle file /gone/en.srt');
    expect(message).toContain('Audio & Subtitles');
  });
});

describe('added track paths that are not local files', () => {
  it('accepts only absolute local paths', () => {
    for (const ok of ['/home/me/dub.mka', 'C:\\Videos\\dub.mka', 'D:/subs/en.ass', '\\\\nas\\media\\en.srt'])
      expect(isLocalTrackPath(ok), ok).toBe(true);
    for (const bad of [
      'http://example.com/a.mka', 'https://x/y.srt', 'file:/etc/passwd', 'concat:/a.mka|/b.mka', 'subfile,,start,0,end,9,,:/a.mka',
      'pipe:0', '-', 'dub.mka', '../dub.mka', '//host/share/a.mka', '\\\\.\\pipe\\x', '\\\\?\\C:\\a.mka', 'tcp://1.2.3.4:5',
      'data:audio/wav;base64,AA', '/tmp/a\nb.mka',
    ]) expect(isLocalTrackPath(bad), bad).toBe(false);
  });

  it('drops them from loaded settings and keeps the other tracks, with their stream index', () => {
    expect(normalizeExternalTracks([
      { id: 'url', type: 'audio', path: 'https://example.com/a.mka', enabled: true },
      { id: 'proto', type: 'subtitle', path: 'concat:/a.srt|/b.srt', enabled: true },
      { id: 'ok', type: 'audio', path: '/media/dub.mka', streamIndex: 2, enabled: true },
    ])?.map(track => [track.id, track.streamIndex])).toEqual([['ok', 2]]);
  });

  it('stops a render on a device, folder or protocol, not on a missing file', () => {
    const tracks: ExternalTrack[] = [
      { id: 'dev', type: 'audio', path: '/dev/zero', enabled: true },
      { id: 'url', type: 'subtitle', path: 'http://x/en.srt', enabled: true },
      { id: 'gone', type: 'audio', path: '/gone/dub.flac', enabled: true },
      { id: 'ok', type: 'audio', path: '/media/dub.flac', enabled: true },
      { id: 'off', type: 'audio', path: '/dev/random', enabled: false },
    ];
    const exists = (file: string) => !file.startsWith('/gone/');
    const isFile = (file: string) => file.startsWith('/media/');
    const unusable = unusableExternalTracks(tracks, exists, isFile);
    expect(unusable.map(track => track.id)).toEqual(['dev', 'url']);
    expect(unusableExternalTracks(tracks, exists, isFile, { subtitle: true }).map(track => track.id)).toEqual(['dev']);
    expect(unusableExternalTrackMessage(unusable)).toContain('/dev/zero, http://x/en.srt are not a local file');
  });
});

describe('an added file with several streams', () => {
  const ffprobe = JSON.stringify({ streams: [
    { index: 0, codec_type: 'audio', codec_name: 'flac', channels: 2, tags: { language: 'eng', title: 'English Enhanced' }, disposition: { default: 1, forced: 0 } },
    { index: 1, codec_type: 'audio', codec_name: 'flac', channels: 2, tags: { language: 'hin', title: 'Hindi Enhanced' }, disposition: { default: 0 } },
    { index: 2, codec_type: 'audio', codec_name: 'ac3', channels: 2, tags: { language: 'eng', title: 'English' }, disposition: { default: 0 } },
    { index: 3, codec_type: 'audio', codec_name: 'flac', channels: 2, tags: { language: 'hin', title: 'Hindi' }, disposition: { default: 0 } },
    { index: 4, codec_type: 'subtitle', codec_name: 'ass', tags: { language: 'eng' }, disposition: { default: 1 } },
    { index: 5, codec_type: 'subtitle', codec_name: 'dvd_subtitle', tags: { language: 'eng' }, disposition: { default: 0, forced: 1 } },
    { index: 6, codec_type: 'attachment', codec_name: 'ttf', tags: { filename: 'font.ttf', mimetype: 'font/ttf' } },
  ] });

  it('offers every audio and subtitle stream, each with its place among its type', () => {
    const pick = externalFilePick('/m/show.mka', parseFfprobeTracks(ffprobe), 'audio');
    expect(pick.path).toBe('/m/show.mka');
    expect(pick.streams.map(s => [s.type, s.streamIndex, s.probed?.codec, s.probed?.language, s.probed?.title ?? null])).toEqual([
      ['audio', 0, 'flac', 'eng', 'English Enhanced'],
      ['audio', 1, 'flac', 'hin', 'Hindi Enhanced'],
      ['audio', 2, 'ac3', 'eng', 'English'],
      ['audio', 3, 'flac', 'hin', 'Hindi'],
      ['subtitle', 0, 'ass', 'eng', null],
      ['subtitle', 1, 'dvd_subtitle', 'eng', null],
    ]);
    expect(pick.streams.map(s => s.isDefault)).toEqual([true, false, false, false, true, false]);
    expect(pick.streams[5].forced).toBe(true);
  });

  it('takes a file the probe could not read as one stream of the kind asked for', () => {
    expect(externalFilePick('/m/a.srt', [], 'subtitle').streams).toEqual([{ type: 'subtitle', streamIndex: 0, isDefault: false, forced: false }]);
    expect(externalFilePick('/m/a.bin', null, 'audio').streams[0].type).toBe('audio');
  });

  it('keeps each track\'s stream index when settings are read back, and reads none as the first', () => {
    const tracks = normalizeExternalTracks([
      { id: 'a', type: 'audio', path: '/m/show.mka', streamIndex: 2, enabled: true },
      { id: 's', type: 'subtitle', path: '/m/show.mka', streamIndex: 1, enabled: true },
      { id: 'old', type: 'audio', path: '/m/old.flac', enabled: true },
      { id: 'bad', type: 'audio', path: '/m/bad.flac', streamIndex: -1, enabled: true },
    ])!;
    expect(tracks.map(t => t.streamIndex)).toEqual([2, 1, undefined, undefined]);
    expect(tracks.map(externalStreamIndex)).toEqual([2, 1, 0, 0]);
  });

  it('names a gone file once however many of its tracks are on', () => {
    const tracks: ExternalTrack[] = [
      { id: 'a0', type: 'audio', path: '/gone/show.mka', streamIndex: 0, enabled: true },
      { id: 'a1', type: 'audio', path: '/gone/show.mka', streamIndex: 1, enabled: true },
      { id: 's0', type: 'subtitle', path: '/gone/show.mka', streamIndex: 0, enabled: true },
    ];
    const missing = missingExternalTracks(tracks, () => false);
    expect(missing).toHaveLength(3);
    const message = missingExternalTrackMessage(missing);
    expect(message.match(/\/gone\/show\.mka/g)).toHaveLength(1);
    expect(message).toContain('audio and subtitle file /gone/show.mka');
    expect(missingExternalTracks(tracks, () => false, { audio: true, subtitle: true })).toEqual([]);
  });
});
