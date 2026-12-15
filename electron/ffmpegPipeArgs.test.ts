import { describe, expect, it } from 'vitest';
import { buildPipeFFmpegArgs, encodedPixelFormat, movflagsFor, pixelFormatFixFor, profileEncoderArgs, timelineFilterGraph, vspipeArgs, type PipeArgsInput } from './ffmpegPipeArgs';
import { timelineTracksFor } from './timelineTracks';
import type { ResolvedAudioLane } from './mediaTracks';

const metadata = { hasAudio: true, hasSubtitles: true, dar: '16:9', duration: 4, startTime: 0, audioStreams: 1, subtitleStreams: 1 };
const cfr = { frames: 96, resolution: '1920x1080', fps: 23.976, fpsString: '24000/1001', pixelFormat: 'YUV420P10', variableFrameRate: false };
const vfr = { ...cfr, frames: 108, fps: 26.975, fpsString: '107000000/3966667', variableFrameRate: true };
const noTrim = { start: null, duration: null, exact: true };

const baseInput: PipeArgsInput = {
  inputPath: 'C:/in.mp4', outputPath: 'C:/out.mp4', metadata, outputInfo: cfr,
  ffmpegConfig: { videoArgs: ['-c:v', 'libx265'], copyMetadata: true, preserveAspectRatio: true, movflags: ['+faststart'] },
  audioTrim: noTrim,
};
const build = (over: Partial<PipeArgsInput> = {}) => buildPipeFFmpegArgs({ ...baseInput, ...over });

/** The value after `flag`, or undefined. */
const valueOf = (args: string[], flag: string) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};

describe('the vspipe side', () => {
  it('writes the first output as Matroska, which carries per-frame timestamps', () => {
    expect(vspipeArgs('C:/s.vpy')).toEqual(['-p', '-c', 'mkv', '--outputindex', '0', 'C:/s.vpy', '-']);
  });
});

describe('the ffmpeg encode', () => {
  it('reads the pipe as Matroska with the BT.709 tags of the YUV output', () => {
    const args = build();
    const pipe = args.indexOf('pipe:0');
    expect(args.slice(0, pipe + 1)).toEqual([
      '-hide_banner', '-nostats', '-stats_period', '0.5', '-progress', 'pipe:2', '-f', 'matroska',
      '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
      '-i', 'pipe:0',
    ]);
    expect(args).not.toContain('yuv4mpegpipe');
    expect(args).not.toContain('-r');
  });

  it('tags no YUV colour on an RGB output, float RGB included', () => {
    for (const pixelFormat of ['RGB24', 'RGBS', 'RGBH']) {
      const args = build({ outputInfo: { ...cfr, pixelFormat } });
      expect(args.slice(0, args.indexOf('pipe:0') + 1)).toEqual(['-hide_banner', '-nostats', '-stats_period', '0.5', '-progress', 'pipe:2', '-f', 'matroska', '-i', 'pipe:0']);
    }
  });

  it('keeps every frame\'s timestamp on the main output, on a time base each lands on', () => {
    const args = build();
    expect(valueOf(args, '-fps_mode:v:0')).toBe('passthrough');
    expect(valueOf(args, '-enc_time_base:v:0')).toBe('1/24000');
    expect(valueOf(args, '-video_track_timescale')).toBe('24000');
    // Before the main output's file name, so they apply to it and not the preview.
    expect(args.indexOf('-fps_mode:v:0')).toBeLessThan(args.indexOf('C:/out.mp4'));
  });

  it('uses microseconds for a variable rate output', () => {
    const args = build({ outputInfo: vfr });
    expect(valueOf(args, '-enc_time_base:v:0')).toBe('1/1000000');
    expect(valueOf(args, '-video_track_timescale')).toBe('1000000');
  });

  it('sets no MP4 track timescale on a Matroska output', () => {
    const args = build({ outputPath: 'C:/out.mkv', outputInfo: vfr });
    expect(args).not.toContain('-video_track_timescale');
    expect(valueOf(args, '-fps_mode:v:0')).toBe('passthrough');
  });

  it('trims the source input, and only it, by the given times', () => {
    const args = build({ audioTrim: { start: 1.25, duration: 1.81667, exact: true } });
    const source = args.indexOf('C:/in.mp4');
    expect(args.slice(source - 5, source + 1)).toEqual(['-ss', '1.250000', '-t', '1.816670', '-i', 'C:/in.mp4']);
    expect(args.indexOf('-ss')).toBeGreaterThan(args.indexOf('pipe:0'));
  });

  it('leaves the source untrimmed when there is nothing to cut', () => {
    const args = build();
    expect(args).not.toContain('-ss');
    expect(args).not.toContain('-t');
  });

  it('maps audio, subtitles and metadata from the source and keeps the preview output', () => {
    const args = build();
    expect(args.join(' ')).toContain('-map 0:v:0 -map 1:a? -c:a copy -map 1:s? -c:s mov_text -c:v libx265');
    expect(valueOf(args, '-aspect')).toBe('16:9');
    expect(valueOf(args, '-map_metadata')).toBe('1');
    expect(valueOf(args, '-movflags')).toBe('+faststart');
    expect(args.slice(args.indexOf('C:/out.mp4') - 1)).toEqual([
      '-y', 'C:/out.mp4',
      '-map', '0:v:0', '-vf', 'fps=1,scale=-2:720', '-f', 'image2pipe', '-c:v', 'mjpeg', '-pix_fmt', 'yuvj422p', '-q:v', '1', 'pipe:1',
    ]);
  });

  it('decodes the pipe into the null muxer in benchmark mode', () => {
    expect(build({ benchmarkMode: true, outputInfo: { ...cfr, pixelFormat: 'RGBS' } })).toEqual([
      '-hide_banner', '-nostats', '-stats_period', '0.5', '-progress', 'pipe:2', '-f', 'matroska', '-i', 'pipe:0', '-f', 'null', '-',
    ]);
  });
});

describe('SVT-AV1-Essential pixel format', () => {
  const av1 = ['-c:v', 'libsvtav1', '-svtav1-params', 'speed=medium', '-crf', '25'];

  it('asks for 10-bit 4:2:0 for libsvtav1, which Essential encodes only in', () => {
    expect(pixelFormatFixFor(av1)).toEqual(['-pix_fmt:v:0', 'yuv420p10le']);
    // An 8-bit format typed in advanced mode (or kept from before Essential) would fail the encode.
    expect(pixelFormatFixFor([...av1, '-pix_fmt', 'yuv420p'])).toEqual(['-pix_fmt:v:0', 'yuv420p10le']);
    expect(pixelFormatFixFor([...av1, '-pix_fmt', 'yuv420p10le'])).toEqual([]);
    expect(pixelFormatFixFor([...av1, '-pix_fmt:v', 'yuv420p10le'])).toEqual([]);
  });

  it('shows the output as 10-bit in Media info for a CPU AV1 encode', () => {
    expect(encodedPixelFormat('YUV420P8', av1)).toBe('YUV420P10');
    expect(encodedPixelFormat('RGB24', av1)).toBe('YUV420P10');
    expect(encodedPixelFormat('YUV420P8', ['-c:v', 'libx264'])).toBe('YUV420P8');
    expect(encodedPixelFormat('YUV420P8', ['-c:v', 'av1_nvenc'])).toBe('YUV420P8');
    // Nothing known from the script: nothing shown.
    expect(encodedPixelFormat(null, av1)).toBeNull();
  });

  it('leaves other encoders alone', () => {
    for (const encoder of ['libx264', 'libx265', 'av1_nvenc', 'libaom-av1', 'prores_ks']) {
      expect(pixelFormatFixFor(['-c:v', encoder, '-pix_fmt', 'yuv420p'])).toEqual([]);
    }
    expect(pixelFormatFixFor(['-c:v', 'libsvtav1', '-c:v', 'libx264'])).toEqual([]);
  });

  it('puts it on the main output after the user\'s arguments, not on the preview', () => {
    for (const outputInfo of [cfr, { ...cfr, pixelFormat: 'YUV420P8' }, { ...cfr, pixelFormat: 'RGB24' }]) {
      const args = build({ outputInfo, ffmpegConfig: { ...baseInput.ffmpegConfig, videoArgs: [...av1, '-pix_fmt', 'yuv420p'] } });
      const fix = args.lastIndexOf('-pix_fmt:v:0');
      expect(args[fix + 1]).toBe('yuv420p10le');
      expect(fix).toBeGreaterThan(args.indexOf('yuv420p'));
      expect(fix).toBeLessThan(args.indexOf('C:/out.mp4'));
      expect(args.filter(arg => arg === '-pix_fmt:v:0')).toHaveLength(1);
    }
  });

  it('reaches a timeline run and a profile encoder run', () => {
    const timeline = build({ timelineAudio: null, ffmpegConfig: { ...baseInput.ffmpegConfig, videoArgs: av1 } });
    expect(valueOf(timeline, '-pix_fmt:v:0')).toBe('yuv420p10le');
    const profile = profileEncoderArgs({ ...cfr, pixelFormat: 'YUV420P8' }, av1);
    expect(valueOf(profile, '-pix_fmt:v:0')).toBe('yuv420p10le');
    expect(profileEncoderArgs(cfr, ['-c:v', 'libx264'])).not.toContain('-pix_fmt:v:0');
  });
});

describe('movflags', () => {
  it('moves the index to the front of MP4 and MOV outputs', () => {
    expect(movflagsFor('C:/out.mp4', {})).toEqual(['+faststart']);
    expect(movflagsFor('C:/out.MOV', { movflags: ['+faststart'] })).toEqual(['+faststart']);
    expect(movflagsFor('C:/out.mkv', {})).toEqual([]);
  });

  it('leaves them to encoding arguments that set movflags', () => {
    expect(movflagsFor('C:/out.mp4', { videoArgs: ['-c:v', 'libx264', '-movflags', '+frag_keyframe'] })).toEqual([]);
  });
});

describe('Core Track Studio per-stream muxing', () => {
  const twoAudioMeta = { hasAudio: true, hasSubtitles: true, dar: '16:9', duration: 10, startTime: 0, audioStreams: 2, subtitleStreams: 1 };

  it('reorders tracks, encodes per-stream with DSP filters, and deduplicates -itsoffset copy inputs', () => {
    const args = buildPipeFFmpegArgs({
      inputPath: 'C:/in.mkv',
      outputPath: 'C:/out.mkv',
      metadata: twoAudioMeta,
      sourceTracks: [
        { type: 'audio', index: 1, ordinal: 0, codec: 'ac3', language: 'eng', isDefault: true, forced: false },
        { type: 'audio', index: 2, ordinal: 1, codec: 'ac3', language: 'jpn', isDefault: false, forced: false },
        { type: 'subtitle', index: 3, ordinal: 0, codec: 'subrip', language: 'eng', isDefault: true, forced: false },
      ],
      outputInfo: cfr,
      ffmpegConfig: {
        encodingMode: 'simple',
        videoArgs: ['-c:v', 'libx264', '-c:a', 'aac', '-b:a', '128k', '-map_metadata', '1'],
        simpleAudioDefaults: { audioCodec: 'copy' },
        audioTrackRules: [
          { ordinal: 0, enabled: true, action: 'copy', delayMs: -150, title: 'English Delayed', isDefault: false },
          { ordinal: 1, enabled: true, action: 'encode', codec: 'opus', bitrateKbps: 160, channels: 2, gainDb: 3, loudnessNorm: true, delayMs: 200, isDefault: true },
        ],
        subtitleTrackRules: [
          { ordinal: 0, enabled: true, delayMs: -150, forced: true, isDefault: false },
        ],
        audioTrackOrder: ['src:1', 'src:0'],
        externalTracks: [
          { id: 's_ext', type: 'subtitle', path: 'C:/signs.ass', enabled: true, language: 'eng', title: 'Signs', isDefault: true, delayMs: 500 },
        ],
        subtitleTrackOrder: ['ext:s_ext', 'src:0'],
      },
      audioTrim: { start: 1.0, duration: 5.0, exact: true },
    });

    // Keeps input 1 untime-shifted for transcoded audio & metadata, adds deduplicated -itsoffset -0.150 input 2 for delayed copies, and input 3 for external subtitle
    const firstInputAt = args.indexOf('C:/in.mkv');
    expect(firstInputAt).toBeGreaterThan(0);
    expect(args.slice(firstInputAt - 5, firstInputAt + 1)).toEqual(['-ss', '1.000000', '-t', '5.000000', '-i', 'C:/in.mkv']);

    const joined = args.join(' ');
    expect(joined).toContain('-ss 1.000000 -t 5.000000 -itsoffset -0.150 -i C:/in.mkv');
    expect(joined).toContain('-ss 1.000000 -t 5.000000 -itsoffset 0.500 -i C:/signs.ass');

    // Output maps in order: encoded A2 from input 1, delayed copied A1 from input 2, external S from input 3, delayed S from input 2
    expect(joined).toContain('-map 0:v:0 -map 1:a:1? -map 2:a:0? -map 3:s:0? -map 2:s:0?');

    // Global simple -c:a/-b:a stripped so per-stream options rule cleanly
    expect(args).not.toContain('-c:a');
    expect(args).not.toContain('-b:a');

    // Out audio 0 = Opus encode with adelay+volume+loudnorm & default disposition
    expect(joined).toContain('-c:a:0 libopus -b:a:0 160k -ac:a:0 2 -filter:a:0 adelay=200:all=1,volume=3dB,loudnorm=I=-16:TP=-1.5:LRA=11');
    expect(joined).toContain('-disposition:a:0 default');

    // Out audio 1 = Copy with cleared default disposition & metadata
    expect(joined).toContain('-c:a:1 copy');
    expect(joined).toContain('-disposition:a:1 0');

    // Subtitles dispositions
    expect(joined).toContain('-c:s:0 copy -metadata:s:s:0 language=eng -metadata:s:s:0 title=Signs -disposition:s:0 default');
    expect(joined).toContain('-c:s:1 copy -metadata:s:s:1 language=eng -disposition:s:1 forced');
  });

  it('omits -b:a for lossless per-track codecs and emits -an/-sn when zero lanes remain', () => {
    const flacArgs = build({
      ffmpegConfig: {
        encodingMode: 'simple',
        videoArgs: ['-c:v', 'libx264'],
        audioTrackRules: [{ ordinal: 0, enabled: true, action: 'encode', codec: 'flac', delayMs: -250 }],
      },
    });
    expect(flacArgs.join(' ')).toContain('-c:a:0 flac -filter:a:0 atrim=start=0.250,asetpts=PTS-STARTPTS');
    expect(flacArgs.join(' ')).not.toContain('-b:a:0');

    const mutedAll = build({
      ffmpegConfig: {
        encodingMode: 'simple',
        videoArgs: ['-c:v', 'libx264'],
        audioTrackRules: [{ ordinal: 0, enabled: false, action: 'inherit' }],
        subtitleTrackRules: [{ ordinal: 0, enabled: false }],
      },
    });
    expect(mutedAll).toContain('-an');
    expect(mutedAll).toContain('-sn');
  });

  it('respects -an in advanced custom arguments mode', () => {
    const args = build({
      ffmpegConfig: {
        encodingMode: 'advanced',
        videoArgs: ['-c:v', 'libx265', '-an'],
        audioTrackRules: [{ ordinal: 0, enabled: true, action: 'copy' }],
      },
    });
    expect(args).not.toContain('1:a:0?');
    expect(args).toContain('-an');
  });
});

describe('a timeline run', () => {
  const timelineAudio = {
    inputArgs: ['-ss', '2.000000', '-t', '4.000000', '-vn', '-sn', '-dn', '-i', 'C:/a.mkv', '-t', '3.000000', '-vn', '-sn', '-dn', '-i', 'C:/b.mkv'],
    filterComplex: '[1:a:0]anull[vka0];[2:a:0]anull[vka1];[vka0][vka1]concat=n=2:v=0:a=1[vkaudio0]',
    maps: ['[vkaudio0]'],
    codecArgs: ['-c:a:0', 'aac', '-b:a:0', '192k', '-sn'],
  };

  it('maps the picture from the pipe and the audio from the joined pieces', () => {
    const args = build({ timelineAudio });
    const output = args.indexOf('C:/out.mp4');
    const main = args.slice(0, output);
    // The pieces are the only inputs after the pipe: the source is not one.
    expect(main.filter(arg => arg === '-i')).toHaveLength(3);
    expect(main).not.toContain('C:/in.mp4');
    expect(valueOf(main, '-filter_complex')).toBe(timelineAudio.filterComplex);
    expect(main.join(' ')).toContain('-map 0:v:0 -map [vkaudio0] -c:v libx265 -c:a:0 aac -b:a:0 192k -sn -map_chapters -1');
    expect(valueOf(main, '-fps_mode:v:0')).toBe('passthrough');
  });

  it('carries over no copied audio, chapters or metadata from the one source', () => {
    const args = build({
      timelineAudio,
      ffmpegConfig: { videoArgs: ['-c:v', 'libx264', '-c:a', 'copy'], copyMetadata: true, audioTracks: [0, 1], subtitleTracks: [0] },
    });
    expect(args).not.toContain('-map_metadata');
    expect(args).not.toContain('copy');
    expect(args.join(' ')).not.toMatch(/-map \d+:[as]/);
    expect(valueOf(args, '-map_chapters')).toBe('-1');
  });

  it('strips -map_metadata 1 from videoArgs on silent timelines so ffmpeg never asks for input 1', () => {
    const args = build({
      timelineAudio: null,
      ffmpegConfig: { videoArgs: ['-c:v', 'libx264', '-map_metadata', '1'] },
    });
    expect(args).not.toContain('-map_metadata');
    expect(args).toContain('-an');
    expect(args.slice(0, args.indexOf('C:/out.mp4')).filter(arg => arg === '-i')).toHaveLength(1);
  });

  it('writes no audio track when the timeline has none', () => {
    const args = build({ timelineAudio: null });
    expect(args).toContain('-an');
    expect(args).not.toContain('-filter_complex');
    expect(args.slice(0, args.indexOf('C:/out.mp4')).filter(arg => arg === '-i')).toHaveLength(1);
  });

  it('names the file the graph was written to instead of carrying it', () => {
    const args = build({ timelineAudio, filterScript: { option: '-/filter_complex', file: 'VSR_1.vpy.graph.txt' } });
    expect(args).not.toContain('-filter_complex');
    expect(args).not.toContain(timelineAudio.filterComplex);
    expect(valueOf(args, '-/filter_complex')).toBe('VSR_1.vpy.graph.txt');
    expect(timelineFilterGraph({ ...baseInput, timelineAudio })).toBe(timelineAudio.filterComplex);
    const old = build({ timelineAudio, filterScript: { option: '-filter_complex_script', file: 'VSR_1.vpy.graph.txt' } });
    expect(valueOf(old, '-filter_complex_script')).toBe('VSR_1.vpy.graph.txt');
  });

  it('stays under Windows\' command-line limit for 500 clips with audio from a long path', () => {
    const source = 'C:\\Users\\Someone\\Videos\\Some Long Folder Name\\Season 01\\Show Name - S01E05 - A Fairly Long Episode Title (1080p BluRay).mkv';
    const lanes = [0, 1].map(ordinal => ({
      token: `src:${ordinal}`, origin: 'source', ordinal, enabled: true, inheritMutedByGlobal: false, configuredAction: 'inherit',
      effectiveAction: 'copy', autoEncodedForDsp: false, gainDb: 0, loudnessNorm: false, delayMs: 0, isDefault: ordinal === 0,
    })) as ResolvedAudioLane[];
    const commandLength = (clips: number) => {
      const tracks = timelineTracksFor({
        edl: { fps: [24000, 1001], frames: 0, items: Array.from({ length: clips }, (_, i) => ({ path: source, start: 1234.5678 + i * 7.25, duration: 3.208542 })) },
        sourceOf: () => ({ hasAudio: true, audioStreams: 2, formatStart: 0 }),
        audio: lanes, subtitles: [], fallback: { codec: 'aac', bitrateKbps: 192, channels: 2, sampleRate: 48000 }, outputPath: 'C:/out.mkv',
      });
      const args = build({ inputPath: source, timelineAudio: tracks, filterScript: { option: '-/filter_complex', file: 'VSR_1.vpy.graph.txt' } });
      return args.map(arg => (/\s/.test(arg) ? `"${arg}"` : arg)).join(' ').length;
    };
    // Before, each clip added about 340 characters per audio track: 100 clips passed 32,767.
    expect(commandLength(500)).toBe(commandLength(10));
    expect(commandLength(500)).toBeLessThan(2000);
  });

  it('still sends the preview frames', () => {
    const args = build({ timelineAudio });
    expect(args.slice(args.indexOf('C:/out.mp4')).join(' ')).toContain('-map 0:v:0 -vf fps=1,scale=-2:720 -f image2pipe');
  });
});

describe('an added file with several streams', () => {
  const videoOnly = { hasAudio: false, hasSubtitles: false, dar: '4:3', duration: 10, startTime: 0, audioStreams: 0, subtitleStreams: 0 };
  const mka = 'C:/show.mka';
  const ext = (id: string, type: 'audio' | 'subtitle', streamIndex: number | undefined, codec: string, over: Record<string, unknown> = {}) => ({
    id, type, path: mka, enabled: true, ...(streamIndex !== undefined ? { streamIndex } : {}),
    ...(type === 'audio' ? { action: 'copy' as const } : {}), probed: { codec }, ...over,
  });
  const tracks = [
    ext('a0', 'audio', 0, 'flac', { language: 'eng', title: 'English Enhanced' }),
    ext('a1', 'audio', 1, 'flac', { language: 'hin', title: 'Hindi Enhanced' }),
    ext('a2', 'audio', 2, 'ac3', { language: 'eng', title: 'English' }),
    ext('a3', 'audio', 3, 'flac', { language: 'hin', title: 'Hindi' }),
    ext('s0', 'subtitle', 0, 'ass', { language: 'eng' }),
    ext('s1', 'subtitle', 1, 'dvd_subtitle', { language: 'eng' }),
  ];
  const run = (outputPath: string, externalTracks: unknown[], over: Partial<PipeArgsInput> = {}) => buildPipeFFmpegArgs({
    inputPath: 'C:/show.mkv', outputPath, metadata: videoOnly, sourceTracks: [], outputInfo: cfr,
    ffmpegConfig: { videoArgs: ['-c:v', 'libx264'], externalTracks: externalTracks as never },
    audioTrim: noTrim, previewEnabled: false, ...over,
  });

  it('opens the file once and maps each of its streams by its place in the file', () => {
    const args = run('C:/out.mkv', tracks);
    expect(args.filter(a => a === mka)).toHaveLength(1);
    const joined = args.join(' ');
    expect(joined).toContain('-map 0:v:0 -map 2:a:0? -map 2:a:1? -map 2:a:2? -map 2:a:3? -map 2:s:0? -map 2:s:1?');
    expect(joined).toContain('-metadata:s:a:1 language=hin -metadata:s:a:1 title=Hindi Enhanced');
    expect(joined).toContain('-metadata:s:a:2 language=eng -metadata:s:a:2 title=English');
  });

  it('brings the file\'s fonts along with its ASS track into Matroska', () => {
    const args = run('C:/out.mkv', tracks).join(' ');
    expect(args).toContain('-map 2:t?');
    expect(args).toContain('-c:t copy');
  });

  it('brings the video\'s fonts along with its own kept ASS track', () => {
    const assSource = [{ type: 'subtitle', index: 2, ordinal: 0, codec: 'ass', isDefault: true, forced: false }] as never;
    const withSubs = { ...videoOnly, hasSubtitles: true, subtitleStreams: 1 };
    const args = run('C:/out.mkv', [], { sourceTracks: assSource, metadata: withSubs }).join(' ');
    expect(args).toContain('-map 1:t?');
    expect(args).toContain('-c:t copy');
    expect(run('C:/out.mp4', [], { sourceTracks: assSource, metadata: withSubs })).not.toContain('1:t?');
    // The same with the panel's own track settings.
    const custom = run('C:/out.mkv', tracks, { sourceTracks: assSource, metadata: withSubs }).join(' ');
    expect(custom).toContain('-map 1:t? -map 2:t?');
  });

  it('leaves the fonts out of containers without attachments, and when no ASS track is kept', () => {
    expect(run('C:/out.mp4', tracks)).not.toContain('2:t?');
    expect(run('C:/out.webm', tracks)).not.toContain('2:t?');
    const noAss = tracks.map(t => (t.id === 's0' ? { ...t, enabled: false } : t));
    expect(run('C:/out.mkv', noAss)).not.toContain('2:t?');
    expect(run('C:/out.mkv', noAss)).not.toContain('-c:t');
  });

  it('opens the file again only for a copied track with its own delay', () => {
    const delayed = tracks.map(t => (t.id === 'a1' ? { ...t, delayMs: 250 } : t));
    const args = run('C:/out.mkv', delayed);
    expect(args.filter(a => a === mka)).toHaveLength(2);
    const joined = args.join(' ');
    expect(joined).toContain('-itsoffset 0.250 -i C:/show.mka');
    expect(joined).toContain('-map 2:a:0? -map 3:a:1? -map 2:a:2?');
  });

  it('reads the first stream of a track saved before tracks had a stream index', () => {
    const args = run('C:/out.mkv', [ext('old', 'audio', undefined, 'flac')]).join(' ');
    expect(args).toContain('-map 2:a:0?');
  });

  it('lays a picture track from the added file over the output from its own stream, sharing the input', () => {
    const burnTracks = tracks.map(t => (t.id === 's1' ? { ...t, burnIn: true } : t));
    const args = run('C:/out.mkv', burnTracks, { burnIn: { kind: 'picture', path: mka, ordinal: 1, delayMs: 0 } });
    expect(valueOf(args, '-filter_complex')).toBe(
      '[2:s:1]scale=1920:1080[vkburnsub];[0:v][vkburnsub]overlay=eof_action=pass:format=auto[vkburn]');
    expect(args.filter(a => a === mka)).toHaveLength(1);
    expect(args).not.toContain('2:s:1?');
  });
});

describe('subtitles burned into the picture', () => {
  const sourceTracks = [
    { type: 'subtitle' as const, index: 2, ordinal: 0, codec: 'subrip', language: 'eng', isDefault: true, forced: false },
    { type: 'subtitle' as const, index: 3, ordinal: 1, codec: 'hdmv_pgs_subtitle', language: 'jpn', isDefault: false, forced: false },
  ];
  const twoSubs = { ...metadata, subtitleStreams: 2 };
  const withRules = (videoArgs: string[]) => ({
    videoArgs,
    subtitleTrackRules: [{ ordinal: 0, enabled: true, burnIn: true }, { ordinal: 1, enabled: true }],
  });
  const textBurn = { kind: 'text' as const, file: 'C:/tmp/VSR_1.vpy.burn.srt', delayMs: 0 };

  it('draws a text track by its bare name, runs the encode\'s -vf after it, and maps the drawn picture', () => {
    const args = build({
      metadata: twoSubs, sourceTracks, burnIn: textBurn,
      ffmpegConfig: withRules(['-c:v', 'libx264', '-vf', 'setparams=color_primaries=bt709']),
    });
    const main = args.slice(0, args.indexOf('C:/out.mp4'));
    expect(valueOf(main, '-filter_complex')).toBe('[0:v]subtitles=filename=VSR_1.vpy.burn.srt,setparams=color_primaries=bt709[vkburn]');
    expect(main).not.toContain('-vf');
    expect(valueOf(main, '-map')).toBe('[vkburn]');
    // The drawn track is not kept as a stream too; the other one is kept
    // where the container holds picture subtitles, and left out of MP4.
    expect(main).not.toContain('1:s:0?');
    expect(main).not.toContain('1:s:1?');
    const mkv = build({
      metadata: twoSubs, sourceTracks, burnIn: textBurn, outputPath: 'C:/out.mkv',
      ffmpegConfig: withRules(['-c:v', 'libx264']),
    }).join(' ');
    expect(mkv).toContain('-map 1:s:1? -c:v libx264');
    expect(mkv).not.toContain('1:s:0?');
    // The preview still reads the pipe.
    expect(args.slice(args.indexOf('C:/out.mp4')).join(' ')).toContain('-map 0:v:0');
  });

  it('moves the picture onto the subtitles\' clock for a segment and a delay', () => {
    const args = build({
      metadata: twoSubs, sourceTracks, burnIn: { ...textBurn, delayMs: 500 },
      audioTrim: { start: 10, duration: 5, exact: true },
      ffmpegConfig: withRules(['-c:v', 'libx264']),
    });
    expect(valueOf(args, '-filter_complex')).toBe(
      '[0:v]setpts=PTS+9.500000/TB,subtitles=filename=VSR_1.vpy.burn.srt,setpts=PTS-9.500000/TB[vkburn]');
  });

  it('lays a picture track from the source over the output, scaled to it', () => {
    const args = build({
      metadata: twoSubs, sourceTracks,
      burnIn: { kind: 'picture', path: 'C:/in.mp4', ordinal: 1, delayMs: 0 },
      ffmpegConfig: { videoArgs: ['-c:v', 'libx264'], subtitleTrackRules: [{ ordinal: 1, enabled: true, burnIn: true }] },
    });
    expect(valueOf(args, '-filter_complex')).toBe(
      '[1:s:1]scale=1920:1080[vkburnsub];[0:v][vkburnsub]overlay=eof_action=pass:format=auto[vkburn]');
  });

  it('draws nothing in a run with no track settings, and keeps its -vf', () => {
    const args = build({ burnIn: textBurn, ffmpegConfig: { videoArgs: ['-c:v', 'libx264', '-vf', 'scale=1280:-2'] } });
    expect(args).not.toContain('-filter_complex');
    expect(valueOf(args, '-vf')).toBe('scale=1280:-2');
  });

  it('joins a timeline\'s drawn text to its audio graph', () => {
    const args = build({
      burnIn: textBurn,
      timelineAudio: { inputArgs: ['-i', 'C:/a.mkv'], filterComplex: '[1:a:0]anull[vkaudio0]', maps: ['[vkaudio0]'], codecArgs: ['-c:a:0', 'aac', '-sn'] },
    });
    expect(valueOf(args, '-filter_complex')).toBe('[1:a:0]anull[vkaudio0];[0:v]subtitles=filename=VSR_1.vpy.burn.srt[vkburn]');
    expect(args.join(' ')).toContain('-map [vkburn] -map [vkaudio0]');
  });
});

describe('subtitles in a container with one text format', () => {
  const sourceTracks = [
    { type: 'subtitle' as const, index: 2, ordinal: 0, codec: 'subrip', language: 'eng', isDefault: true, forced: false },
    { type: 'subtitle' as const, index: 3, ordinal: 1, codec: 'ass', language: 'fre', isDefault: false, forced: false },
    { type: 'subtitle' as const, index: 4, ordinal: 2, codec: 'hdmv_pgs_subtitle', language: 'jpn', isDefault: false, forced: false },
  ];
  const threeSubs = { ...metadata, hasSubtitles: true, subtitleStreams: 3 };

  it('converts the source\'s text tracks to mov_text in MP4 and MOV, and leaves out pictures', () => {
    for (const outputPath of ['C:/out.mp4', 'C:/out.mov']) {
      const args = build({ outputPath, metadata: threeSubs, sourceTracks, previewEnabled: false }).join(' ');
      expect(args).toContain('-map 1:s:0? -map 1:s:1? -c:s:0 mov_text -c:s:1 mov_text');
      expect(args).not.toContain('1:s:2?');
    }
  });

  it('copies every track into MKV, and WebVTT goes into WebM', () => {
    const mkv = build({ outputPath: 'C:/out.mkv', metadata: threeSubs, sourceTracks, previewEnabled: false }).join(' ');
    expect(mkv).toContain('-map 1:s:0? -map 1:s:1? -map 1:s:2? -c:s:0 copy -c:s:1 copy -c:s:2 copy');
    const webm = build({ outputPath: 'C:/out.webm', metadata: threeSubs, sourceTracks, previewEnabled: false }).join(' ');
    expect(webm).toContain('-c:s:0 webvtt -c:s:1 webvtt');
  });

  it('does the same with the panel\'s own track settings, for the video and an added file', () => {
    const ffmpegConfig = {
      videoArgs: ['-c:v', 'libx264'],
      subtitleTrackRules: [{ ordinal: 0, enabled: true }],
      externalTracks: [
        { id: 'x', type: 'subtitle' as const, path: 'C:/signs.ass', enabled: true },
        { id: 'p', type: 'subtitle' as const, path: 'C:/movie.sup', enabled: true },
      ],
    };
    const args = build({ outputPath: 'C:/out.mp4', metadata: threeSubs, sourceTracks, ffmpegConfig, previewEnabled: false });
    expect(args).not.toContain('C:/movie.sup');
    const joined = args.join(' ');
    expect(joined).toContain('-c:s:0 mov_text');
    expect(joined).not.toContain('-c:s:0 copy');
    expect(joined).not.toMatch(/-c:s:\d copy/);
  });
});
