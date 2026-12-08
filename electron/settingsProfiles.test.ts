import { describe, expect, it } from 'vitest';
import {
  checkProfile,
  checkProfileSettings,
  cleanProfileName,
  PROFILE_FORMAT_VERSION,
  profileFileName,
  profileFileOf,
  profileFromFile,
  profilesFileOf,
  readProfilesFile,
  uniqueProfileName,
  withProfileEncoding,
  type ProfileSettings,
} from './settingsProfiles';
import { DEFAULT_ENCODING, type EncodingSettings } from './encodingSettings';

const settings = (overrides: Partial<ProfileSettings> = {}): ProfileSettings => ({
  filters: [
    { id: 'a', filterType: 'aiModel', enabled: true, preset: 'AI Model', code: '', order: 0, modelPath: '/models/2x-Fast.onnx' },
    { id: 'b', filterType: 'custom', enabled: false, preset: 'Sharpen', code: 'clip = clip', order: 1, parameters: { amount: 0.5 } },
  ],
  encoding: { mode: 'simple', simple: { codec: 'h265', encoder: 'software', preset: 'slow', quality: 20 }, customArgs: '' },
  outputFormat: 'mkv',
  processingFormat: 'vs.YUV420P10',
  defaultBackend: 'tensorrt',
  numStreams: 2,
  ...overrides,
});

const profile = (overrides: Record<string, unknown> = {}) => ({
  id: 'profile-1',
  name: 'Fast',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  settings: settings(),
  ...overrides,
});

describe('cleanProfileName', () => {
  it('trims and collapses whitespace and drops control characters', () => {
    expect(cleanProfileName('  Max \t quality\u0007 ')).toBe('Max quality');
  });

  it('refuses empty, non-text and over-long names', () => {
    expect(cleanProfileName('   ')).toBeNull();
    expect(cleanProfileName(42)).toBeNull();
    expect(cleanProfileName('x'.repeat(61))).toBeNull();
  });
});

describe('checkProfileSettings', () => {
  it('keeps a valid chain as it came, apart from making enabled a boolean', () => {
    const checked = checkProfileSettings(settings());
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.value.filters[1]).toMatchObject({ id: 'b', enabled: false, parameters: { amount: 0.5 } });
    expect(checked.value.encoding.simple).toMatchObject({ codec: 'h265', preset: 'slow', quality: 20 });
  });

  it('leaves the per-track encoding fields out', () => {
    const encoding: EncodingSettings = {
      ...DEFAULT_ENCODING,
      audioTracks: [0],
      subtitleTracks: [],
      audioTrackRules: [{ ordinal: 0, enabled: true, action: 'copy' }],
      audioTrackOrder: ['src:0'],
    };
    const checked = checkProfileSettings({ ...settings(), encoding });
    expect(checked.ok && Object.keys(checked.value.encoding).sort()).toEqual(['customArgs', 'mode', 'simple']);
  });

  it.each([
    ['a step without an id', { filters: [{ filterType: 'custom', enabled: true, code: '' }] }, 'no id'],
    ['an unknown step type', { filters: [{ id: 'x', filterType: 'shell', enabled: true }] }, 'unknown type'],
    ['broken encoding', { encoding: { mode: 'fast' } }, 'encoding'],
    ['a processing format that is not a vs. name', { processingFormat: 'vs.YUV420P8; import os' }, 'processing format'],
    ['an unknown backend', { defaultBackend: 'cuda' }, 'backend'],
    ['a stream count of zero', { numStreams: 0 }, 'stream count'],
    ['a container with a path in it', { outputFormat: '../mkv' }, 'container'],
  ])('refuses %s', (_label, change, error) => {
    const checked = checkProfileSettings({ ...settings(), ...change });
    expect(checked.ok).toBe(false);
    expect(!checked.ok && checked.error).toContain(error);
  });

  it('makes a simple encoding valid rather than refusing it', () => {
    const checked = checkProfileSettings({ ...settings(), encoding: { mode: 'simple', simple: { codec: 'h264', encoder: 'software', preset: 'warp', quality: 999 }, customArgs: '' } });
    expect(checked.ok && checked.value.encoding.simple.preset).toBe('medium');
    expect(checked.ok && checked.value.encoding.simple.quality).toBeLessThanOrEqual(51);
  });
});

describe('checkProfile', () => {
  it('fills in a missing id and dates', () => {
    const checked = checkProfile({ name: 'New', settings: settings() }, () => 'made', () => '2026-03-03T00:00:00.000Z');
    expect(checked).toMatchObject({ ok: true, value: { id: 'made', createdAt: '2026-03-03T00:00:00.000Z', updatedAt: '2026-03-03T00:00:00.000Z' } });
  });

  it('names the profile in what is wrong with its settings', () => {
    const checked = checkProfile(profile({ settings: { ...settings(), numStreams: 'two' } }));
    expect(!checked.ok && checked.error).toBe('"Fast": its stream count is not valid');
  });
});

describe('readProfilesFile', () => {
  it('reads valid profiles and keeps the unreadable entries for writing back', () => {
    const broken = { name: 'Broken', settings: { filters: 'no' } };
    const read = readProfilesFile({ version: 1, profiles: [profile(), broken] });
    expect(read?.profiles.map(p => p.name)).toEqual(['Fast']);
    expect(read?.unreadable).toEqual([broken]);
    expect(read?.problems).toHaveLength(1);
    expect(read?.newer).toBe(false);
    expect(profilesFileOf(read!.profiles, read!.unreadable).profiles).toHaveLength(2);
  });

  it('gives a repeated id a new one, so edits cannot hit two profiles', () => {
    const read = readProfilesFile({ version: 1, profiles: [profile(), profile({ name: 'Copy' })] });
    expect(new Set(read?.profiles.map(p => p.id)).size).toBe(2);
  });

  it('marks a file from a newer version, and reads what it can of it', () => {
    const read = readProfilesFile({ version: PROFILE_FORMAT_VERSION + 1, profiles: [profile()] });
    expect(read?.newer).toBe(true);
    expect(read?.profiles).toHaveLength(1);
  });

  it('is null for anything but a profiles file', () => {
    expect(readProfilesFile([profile()])).toBeNull();
    expect(readProfilesFile({ version: 1 })).toBeNull();
  });
});

describe('profile files', () => {
  it('round-trips a profile, with a new id on the way in', () => {
    const stored = checkProfile(profile());
    if (!stored.ok) throw new Error(stored.error);
    const read = profileFromFile(JSON.parse(JSON.stringify(profileFileOf(stored.value))));
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.id).not.toBe('profile-1');
    expect(read.value.name).toBe('Fast');
    expect(read.value.settings).toEqual(settings());
  });

  it('refuses other JSON, newer files and broken profiles with a message for the user', () => {
    expect(profileFromFile({ name: 'x' })).toMatchObject({ ok: false, error: expect.stringContaining('not a Vapourkit profile') });
    expect(profileFromFile({ kind: 'vapourkit-profile', version: PROFILE_FORMAT_VERSION + 1, profile: profile() }))
      .toMatchObject({ ok: false, error: expect.stringContaining('newer Vapourkit') });
    expect(profileFromFile({ kind: 'vapourkit-profile', version: 1, profile: { name: 'x' } }))
      .toMatchObject({ ok: false, error: expect.stringContaining('could not be read') });
  });
});

describe('uniqueProfileName', () => {
  const taken = [{ id: '1', name: 'Fast' }, { id: '2', name: 'fast (2)' }];

  it('numbers a taken name, ignoring case', () => {
    expect(uniqueProfileName('FAST', taken)).toBe('FAST (3)');
    expect(uniqueProfileName('Slow', taken)).toBe('Slow');
  });

  it('lets a profile keep its own name', () => {
    expect(uniqueProfileName('Fast', taken, '1')).toBe('Fast');
  });

  it('stays within the length limit', () => {
    expect(uniqueProfileName('x'.repeat(60), [{ id: '1', name: 'x'.repeat(60) }])).toHaveLength(60);
  });
});

describe('profileFileName', () => {
  it('replaces characters file systems refuse', () => {
    expect(profileFileName('Anime: 4K/HDR?')).toBe('Anime_ 4K_HDR_.vkprofile');
    expect(profileFileName('...')).toBe('profile.vkprofile');
  });
});

describe('withProfileEncoding', () => {
  it('takes the codec settings from the profile and keeps the track settings', () => {
    const current: EncodingSettings = { ...DEFAULT_ENCODING, audioTracks: [1], subtitleTracks: [], audioTrackRules: [{ ordinal: 1, enabled: true, action: 'encode', codec: 'aac' }] };
    const next = withProfileEncoding(current, settings().encoding);
    expect(next.simple.codec).toBe('h265');
    expect(next.audioTracks).toEqual([1]);
    expect(next.subtitleTracks).toEqual([]);
    expect(next.audioTrackRules).toEqual(current.audioTrackRules);
  });
});
