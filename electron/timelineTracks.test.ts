import { describe, it, expect } from 'vitest';
import { filterArg, retimeSubtitles, subtitleCueShift, timelineTracksFor, isTextSubtitle } from './timelineTracks';
import type { TimelineEdl } from './timelinePlan';
import type { ResolvedAudioLane, ResolvedSubtitleLane } from './mediaTracks';

const edl: TimelineEdl = {
  fps: [24, 1],
  frames: 240,
  items: [
    { path: '/a.mkv', start: 2.5, duration: 4 },
    { path: null, start: 0, duration: 1 },
    { path: '/a.mkv', start: 0, duration: 3 },
  ],
};
const sources = { '/a.mkv': { hasAudio: true, formatStart: 0.5 } } as Record<string, { hasAudio: boolean; formatStart: number | null }>;
const aac = { codec: 'aac', bitrateKbps: 192, channels: 2, sampleRate: 48000 };

const lane = (over: Partial<ResolvedAudioLane>): ResolvedAudioLane => ({
  token: 'src:0', origin: 'source', ordinal: 0, enabled: true, inheritMutedByGlobal: false,
  configuredAction: 'inherit', effectiveAction: 'copy', autoEncodedForDsp: false,
  gainDb: 0, loudnessNorm: false, delayMs: 0, isDefault: false, ...over,
} as ResolvedAudioLane);

describe('the tracks of a timeline', () => {
  const tracks = timelineTracksFor({
    edl,
    sourceOf: path => sources[path],
    audio: [
      lane({ token: 'src:0', ordinal: 0, language: 'jpn', isDefault: true }),
      lane({ token: 'src:2', ordinal: 2, language: 'eng', title: 'Commentary', effectiveAction: 'encode', codec: 'opus', bitrateKbps: 96, gainDb: -3 }),
    ],
    subtitles: [],
    fallback: aac,
    outputPath: '/out.mkv',
  });

  it('reads every stretch inside the graph, so the inputs do not grow with the edit', () => {
    expect(tracks.inputArgs).toEqual([]);
    const chains = tracks.filterComplex.split(';');
    // 2.5 s into the video is 2 s after the file's own start, which the seek
    // counts from; the trims are in the file's timestamps, and 2.5 s becomes zero.
    expect(chains[0]).toBe(
      'amovie=filename=/a.mkv:streams=a\\\\\\:0:seek_point=2.000000,atrim=start=2.500000:end=6.500000,asetpts=PTS-2.500000/TB,'
      + 'aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,'
      + 'apad=whole_dur=4.000000,atrim=end=4.000000,asetpts=PTS-STARTPTS[vk0p0]',
    );
    // A stretch from before the file's start is read from its start, its sound
    // at 0.5 s; aresample fills the silence before it.
    expect(chains[2]).toMatch(/^amovie=filename=\/a\.mkv:streams=a\\\\\\:0,atrim=end=3\.000000,asetpts=PTS-0\.000000\/TB,aresample=48000:async=1:first_pts=0,/);
  });

  it('cuts each track from its own stream, silence for a gap, joined in order', () => {
    const chains = tracks.filterComplex.split(';');
    expect(chains.filter(chain => chain.includes('streams=a\\\\\\:0'))).toHaveLength(2);
    expect(chains.filter(chain => chain.includes('streams=a\\\\\\:2'))).toHaveLength(2);
    expect(chains.filter(chain => chain.startsWith('anullsrc'))).toHaveLength(2);
    expect(chains).toContain('[vk0p0][vk0p1][vk0p2]concat=n=3:v=0:a=1[vkaudio0]');
    // The second track's gain is applied once, after the join.
    expect(chains).toContain('[vk1p0][vk1p1][vk1p2]concat=n=3:v=0:a=1,volume=-3dB[vkaudio1]');
    expect(tracks.maps).toEqual(['[vkaudio0]', '[vkaudio1]']);
  });

  it('keeps each track\'s codec, language, title and default; a copy is encoded', () => {
    const args = tracks.codecArgs.join(' ');
    expect(args).toContain('-c:a:0 aac -b:a:0 192k -metadata:s:a:0 language=jpn -disposition:a:0 default');
    expect(args).toContain('-c:a:1 libopus -b:a:1 96k -metadata:s:a:1 language=eng -metadata:s:a:1 title=Commentary -disposition:a:1 0');
    expect(tracks.codecArgs).toContain('-sn');
  });

  it('writes no audio when audio is off for the run', () => {
    const none = timelineTracksFor({ edl, sourceOf: path => sources[path], audio: [lane({})], subtitles: [], fallback: null, outputPath: '/out.mkv' });
    expect(none.maps).toEqual([]);
    expect(none.codecArgs).toEqual(['-an', '-sn']);
  });

  it('muxes cut subtitles with their flags, as mov_text in MP4', () => {
    const sub = { token: 'src:0', origin: 'source', ordinal: 0, enabled: true, delayMs: 0, language: 'eng', isDefault: true, forced: false } as ResolvedSubtitleLane;
    const withSubs = timelineTracksFor({ edl, sourceOf: path => sources[path], audio: [], subtitles: [{ file: '/s.srt', lane: sub }], fallback: aac, outputPath: '/out.mp4' });
    expect(withSubs.inputArgs).toEqual(['-i', '/s.srt']);
    expect(withSubs.maps).toEqual(['1:s:0']);
    expect(withSubs.codecArgs.join(' ')).toContain('-c:s:0 mov_text -metadata:s:s:0 language=eng -disposition:s:0 default');
  });

  describe('the fonts of a styled track', () => {
    const sub = (token: string) => ({ token, origin: 'source', ordinal: 0, enabled: true, delayMs: 0, isDefault: false, forced: false } as ResolvedSubtitleLane);
    const subtitles = [
      { file: '/cut0.ass', lane: sub('src:0'), fontsFrom: 'C:\\Videos\\Show.mkv' },
      { file: '/cut1.srt', lane: sub('src:1') },
      { file: '/cut2.ass', lane: sub('src:2'), fontsFrom: 'c:/videos/show.MKV' },
      { file: '/cut3.ass', lane: sub('ext:x'), fontsFrom: '/added/signs.mks' },
    ];
    const run = (outputPath: string) => timelineTracksFor({ edl, sourceOf: path => sources[path], audio: [], subtitles, fallback: aac, outputPath });

    it('come from each file the ASS tracks were cut from, opened once, into Matroska', () => {
      const tracks = run('/out.mkv');
      expect(tracks.inputArgs).toEqual([
        '-i', '/cut0.ass', '-i', '/cut1.srt', '-i', '/cut2.ass', '-i', '/cut3.ass',
        '-t', '0', '-i', 'C:\\Videos\\Show.mkv', '-t', '0', '-i', '/added/signs.mks',
      ]);
      expect(tracks.maps).toEqual(['1:s:0', '2:s:0', '3:s:0', '4:s:0', '5:t?', '6:t?']);
      expect(tracks.codecArgs).toContain('-c:t');
    });

    it('are left out of containers that hold no attachments', () => {
      for (const out of ['/out.mp4', '/out.webm', '/out.mov']) {
        const tracks = run(out);
        expect(tracks.inputArgs).not.toContain('-t');
        expect(tracks.maps.some(map => map.endsWith(':t?'))).toBe(false);
        expect(tracks.codecArgs).not.toContain('-c:t');
      }
    });
  });
});

describe('a long timeline', () => {
  const windowsPath = "C:\\Users\\Some One\\Videos\\It's [a], b; c=d\\Folder ü 日本\\episode.mkv";

  it('names any path in the graph so both of ffmpeg\'s parsers give it back unchanged', () => {
    // av_get_token, as the graph parser and then the option parser run it: a
    // backslash takes the next character as it is.
    const unescape = (text: string) => text.replace(/\\([\s\S])/g, '$1');
    const escaped = filterArg(windowsPath);
    expect(unescape(unescape(escaped))).toBe(windowsPath);
    // Nothing the graph parser splits on is left bare.
    expect(escaped.replace(/\\[\s\S]/g, '')).not.toMatch(/[\s:=,;[\]'\\]/);
  });

  it('keeps the inputs the same however many stretches there are', () => {
    const tracksFor = (clips: number) => timelineTracksFor({
      edl: { fps: [24, 1], frames: 0, items: Array.from({ length: clips }, (_, i) => ({ path: windowsPath, start: 10 + i * 5, duration: 2 })) },
      sourceOf: () => ({ hasAudio: true, audioStreams: 2, formatStart: 0 }),
      audio: [lane({ ordinal: 0, isDefault: true }), lane({ token: 'src:1', ordinal: 1 })],
      subtitles: [],
      fallback: aac,
      outputPath: '/out.mkv',
    });
    expect(tracksFor(500).inputArgs).toEqual([]);
    expect(tracksFor(500).filterComplex.match(/(^|;)amovie=/g)).toHaveLength(1000);
  });

  it('reads an added file from its own start', () => {
    const external = lane({
      token: 'ext:1', origin: 'external', delayMs: -120,
      external: { id: '1', type: 'audio', path: '/dub.mka', enabled: true, streamIndex: 1 },
    } as Partial<ResolvedAudioLane>);
    const out = timelineTracksFor({
      edl: { fps: [24, 1], frames: 0, items: [{ path: '/a.mkv', start: 2.5, duration: 4 }] },
      sourceOf: p => (p === '/dub.mka' ? { hasAudio: true, formatStart: 1.3 } : sources[p]),
      audio: [external],
      subtitles: [],
      fallback: aac,
      outputPath: '/out.mkv',
    });
    // Timed from its start: 2.62 s into it is 3.92 s in its timestamps.
    expect(out.filterComplex).toMatch(/^amovie=filename=\/dub\.mka:streams=a\\\\\\:1:seek_point=2\.620000,atrim=start=3\.920000:end=7\.920000,asetpts=PTS-3\.920000\/TB,/);
  });
});

describe('retimeSubtitles', () => {
  const srt = [
    '1', '00:00:00,500 --> 00:00:01,500', 'Before the first cut', '',
    '2', '00:00:03,000 --> 00:00:04,000', 'Inside the first stretch', '',
    '3', '00:00:06,000 --> 00:00:07,000', 'Crosses its end', '',
    '4', '00:00:09,000 --> 00:00:10,000', 'In a removed part', '',
  ].join('\n');

  it('moves cues to the edit, clips them at cuts, and drops removed ones', () => {
    const out = retimeSubtitles(srt, 'srt', edl, '/a.mkv');
    // Stretch 1 is 2.5–6.5 s of the source at 0–4 s; stretch 2 is 0–3 s at 5–8 s.
    expect(out).toContain('00:00:00,500 --> 00:00:01,500\nInside the first stretch');
    expect(out).toContain('00:00:03,500 --> 00:00:04,000\nCrosses its end');
    expect(out).toContain('00:00:05,500 --> 00:00:06,500\nBefore the first cut');
    expect(out).not.toContain('In a removed part');
  });

  it('retimes ASS dialogue and keeps the header', () => {
    const ass = '[Script Info]\nTitle: x\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,Hello, world';
    const out = retimeSubtitles(ass, 'ass', edl, '/a.mkv');
    expect(out).toContain('[Script Info]');
    expect(out).toContain('Dialogue: 0,0:00:00.50,0:00:01.50,Default,,0,0,0,,Hello, world');
  });

  it('counts cues from the file start time, as ffmpeg extracts them', () => {
    // A source whose streams start at 1.25 s: BestSource puts frame 0 at 1.25 s
    // (the edl's start), while ffmpeg writes a cue at 2.25 s as 00:00:01,000.
    const late: TimelineEdl = { fps: [25, 1], frames: 200, items: [{ path: '/late.mkv', start: 1.25, duration: 8 }] };
    const extracted = '1\n00:00:01,000 --> 00:00:02,000\none\n';
    expect(retimeSubtitles(extracted, 'srt', late, '/late.mkv', subtitleCueShift(1.25, 0)))
      .toContain('00:00:01,000 --> 00:00:02,000\none');
    // Without the start time the cue would land 1.25 s early, clipped to the start.
    expect(retimeSubtitles(extracted, 'srt', late, '/late.mkv')).toContain('00:00:00,000 --> 00:00:00,750');
  });

  it('applies the track delay before cutting, so cues follow their delayed moment', () => {
    // +1 s: the cue at 3–4 s of the source shows at 4–5 s, which is 1.5–2.5 s of stretch 1.
    const later = retimeSubtitles(srt, 'srt', edl, '/a.mkv', subtitleCueShift(null, 1000));
    expect(later).toContain('00:00:01,500 --> 00:00:02,500\nInside the first stretch');
    // -2.5 s: the cue at 6–7 s of the source now falls at 3.5–4.5 s, inside stretch 1.
    const earlier = retimeSubtitles(srt, 'srt', edl, '/a.mkv', subtitleCueShift(0, -2500));
    expect(earlier).toContain('00:00:01,000 --> 00:00:02,000\nCrosses its end');
    expect(subtitleCueShift(0.5, 250)).toBeCloseTo(0.75);
    const ass = 'Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,Hi';
    expect(retimeSubtitles(ass, 'ass', edl, '/a.mkv', 1)).toContain('Dialogue: 0,0:00:01.50,0:00:02.50,Default,,0,0,0,,Hi');
  });

  it('matches Windows paths regardless of slash direction', () => {
    const winEdl: TimelineEdl = {
      fps: [24, 1],
      frames: 120,
      items: [{ path: 'C:/videos/Movie.mkv', start: 0, duration: 5 }],
    };
    const out = retimeSubtitles('1\n00:00:01,000 --> 00:00:02,000\nWin cue\n', 'srt', winEdl, 'C:\\videos\\Movie.mkv');
    expect(out).toContain('00:00:01,000 --> 00:00:02,000\nWin cue');
  });

  it('emits silence instead of negative -t when positive delay exceeds cut duration and when a source lacks the audio ordinal', () => {
    const multiEdl: TimelineEdl = {
      fps: [24, 1],
      frames: 120,
      items: [
        { path: '/a.mkv', start: 0, duration: 2 },
        { path: '/b.mkv', start: 0, duration: 3 },
      ],
    };
    const out = timelineTracksFor({
      edl: multiEdl,
      sourceOf: p => (p === '/a.mkv'
        ? { hasAudio: true, audioStreams: 2, formatStart: 0 }
        : { hasAudio: true, audioStreams: 1, formatStart: 0 }),
      audio: [lane({ token: 'src:1', ordinal: 1, delayMs: 2500, isDefault: true })],
      subtitles: [],
      fallback: { codec: 'aac', bitrateKbps: 192, channels: 2, sampleRate: 48000 },
      outputPath: '/out.mp4',
    });
    expect(out.inputArgs).toEqual([]);
    expect(out.filterComplex).toContain('anullsrc=r=48000:cl=stereo,atrim=end=2.000000[vk0p0]');
    expect(out.filterComplex).toContain('anullsrc=r=48000:cl=stereo,atrim=end=3.000000[vk0p1]');
  });

  it('knows text subtitles from pictures', () => {
    expect(isTextSubtitle('subrip')).toBe(true);
    expect(isTextSubtitle('ass')).toBe(true);
    expect(isTextSubtitle('hdmv_pgs_subtitle')).toBe(false);
    expect(isTextSubtitle('dvd_subtitle')).toBe(false);
  });
});

describe('a cue across a split that kept everything', () => {
  it('stays one cue', () => {
    const split: TimelineEdl = { fps: [24, 1], frames: 0, items: [
      { path: '/a.mkv', start: 0, duration: 3.5 },
      { path: '/a.mkv', start: 3.5, duration: 4 },
    ] };
    const out = retimeSubtitles('1\n00:00:03,000 --> 00:00:04,500\nAcross the split\n', 'srt', split, '/a.mkv');
    expect(out).toBe('1\n00:00:03,000 --> 00:00:04,500\nAcross the split\n');
  });
});
