// electron/settingsProfileHandlers.ts - The saved profiles (settingsProfiles.ts): profiles.json and .vkprofile files.

import * as path from 'path';
import * as fs from 'fs-extra';
import { BrowserWindow, dialog } from 'electron';
import { logger } from './logger';
import { PATHS } from './constants';
import { JsonFileWriter, readJsonOrSetAside } from './jsonFile';
import { handleContract } from './ipc/handle';
import type { ProfilesSnapshot } from './ipc/contract';
import {
  checkProfile,
  checkProfileSettings,
  cleanProfileName,
  MAX_PROFILES,
  newProfileId,
  PROFILE_FILE_EXTENSION,
  profileFileName,
  profileFileOf,
  profileFromFile,
  profilesFileOf,
  readProfilesFile,
  uniqueProfileName,
  type SettingsProfile,
} from './settingsProfiles';
import { stripBom } from './textFile';

const PROFILES_FILE = 'profiles.json';
const MAX_PROFILE_FILE_BYTES = 4 * 1024 * 1024;

const profilesPath = () => path.join(PATHS.CONFIG, PROFILES_FILE);

interface StoreState {
  profiles: SettingsProfile[];
  /** Entries that failed validation, written back as they were so nothing is lost. */
  unreadable: unknown[];
  /** Shown once, with the list: why some profiles are missing, or why changes cannot be saved. */
  notice?: string;
}

/**
 * profiles.json, read once and then kept in memory. Every change goes
 * through one queue, so two edits in quick succession cannot read the same
 * list and write over each other.
 */
export class ProfileStore {
  private state: StoreState | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly writer: JsonFileWriter;

  constructor(private readonly file: () => string = profilesPath) {
    this.writer = new JsonFileWriter(file);
  }

  private async load(): Promise<StoreState> {
    if (this.state) return this.state;
    const read = await readJsonOrSetAside<unknown>(this.file());
    switch (read.kind) {
      case 'missing':
        this.state = { profiles: [], unreadable: [] };
        break;
      case 'ok': {
        const parsed = readProfilesFile(read.value);
        if (!parsed) {
          this.writer.block('profiles.json holds something other than profiles');
          this.state = { profiles: [], unreadable: [], notice: 'profiles.json could not be read, so profile changes are not being saved. Move it out of the config folder to start over.' };
          break;
        }
        for (const problem of parsed.problems) logger.warn(`Profile skipped: ${problem}`);
        let notice: string | undefined;
        if (parsed.newer) {
          this.writer.block('profiles.json was written by a newer Vapourkit');
          notice = 'Your profiles were saved by a newer Vapourkit. They can be used, but changes are not saved.';
        } else if (parsed.problems.length > 0) {
          notice = `${parsed.problems.length} profile(s) could not be read and are hidden: ${parsed.problems.join('; ')}`;
        }
        this.state = { profiles: parsed.profiles, unreadable: parsed.unreadable, notice };
        break;
      }
      case 'corrupt':
        if (!read.setAsideTo) this.writer.block('profiles.json could not be read or moved aside');
        this.state = {
          profiles: [],
          unreadable: [],
          notice: read.setAsideTo
            ? `profiles.json was damaged and has been moved to ${read.setAsideTo}.`
            : 'profiles.json is damaged, so profile changes are not being saved.',
        };
        logger.error('Profiles file was not valid JSON:', read.error);
        break;
      case 'unreadable':
        this.writer.block('profiles.json could not be read');
        this.state = { profiles: [], unreadable: [], notice: 'profiles.json could not be read, so profile changes are not being saved.' };
        logger.error('Error reading profiles:', read.error);
        break;
    }
    return this.state!;
  }

  private snapshot(state: StoreState): ProfilesSnapshot {
    return { profiles: state.profiles, ...(state.notice ? { notice: state.notice } : {}) };
  }

  /** Runs change on the current list and saves what it returns; nothing changes if it throws or the save fails. */
  private change<T>(change: (profiles: SettingsProfile[]) => { profiles: SettingsProfile[]; result: T }): Promise<T> {
    const run = this.queue.then(async () => {
      const state = await this.load();
      const { profiles, result } = change(state.profiles);
      await this.writer.write(profilesFileOf(profiles, state.unreadable));
      state.profiles = profiles;
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  list(): Promise<ProfilesSnapshot> {
    const run = this.queue.then(async () => this.snapshot(await this.load()));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Saves profile: a new one when its id is not in the list, else in place of the one with that id. */
  save(input: { id?: string; name: unknown; settings: unknown }): Promise<SettingsProfile> {
    return this.change(profiles => {
      const name = cleanProfileName(input.name);
      if (!name) throw new Error('Give the profile a name.');
      const settings = checkProfileSettings(input.settings);
      if (!settings.ok) throw new Error(`The profile could not be saved: ${settings.error}.`);
      const existing = input.id ? profiles.find(profile => profile.id === input.id) : undefined;
      if (profiles.some(profile => profile.id !== existing?.id && profile.name.toLowerCase() === name.toLowerCase())) {
        throw new Error(`There is already a profile named "${name}".`);
      }
      const now = new Date().toISOString();
      if (existing) {
        const profile: SettingsProfile = { ...existing, name, settings: settings.value, updatedAt: now };
        return { profiles: profiles.map(p => (p.id === existing.id ? profile : p)), result: profile };
      }
      if (profiles.length >= MAX_PROFILES) throw new Error(`There can be at most ${MAX_PROFILES} profiles.`);
      const profile: SettingsProfile = { id: newProfileId(), name, createdAt: now, updatedAt: now, settings: settings.value };
      return { profiles: [...profiles, profile], result: profile };
    });
  }

  rename(id: string, newName: string): Promise<SettingsProfile> {
    return this.change(profiles => {
      const existing = profiles.find(profile => profile.id === id);
      if (!existing) throw new Error('That profile no longer exists.');
      const name = cleanProfileName(newName);
      if (!name) throw new Error('Give the profile a name.');
      if (profiles.some(profile => profile.id !== id && profile.name.toLowerCase() === name.toLowerCase())) {
        throw new Error(`There is already a profile named "${name}".`);
      }
      const profile = { ...existing, name, updatedAt: new Date().toISOString() };
      return { profiles: profiles.map(p => (p.id === id ? profile : p)), result: profile };
    });
  }

  remove(id: string): Promise<void> {
    return this.change(profiles => {
      if (!profiles.some(profile => profile.id === id)) throw new Error('That profile no longer exists.');
      return { profiles: profiles.filter(profile => profile.id !== id), result: undefined };
    });
  }

  /** Adds an imported profile, renamed if its name is taken. */
  add(imported: SettingsProfile): Promise<SettingsProfile> {
    return this.change(profiles => {
      if (profiles.length >= MAX_PROFILES) throw new Error(`There can be at most ${MAX_PROFILES} profiles.`);
      const profile = { ...imported, id: newProfileId(), name: uniqueProfileName(imported.name, profiles) };
      return { profiles: [...profiles, profile], result: profile };
    });
  }
}

const failure = (error: unknown) => ({ success: false as const, error: error instanceof Error ? error.message : String(error) });

export function registerSettingsProfileHandlers(mainWindow: BrowserWindow | null, store = new ProfileStore()) {
  handleContract('getSettingsProfiles', () => store.list());

  handleContract('saveSettingsProfile', async ([input]) => {
    try {
      const profile = await store.save(input);
      logger.info(`Saved profile "${profile.name}"`);
      return { success: true as const, profile, ...(await store.list()) };
    } catch (error) {
      return failure(error);
    }
  });

  handleContract('renameSettingsProfile', async ([id, name]) => {
    try {
      const profile = await store.rename(id, name);
      return { success: true as const, profile, ...(await store.list()) };
    } catch (error) {
      return failure(error);
    }
  });

  handleContract('deleteSettingsProfile', async ([id]) => {
    try {
      await store.remove(id);
      return { success: true as const, ...(await store.list()) };
    } catch (error) {
      return failure(error);
    }
  });

  // The renderer hands over the profile as it should be shared (model paths
  // made portable); it is checked like any stored one before it is written.
  handleContract('exportSettingsProfile', async ([exported]) => {
    const checked = checkProfile(exported);
    if (!checked.ok) return failure(`The profile could not be exported: ${checked.error}.`);
    const options = {
      title: 'Export profile',
      defaultPath: profileFileName(checked.value.name),
      filters: [{ name: 'Vapourkit Profile', extensions: [PROFILE_FILE_EXTENSION] }],
    };
    const result = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return { success: false as const, error: 'Cancelled', cancelled: true };
    try {
      await fs.writeJson(result.filePath, profileFileOf(checked.value), { spaces: 2 });
      logger.info(`Exported profile "${checked.value.name}" to ${result.filePath}`);
      return { success: true as const, path: result.filePath };
    } catch (error) {
      return failure(error);
    }
  });

  handleContract('importSettingsProfile', async () => {
    const options = {
      title: 'Import profile',
      properties: ['openFile' as const],
      filters: [
        { name: 'Vapourkit Profile', extensions: [PROFILE_FILE_EXTENSION] },
        { name: 'All Files', extensions: ['*'] },
      ],
    };
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
    const filePath = result.canceled ? undefined : result.filePaths[0];
    if (!filePath) return { success: false as const, error: 'Cancelled', cancelled: true };
    try {
      const stats = await fs.stat(filePath);
      if (!stats.isFile()) return failure('That is not a file.');
      if (stats.size > MAX_PROFILE_FILE_BYTES) return failure('That file is too large to be a profile.');
      let parsed: unknown;
      try {
        parsed = JSON.parse(stripBom(await fs.readFile(filePath, 'utf-8')));
      } catch {
        return failure('This is not a Vapourkit profile file.');
      }
      const checked = profileFromFile(parsed);
      if (!checked.ok) return failure(checked.error);
      const profile = await store.add(checked.value);
      logger.info(`Imported profile "${profile.name}" from ${filePath}`);
      return { success: true as const, profile, ...(await store.list()) };
    } catch (error) {
      return failure(error);
    }
  });
}
