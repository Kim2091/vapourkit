import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./constants', () => ({ PATHS: { CONFIG: '' } }));
vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('./utils', () => ({ getBundledBasePath: () => '' }));
vi.mock('./rocmEnvironment', () => ({ DEFAULT_ROCM_SETTING: 'auto', setRocmSetting: vi.fn() }));

import { DEFAULT_FFMPEG_ARGS } from './configManager';
import {
  DEFAULT_ENCODING,
  encodingForSource,
  encodingFrom,
  migrateLegacyArgs,
  normalizeEncodingSettings,
  resolveEncodingArgs,
  simpleArgsOf,
  simpleWithCodec,
  splitArgs,
  withEncodingMode,
  withSimpleEncoding,
  withoutSourceTrackSettings,
  type EncodingSettings,
} from './encodingSettings';
import { parseFfmpegArgs } from './ffmpegConfig';

const STOCK_ARGS: string = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'include', 'stock-app-config.json'), 'utf8'),
).ffmpegArgs;
/** The stock arguments with the faststart flag, as older installs have them. */
const OLD_STOCK_ARGS = `${DEFAULT_FFMPEG_ARGS} -movflags +faststart`;

describe('stock and default arguments', () => {
  it('parse as simple settings', () => {
    expect(parseFfmpegArgs(STOCK_ARGS).codec).toBe('h264');
    expect(parseFfmpegArgs(DEFAULT_FFMPEG_ARGS).codec).toBe('h264');
  });

  it('are what the default simple settings generate', () => {
    expect(STOCK_ARGS).toBe(DEFAULT_FFMPEG_ARGS);
    expect(resolveEncodingArgs(DEFAULT_ENCODING)).toBe(DEFAULT_FFMPEG_ARGS);
  });
});

describe('migrating an argument string', () => {
  it('opens the old stock string, with its trailing faststart, in simple mode', () => {
    const encoding = migrateLegacyArgs(OLD_STOCK_ARGS);
    expect(encoding.mode).toBe('simple');
    expect(encoding.simple).toEqual({ codec: 'h264', encoder: 'software', preset: 'medium', quality: 18 });
    expect(encoding.customArgs).toBe(OLD_STOCK_ARGS);
  });

  it('opens the default in simple mode, encoding the same arguments', () => {
    const encoding = migrateLegacyArgs(DEFAULT_FFMPEG_ARGS);
    expect(encoding.mode).toBe('simple');
    expect(resolveEncodingArgs(encoding)).toBe(DEFAULT_FFMPEG_ARGS);
  });

  it('keeps the codec of generated hardware arguments', () => {
    const encoding = migrateLegacyArgs('-c:v hevc_nvenc -preset p6 -cq 24 -b:v 0 -vf setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709 -map_metadata 1');
    expect(encoding).toMatchObject({ mode: 'simple', simple: { codec: 'h265', encoder: 'nvidia', preset: 'p6', quality: 24 } });
  });

  it('opens the older generated form, without colour tags, in simple mode', () => {
    expect(migrateLegacyArgs('-c:v libx264 -preset slow -crf 16 -map_metadata 1').simple)
      .toEqual({ codec: 'h264', encoder: 'software', preset: 'slow', quality: 16 });
    expect(migrateLegacyArgs('-c:v libx264 -preset medium -crf 18 -map_metadata 1 -movflags +faststart').mode).toBe('simple');
  });

  it('keeps a user -vf or -map_metadata in advanced mode, with the codec it names', () => {
    for (const args of [
      '-c:v libx265 -preset slow -crf 20 -vf scale=1920:-2 -map_metadata 1',
      '-c:v libx265 -preset slow -crf 20 -map_metadata 0',
    ]) {
      const encoding = migrateLegacyArgs(args);
      expect(encoding.mode).toBe('advanced');
      expect(resolveEncodingArgs(encoding)).toBe(args);
      expect(encoding.simple).toEqual({ codec: 'h265', encoder: 'software', preset: 'slow', quality: 20 });
    }
  });

  it('keeps hand-typed arguments the simple controls cannot show in advanced mode', () => {
    for (const args of [
      '-c:v libx264 -preset medium -crf 18 -crf 20',
      '-c:v libx264 -preset medium -crf 18.5',
      '-c:v libx264 -preset medium -crf 18 -pix_fmt yuv420p10le',
      '-c:v libx264 -preset medium -crf 18 -tune film',
      '-c:v libx264 -profile:v high -crf 18',
      '-c:v libx264 -preset p7 -crf 18',
      '-c:v rawvideo',
    ]) {
      const encoding = migrateLegacyArgs(args);
      expect(encoding.mode, args).toBe('advanced');
      expect(resolveEncodingArgs(encoding)).toBe(args);
    }
  });

  it('takes the advanced simple settings from -c:v rather than H.264 defaults', () => {
    expect(migrateLegacyArgs('-c:v av1_nvenc -cq 30 -rc-lookahead 32').simple)
      .toEqual({ codec: 'av1', encoder: 'nvidia', preset: 'p7', quality: 30 });
    expect(migrateLegacyArgs('-c:v prores_ks -profile:v 3').simple)
      .toMatchObject({ codec: 'prores', encoder: 'software' });
    expect(migrateLegacyArgs('-c:v libvpx-vp9 -crf 30 -b:v 0').simple)
      .toMatchObject({ codec: 'h264', encoder: 'software' });
  });
});

describe('encodingFrom', () => {
  const advanced: EncodingSettings = { ...DEFAULT_ENCODING, mode: 'advanced', customArgs: '-c:v libx264 -crf 18' };

  it('keeps stored settings whose arguments match', () => {
    expect(encodingFrom(advanced, '-c:v libx264 -crf 18')).toEqual(advanced);
    expect(encodingFrom(advanced, undefined)).toEqual(advanced);
  });

  it('migrates a record with only the argument string', () => {
    expect(encodingFrom(undefined, OLD_STOCK_ARGS)?.mode).toBe('simple');
    expect(encodingFrom(undefined, undefined)).toBeNull();
  });

  it('follows a string an older version changed, keeping the other half', () => {
    const simple = encodingFrom(advanced, '-c:v libx265 -preset fast -crf 22');
    expect(simple).toEqual({ mode: 'simple', simple: { codec: 'h265', encoder: 'software', preset: 'fast', quality: 22 }, customArgs: advanced.customArgs });

    // A numeric SVT-AV1 preset from before Essential comes back as the nearest speed.
    const stored: EncodingSettings = { ...DEFAULT_ENCODING, simple: { codec: 'av1', encoder: 'software', preset: '6', quality: 30 } };
    const custom = encodingFrom(stored, '-c:v libx264 -tune film');
    expect(custom).toEqual({ mode: 'advanced', simple: { ...stored.simple, preset: 'fast' }, customArgs: '-c:v libx264 -tune film' });
  });

  it('makes stored settings valid', () => {
    expect(normalizeEncodingSettings({ mode: 'simple', simple: { codec: 'h264', encoder: 'nvidia', preset: 'medium', quality: 0 }, customArgs: 5 }))
      .toEqual({ mode: 'simple', simple: { codec: 'h264', encoder: 'nvidia', preset: 'p7', quality: 1 }, customArgs: '' });
    expect(normalizeEncodingSettings({ mode: 'custom', simple: DEFAULT_ENCODING.simple, customArgs: '' })).toBeNull();
    expect(normalizeEncodingSettings({ mode: 'simple', simple: { codec: 'custom' }, customArgs: '' })).toBeNull();
  });
});

describe('CPU AV1 settings from before SVT-AV1-Essential', () => {
  it('turns a saved numeric preset into the nearest speed', () => {
    for (const [preset, speed] of [['0', 'slower'], ['4', 'slow'], ['5', 'medium'], ['6', 'fast'], ['8', 'faster'], ['12', 'faster']]) {
      const normalized = normalizeEncodingSettings({ mode: 'simple', simple: { codec: 'av1', encoder: 'software', preset, quality: 30 }, customArgs: '' });
      expect(normalized?.simple.preset, preset).toBe(speed);
    }
  });

  it('keeps a quality the old 0-63 scale allowed, on the 1-70 one', () => {
    expect(normalizeEncodingSettings({ mode: 'simple', simple: { codec: 'av1', encoder: 'software', preset: '8', quality: 0 }, customArgs: '' })?.simple.quality).toBe(1);
    expect(normalizeEncodingSettings({ mode: 'simple', simple: { codec: 'av1', encoder: 'software', preset: '8', quality: 63 }, customArgs: '' })?.simple.quality).toBe(63);
    expect(normalizeEncodingSettings({ mode: 'simple', simple: { codec: 'av1', encoder: 'software', preset: 'slow', quality: 27.25 }, customArgs: '' })?.simple.quality).toBe(27.25);
  });

  it('reads an old argument string as simple settings with a speed', () => {
    const old = '-c:v libsvtav1 -preset 6 -crf 25 -vf setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709 -map_metadata 1';
    const encoding = migrateLegacyArgs(old);
    expect(encoding.mode).toBe('simple');
    expect(encoding.simple).toEqual({ codec: 'av1', encoder: 'software', preset: 'fast', quality: 25 });
    expect(resolveEncodingArgs(encoding)).toBe('-c:v libsvtav1 -svtav1-params speed=fast -crf 25 -vf setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709 -map_metadata 1');
  });

  it('follows the old string a stored record was saved with', () => {
    const stored = { mode: 'simple', simple: { codec: 'av1', encoder: 'software', preset: '10', quality: 30 }, customArgs: '' };
    const encoding = encodingFrom(stored, '-c:v libsvtav1 -preset 10 -crf 30 -vf setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709 -map_metadata 1');
    expect(encoding?.mode).toBe('simple');
    expect(encoding?.simple).toMatchObject({ codec: 'av1', encoder: 'software', preset: 'faster', quality: 30 });
  });

  it('keeps hand-typed SVT-AV1 arguments in advanced mode, with the closest speed for the simple controls', () => {
    const typed = '-c:v libsvtav1 -preset 3 -crf 28 -svtav1-params tune=0';
    const encoding = migrateLegacyArgs(typed);
    expect(encoding.mode).toBe('advanced');
    expect(resolveEncodingArgs(encoding)).toBe(typed);
    expect(encoding.simple.preset).toBe('slower');
  });
});

describe('switching modes', () => {
  it('updates the advanced baseline immediately when normal bitrate/audio controls change', () => {
    const simple = { ...DEFAULT_ENCODING.simple, rateControl: 'bitrate' as const, bitrateMbps: 12, audioCodec: 'aac' as const, audioBitrateKbps: 256 };
    const encoding = withSimpleEncoding({ ...DEFAULT_ENCODING, customArgs: '-c:v stale' }, simple);
    expect(encoding.customArgs).toBe(simpleArgsOf(simple));
    expect(encoding.customArgs).toContain('-b:v 12M');
    expect(encoding.customArgs).toContain('-b:a 256k');
  });
  it('regenerates advanced arguments after normal codec changes and retains normal controls', () => {
    // Leaving advanced mode used to regenerate the arguments, and coming back
    // wrote stale stored arguments over the current ones.
    let encoding: EncodingSettings = { ...DEFAULT_ENCODING, mode: 'advanced', customArgs: '-c:v libx264 -crf 18 -tune film' };
    encoding = withEncodingMode(encoding, 'simple');
    encoding = { ...encoding, simple: simpleWithCodec(encoding.simple, 'h265') };
    expect(resolveEncodingArgs(encoding)).toContain('libx265');
    encoding = withEncodingMode(encoding, 'advanced');
    expect(resolveEncodingArgs(encoding)).toBe(simpleArgsOf(encoding.simple));
    encoding = { ...encoding, customArgs: '-c:v libx264 -crf 12' };
    encoding = withEncodingMode(encoding, 'simple');
    expect(encoding.simple.codec).toBe('h265');
    expect(encoding.customArgs).toBe(simpleArgsOf(encoding.simple));
  });

  it('stays advanced when the typed arguments are ones the simple controls could show', () => {
    const encoding: EncodingSettings = { ...DEFAULT_ENCODING, mode: 'advanced', customArgs: '-c:v libx264 -preset slow -crf 20' };
    expect(encoding.mode).toBe('advanced');
    expect(resolveEncodingArgs(encoding)).toBe('-c:v libx264 -preset slow -crf 20');
  });

  it('starts empty advanced arguments from the simple settings', () => {
    const simple = { codec: 'av1', encoder: 'software', preset: '6', quality: 28 } as const;
    const encoding = withEncodingMode({ mode: 'simple', simple, customArgs: '' }, 'advanced');
    expect(encoding.customArgs).toBe(simpleArgsOf(simple));
    expect(withEncodingMode({ mode: 'simple', simple, customArgs: '-c:v x' }, 'advanced').customArgs).toBe(simpleArgsOf(simple));
  });
});

describe('splitArgs', () => {
  it('splits on whitespace', () => {
    expect(splitArgs('  -c:v libx264\t-crf  18 \n')).toEqual(['-c:v', 'libx264', '-crf', '18']);
    expect(splitArgs('')).toEqual([]);
  });

  it('keeps a quoted value with spaces as one argument, without its quotes', () => {
    expect(splitArgs('-metadata "title=My Video" -vf \'scale=1280:-2, unsharp\''))
      .toEqual(['-metadata', 'title=My Video', '-vf', 'scale=1280:-2, unsharp']);
    expect(splitArgs('-metadata title= -empty ""')).toEqual(['-metadata', 'title=', '-empty', '']);
  });

  it('keeps quotes inside an argument for FFmpeg to parse', () => {
    expect(splitArgs("-vf drawtext=text='Hello world':x=10 -crf 18"))
      .toEqual(['-vf', "drawtext=text='Hello world':x=10", '-crf', '18']);
    expect(splitArgs("-vf scale='min(1280,iw)':-2")).toEqual(['-vf', "scale='min(1280,iw)':-2"]);
  });
});

describe('guided encoding controls and track persistence', () => {
  it('uses target bitrate without simultaneously emitting constant quality', () => {
    const args = simpleArgsOf({ ...DEFAULT_ENCODING.simple, encoder: 'nvidia', preset: 'p4', rateControl: 'bitrate', bitrateMbps: 12, maxBitrateMbps: 16 });
    expect(args).toContain('-rc vbr -b:v 12M');
    expect(args).toContain('-maxrate 16M -bufsize 32M');
    expect(args).not.toMatch(/-cq|-crf|-b:v 0/);
  });
  it('resolves novice audio, keyframes, tuning and metadata controls', () => {
    const args = simpleArgsOf({ ...DEFAULT_ENCODING.simple, audioCodec: 'aac', audioBitrateKbps: 256, audioChannels: 2, keyframeInterval: 48, threads: 4, tune: 'film', copyMetadata: false });
    expect(args).toContain('-c:a aac -b:a 256k -ac 2');
    expect(args).toContain('-g 48 -threads:v 4 -tune film');
    expect(args).toContain('-map_metadata -1');
    expect(simpleArgsOf({ ...DEFAULT_ENCODING.simple, audioCodec: 'none' })).toContain('-an');
  });
  it('normalizes new settings and retains explicit remove-all track choices', () => {
    const encoding = normalizeEncodingSettings({ ...DEFAULT_ENCODING, simple: { ...DEFAULT_ENCODING.simple, rateControl: 'bitrate', bitrateMbps: -5, maxBitrateMbps: 0.01, threads: 999, proresProfile: 99 }, audioTracks: [], subtitleTracks: [2, 0, 2] })!;
    expect(encoding.simple).toMatchObject({ bitrateMbps: 0.1, maxBitrateMbps: 0.1, threads: 256, proresProfile: 5 });
    expect(encoding.audioTracks).toEqual([]); expect(encoding.subtitleTracks).toEqual([0, 2]);
    expect(encodingFrom(encoding, resolveEncodingArgs(encoding))?.audioTracks).toEqual([]);
    expect(normalizeEncodingSettings({ ...DEFAULT_ENCODING, audioTracks: ['bad'] })).toBeNull();
  });

  it('normalizes Core Track Studio rules and preserves them across encodingFrom migrations', () => {
    const rich = normalizeEncodingSettings({
      ...DEFAULT_ENCODING,
      audioTrackRules: [{ ordinal: 0, enabled: true, action: 'encode', codec: 'opus', gainDb: 4.26, delayMs: 250, isDefault: true }],
      subtitleTrackRules: [{ ordinal: 0, enabled: true, forced: true, delayMs: -120 }],
      externalTracks: [{ id: 'ext_1', type: 'audio', path: 'C:/audio.mka', enabled: true, action: 'copy' }],
      audioTrackOrder: ['ext:ext_1', 'src:0'],
      subtitleTrackOrder: ['src:0'],
    })!;
    expect(rich.audioTrackRules?.[0]).toMatchObject({ ordinal: 0, codec: 'opus', gainDb: 4.3, delayMs: 250, isDefault: true });
    expect(rich.subtitleTrackRules?.[0]).toMatchObject({ ordinal: 0, forced: true, delayMs: -120 });
    expect(rich.audioTrackOrder).toEqual(['ext:ext_1', 'src:0']);

    const migrated = encodingFrom(rich, '-c:v libx265 -crf 20');
    expect(migrated?.audioTrackRules).toEqual(rich.audioTrackRules);
    expect(migrated?.subtitleTrackRules).toEqual(rich.subtitleTrackRules);
    expect(migrated?.externalTracks).toEqual(rich.externalTracks);
    expect(migrated?.audioTrackOrder).toEqual(rich.audioTrackOrder);
  });
});

describe('track settings belong to one source video', () => {
  const forA: EncodingSettings = {
    ...DEFAULT_ENCODING,
    audioTracks: [0],
    subtitleTracks: [1],
    audioTrackRules: [
      { ordinal: 0, enabled: true, action: 'encode', codec: 'aac', bitrateKbps: 192, channels: 2, loudnessNorm: true, gainDb: 3, delayMs: 120, language: 'jpn', title: 'Commentary', isDefault: true },
      { ordinal: 1, enabled: false, action: 'inherit' },
    ],
    subtitleTrackRules: [{ ordinal: 1, enabled: true, burnIn: true, delayMs: -40, language: 'eng', title: 'Signs', isDefault: true, forced: true }],
    externalTracks: [
      { id: 'a1', type: 'audio', path: '/videos/a.dub.flac', enabled: true, action: 'copy' },
      { id: 's1', type: 'subtitle', path: '/videos/a.en.srt', enabled: true },
    ],
    audioTrackOrder: ['ext:a1', 'src:1', 'src:0'],
    subtitleTrackOrder: ['ext:s1'],
    tracksSource: '/videos/a.mkv',
  };

  it('keeps the track choice and encode settings, and drops added files and per-track metadata', () => {
    expect(withoutSourceTrackSettings(forA)).toEqual({
      ...DEFAULT_ENCODING,
      audioTracks: [0],
      subtitleTracks: [1],
      audioTrackRules: [
        { ordinal: 0, enabled: true, action: 'encode', codec: 'aac', bitrateKbps: 192, channels: 2, loudnessNorm: true },
        { ordinal: 1, enabled: false, action: 'inherit' },
      ],
      subtitleTrackRules: [{ ordinal: 1, enabled: true, burnIn: true }],
      audioTrackOrder: ['src:1', 'src:0'],
    });
  });

  it('leaves settings made for the same video alone', () => {
    expect(encodingForSource(forA, '/videos/a.mkv')).toBe(forA);
    expect(encodingForSource(forA, '/VIDEOS/A.MKV', (x, y) => x.toLowerCase() === y.toLowerCase())).toBe(forA);
  });

  it('strips them for another video, or when no video was recorded, and records the new one', () => {
    const forB = encodingForSource(forA, '/videos/b.mkv');
    expect(forB.externalTracks).toBeUndefined();
    expect(forB.audioTrackRules?.[0].title).toBeUndefined();
    expect(forB.audioTrackRules?.[0].delayMs).toBeUndefined();
    expect(forB.audioTracks).toEqual([0]);
    expect(forB.tracksSource).toBe('/videos/b.mkv');

    const { tracksSource: _unbound, ...legacy } = forA;
    const fromLegacy = encodingForSource(legacy, '/videos/a.mkv');
    expect(fromLegacy.externalTracks).toBeUndefined();
    expect(fromLegacy.tracksSource).toBe('/videos/a.mkv');
  });

  it('keeps the recorded video through the stored form', () => {
    expect(normalizeEncodingSettings(forA)?.tracksSource).toBe('/videos/a.mkv');
    expect(normalizeEncodingSettings({ ...forA, tracksSource: 42 })?.tracksSource).toBeUndefined();
    expect(encodingFrom(forA, '-c:v libx265')?.tracksSource).toBe('/videos/a.mkv');
  });
});
