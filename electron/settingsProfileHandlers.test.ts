import * as fs from 'fs-extra';
import * as path from 'path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { dir, handlers, dialogAnswers } = vi.hoisted(() => {
  const nodePath = require('path') as typeof import('path');
  const nodeOs = require('os') as typeof import('os');
  return {
    dir: nodePath.join(nodeOs.tmpdir(), `vk-profiles-test-${process.pid}`),
    handlers: new Map<string, (...args: any[]) => any>(),
    dialogAnswers: { save: null as string | null, open: null as string | null },
  };
});

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: any[]) => any) => handlers.set(channel, fn) },
  dialog: {
    showSaveDialog: async () => (dialogAnswers.save ? { canceled: false, filePath: dialogAnswers.save } : { canceled: true }),
    showOpenDialog: async () => (dialogAnswers.open ? { canceled: false, filePaths: [dialogAnswers.open] } : { canceled: true, filePaths: [] }),
  },
}));
vi.mock('./constants', () => ({ PATHS: { CONFIG: dir } }));
vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { ProfileStore, registerSettingsProfileHandlers } from './settingsProfileHandlers';

const profilesFile = path.join(dir, 'profiles.json');
let store: ProfileStore;
const invoke = (channel: string, ...args: any[]) => handlers.get(channel)!({}, ...args);

const settings = (quality = 20) => ({
  filters: [{ id: 'a', filterType: 'aiModel', enabled: true, preset: 'AI Model', code: '', order: 0, modelPath: '/models/2x-Fast.engine' }],
  encoding: { mode: 'simple', simple: { codec: 'h264', encoder: 'software', preset: 'fast', quality }, customArgs: '' },
  outputFormat: 'mp4',
  processingFormat: 'vs.YUV420P8',
  defaultBackend: 'tensorrt',
  numStreams: 1,
});

describe('profile handlers', () => {
  beforeAll(() => {
    // A store per test, behind handlers registered once.
    const proxy = new Proxy({} as ProfileStore, {
      get: (_target, key) => {
        const value = (store as any)[key];
        return typeof value === 'function' ? value.bind(store) : value;
      },
    });
    registerSettingsProfileHandlers(null, proxy);
  });
  beforeEach(async () => {
    await fs.remove(dir);
    await fs.ensureDir(dir);
    store = new ProfileStore();
    dialogAnswers.save = null;
    dialogAnswers.open = null;
  });
  afterEach(async () => { await fs.remove(dir); });

  it('starts with no profiles when there is no file', async () => {
    expect(await invoke('settings-profiles-get')).toEqual({ profiles: [] });
  });

  it('saves, renames and deletes, and the file follows', async () => {
    const saved = await invoke('settings-profiles-save', { name: ' Fast ', settings: settings() });
    expect(saved).toMatchObject({ success: true, profile: { name: 'Fast' } });
    const id = saved.profile.id;

    let file = await fs.readJson(profilesFile);
    expect(file.version).toBe(1);
    expect(file.profiles.map((p: any) => p.name)).toEqual(['Fast']);

    const renamed = await invoke('settings-profiles-rename', id, 'Quick');
    expect(renamed).toMatchObject({ success: true, profiles: [{ id, name: 'Quick' }] });

    const updated = await invoke('settings-profiles-save', { id, name: 'Quick', settings: settings(28) });
    expect(updated.profiles).toHaveLength(1);
    expect(updated.profile.settings.encoding.simple.quality).toBe(28);
    expect(updated.profile.createdAt).toBe(saved.profile.createdAt);

    expect(await invoke('settings-profiles-delete', id)).toEqual({ success: true, profiles: [] });
    file = await fs.readJson(profilesFile);
    expect(file.profiles).toEqual([]);
  });

  it('refuses a second profile with the same name, and invalid settings, without saving', async () => {
    await invoke('settings-profiles-save', { name: 'Fast', settings: settings() });
    expect(await invoke('settings-profiles-save', { name: 'fast', settings: settings() }))
      .toEqual({ success: false, error: 'There is already a profile named "fast".' });
    expect(await invoke('settings-profiles-save', { name: 'Odd', settings: { ...settings(), defaultBackend: 'cuda' } }))
      .toMatchObject({ success: false, error: expect.stringContaining('backend') });
    expect((await fs.readJson(profilesFile)).profiles).toHaveLength(1);
  });

  it('rejects arguments the contract does not allow', async () => {
    await expect(invoke('settings-profiles-save', { settings: settings() })).rejects.toThrow(/Invalid arguments/);
  });

  it('keeps entries it cannot read in the file, and says so', async () => {
    const broken = { name: 'Broken', settings: { filters: 'nope' } };
    await fs.writeJson(profilesFile, { version: 1, profiles: [broken] });
    const listed = await invoke('settings-profiles-get');
    expect(listed.profiles).toEqual([]);
    expect(listed.notice).toContain('could not be read');
    await invoke('settings-profiles-save', { name: 'Fast', settings: settings() });
    expect((await fs.readJson(profilesFile)).profiles).toEqual([expect.objectContaining({ name: 'Fast' }), broken]);
  });

  it('never writes over a file from a newer version', async () => {
    const newer = { version: 99, profiles: [{ id: 'p', name: 'Future', settings: settings() }], extra: 'kept' };
    await fs.writeJson(profilesFile, newer);
    const listed = await invoke('settings-profiles-get');
    expect(listed.profiles.map((p: any) => p.name)).toEqual(['Future']);
    expect(listed.notice).toContain('newer Vapourkit');
    expect(await invoke('settings-profiles-save', { name: 'Fast', settings: settings() })).toMatchObject({ success: false });
    expect(await fs.readJson(profilesFile)).toEqual(newer);
  });

  it('moves a damaged file aside and starts over', async () => {
    await fs.writeFile(profilesFile, '{"version": 1, "profiles": [');
    const listed = await invoke('settings-profiles-get');
    expect(listed.profiles).toEqual([]);
    expect(listed.notice).toContain('moved to');
    const kept = (await fs.readdir(dir)).filter(name => name.startsWith('profiles.unreadable-'));
    expect(kept).toHaveLength(1);
  });

  it('serializes changes made at once', async () => {
    await Promise.all(['A', 'B', 'C', 'D'].map(name => invoke('settings-profiles-save', { name, settings: settings() })));
    expect((await fs.readJson(profilesFile)).profiles.map((p: any) => p.name).sort()).toEqual(['A', 'B', 'C', 'D']);
  });

  it('exports to a .vkprofile file and imports it back under a free name', async () => {
    const saved = await invoke('settings-profiles-save', { name: 'Fast', settings: settings() });
    dialogAnswers.save = path.join(dir, 'Fast.vkprofile');
    expect(await invoke('settings-profiles-export', saved.profile)).toEqual({ success: true, path: dialogAnswers.save });
    const written = await fs.readJson(dialogAnswers.save);
    expect(written).toMatchObject({ kind: 'vapourkit-profile', version: 1, profile: { name: 'Fast' } });

    dialogAnswers.open = dialogAnswers.save;
    const imported = await invoke('settings-profiles-import');
    expect(imported).toMatchObject({ success: true, profile: { name: 'Fast (2)' } });
    expect(imported.profile.id).not.toBe(saved.profile.id);
    expect(imported.profiles).toHaveLength(2);
  });

  it('reports a cancelled dialog as cancelled, and a file that is not a profile as an error', async () => {
    expect(await invoke('settings-profiles-import')).toMatchObject({ success: false, cancelled: true });
    dialogAnswers.open = path.join(dir, 'other.json');
    await fs.writeJson(dialogAnswers.open, { workflow: {} });
    expect(await invoke('settings-profiles-import')).toEqual({ success: false, error: 'This is not a Vapourkit profile file.' });
    await fs.writeFile(dialogAnswers.open, 'not json');
    expect(await invoke('settings-profiles-import')).toEqual({ success: false, error: 'This is not a Vapourkit profile file.' });
  });
});
