// electron/settingsProfiles.ts - Profiles: named sets of the settings that decide how a video comes out.
//
// A profile is the chain (models and filters with their settings), the video
// encoding (codec, encoder, preset, quality, audio codec), the container, the
// processing format, and the inference backend and stream count. That is what
// "Fast" and "Max quality" differ in. What belongs to one video is left out:
// the trim, everything set per track (which tracks to keep, their order, their
// per-track encoding, added track files), and the colorimetry overrides, which
// describe a source rather than a quality.
//
// Stored in profiles.json beside app-config.json, and exported as .vkprofile
// files. Both carry a version; whatever reads either goes through
// normalizeProfile, so a hand-edited or older file is made valid or refused
// entry by entry rather than handed to a render.
//
// Pure: imported by main and by the renderer.

import { normalizeEncodingSettings, type EncodingSettings } from './encodingSettings';
import { isBackendId, type BackendId } from './providers/descriptors';

/** The version of profiles.json and of .vkprofile files this build writes. */
export const PROFILE_FORMAT_VERSION = 1;
/** What an exported profile file says it is. */
export const PROFILE_FILE_KIND = 'vapourkit-profile';
export const PROFILE_FILE_EXTENSION = 'vkprofile';

export const MAX_PROFILE_NAME_LENGTH = 60;
export const MAX_PROFILES = 200;
const MAX_PROFILE_STEPS = 200;

/**
 * A chain step as a profile keeps it. The renderer's Filter; main checks only
 * what it needs to (an id, a type, an on/off flag) and stores the rest as it came.
 */
export interface ProfileStep {
  id: string;
  filterType: 'aiModel' | 'custom' | 'videoSource';
  enabled: boolean;
  [field: string]: unknown;
}

/**
 * Encoding settings without the per-track fields, which are numbered by one
 * source's tracks and mean something else for the next video.
 */
export type ProfileEncoding = Pick<EncodingSettings, 'mode' | 'simple' | 'customArgs'>;

export interface ProfileSettings<Step extends object = ProfileStep> {
  filters: Step[];
  encoding: ProfileEncoding;
  /** The container: mkv, mp4, mov... */
  outputFormat: string;
  /** The VapourSynth format the chain hands the encoder, e.g. vs.YUV420P10. */
  processingFormat: string;
  defaultBackend: BackendId;
  numStreams: number;
}

export interface SettingsProfile<Step extends object = ProfileStep> {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  settings: ProfileSettings<Step>;
}

/** profiles.json. */
export interface ProfilesFile {
  version: number;
  profiles: unknown[];
}

/** A .vkprofile file. */
export interface ProfileFileDocument {
  kind: typeof PROFILE_FILE_KIND;
  version: number;
  profile: SettingsProfile;
}

export type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

const STEP_TYPES = new Set(['aiModel', 'custom', 'videoSource']);
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,100}$/;
/** Ends up in the generated script, so it has to be a plain vs.FORMAT name. */
const PROCESSING_FORMAT = /^vs\.[A-Za-z0-9_]+$/;
const OUTPUT_FORMAT = /^[a-z0-9]{2,8}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A profile name with surrounding and repeated whitespace removed, or null when nothing usable is left. */
export function cleanProfileName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // Control characters would turn up in file names and menus.
  const name = value.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if (!name || name.length > MAX_PROFILE_NAME_LENGTH) return null;
  return name;
}

/** The encoding a profile keeps: everything but the per-track fields. */
export function profileEncodingOf(encoding: ProfileEncoding): ProfileEncoding {
  return { mode: encoding.mode, simple: encoding.simple, customArgs: encoding.customArgs };
}

/** A profile's encoding laid over current: its codec, quality and audio codec, with current's track settings kept. */
export function withProfileEncoding(current: EncodingSettings, profile: ProfileEncoding): EncodingSettings {
  return { ...current, ...profileEncodingOf(profile) };
}

function checkStep(value: unknown, index: number): Checked<ProfileStep> {
  if (!isObject(value)) return { ok: false, error: `step ${index + 1} is not an object` };
  if (typeof value.id !== 'string' || !value.id) return { ok: false, error: `step ${index + 1} has no id` };
  if (!STEP_TYPES.has(value.filterType as string)) return { ok: false, error: `step ${index + 1} has an unknown type` };
  if (value.code !== undefined && typeof value.code !== 'string') return { ok: false, error: `step ${index + 1} has code that is not text` };
  return {
    ok: true,
    value: { ...value, id: value.id, filterType: value.filterType as ProfileStep['filterType'], enabled: value.enabled !== false },
  };
}

/** A profile's settings made valid, or why they cannot be. */
export function checkProfileSettings(value: unknown): Checked<ProfileSettings> {
  if (!isObject(value)) return { ok: false, error: 'it has no settings' };
  if (!Array.isArray(value.filters)) return { ok: false, error: 'it has no filter chain' };
  if (value.filters.length > MAX_PROFILE_STEPS) return { ok: false, error: `its chain has more than ${MAX_PROFILE_STEPS} steps` };
  const filters: ProfileStep[] = [];
  for (const [index, step] of value.filters.entries()) {
    const checked = checkStep(step, index);
    if (!checked.ok) return checked;
    filters.push(checked.value);
  }
  const encoding = normalizeEncodingSettings(value.encoding);
  if (!encoding) return { ok: false, error: 'its encoding settings are not valid' };
  const outputFormat = typeof value.outputFormat === 'string' ? value.outputFormat.toLowerCase() : '';
  if (!OUTPUT_FORMAT.test(outputFormat)) return { ok: false, error: 'its container is not valid' };
  const processingFormat = value.processingFormat;
  if (typeof processingFormat !== 'string' || !PROCESSING_FORMAT.test(processingFormat)) {
    return { ok: false, error: 'its processing format is not valid' };
  }
  if (!isBackendId(value.defaultBackend)) return { ok: false, error: 'its inference backend is not known' };
  const numStreams = value.numStreams;
  if (typeof numStreams !== 'number' || !Number.isInteger(numStreams) || numStreams < 1 || numStreams > 64) {
    return { ok: false, error: 'its stream count is not valid' };
  }
  return {
    ok: true,
    value: {
      filters,
      encoding: profileEncodingOf(encoding),
      outputFormat,
      processingFormat,
      defaultBackend: value.defaultBackend,
      numStreams,
    },
  };
}

/** A stored or imported profile made valid, or why it cannot be. A missing id or date is filled in. */
export function checkProfile(value: unknown, makeId: () => string = newProfileId, now: () => string = () => new Date().toISOString()): Checked<SettingsProfile> {
  if (!isObject(value)) return { ok: false, error: 'not a profile' };
  const name = cleanProfileName(value.name);
  if (!name) return { ok: false, error: `the name is missing or longer than ${MAX_PROFILE_NAME_LENGTH} characters` };
  const settings = checkProfileSettings(value.settings);
  if (!settings.ok) return { ok: false, error: `"${name}": ${settings.error}` };
  const id = typeof value.id === 'string' && ID_PATTERN.test(value.id) ? value.id : makeId();
  const date = (field: unknown) => (typeof field === 'string' && !Number.isNaN(Date.parse(field)) ? field : now());
  const createdAt = date(value.createdAt);
  return {
    ok: true,
    value: { id, name, createdAt, updatedAt: typeof value.updatedAt === 'string' ? date(value.updatedAt) : createdAt, settings: settings.value },
  };
}

export function newProfileId(): string {
  return `profile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface ReadProfiles {
  profiles: SettingsProfile[];
  /** Entries that could not be read: kept in the file as they were, never shown. */
  unreadable: unknown[];
  /** Why each unreadable entry was left out. */
  problems: string[];
  /** The file is from a newer Vapourkit: readable as far as it goes, never written over. */
  newer: boolean;
}

/** What profiles.json holds. Anything but a profiles file reads as empty. */
export function readProfilesFile(value: unknown): ReadProfiles | null {
  if (!isObject(value) || !Array.isArray(value.profiles)) return null;
  const version = typeof value.version === 'number' ? value.version : 1;
  const result: ReadProfiles = { profiles: [], unreadable: [], problems: [], newer: version > PROFILE_FORMAT_VERSION };
  const ids = new Set<string>();
  for (const entry of value.profiles) {
    const checked = checkProfile(entry);
    if (!checked.ok) {
      result.unreadable.push(entry);
      result.problems.push(checked.error);
      continue;
    }
    // Two entries with one id would make every later edit ambiguous.
    const profile = ids.has(checked.value.id) ? { ...checked.value, id: newProfileId() } : checked.value;
    ids.add(profile.id);
    result.profiles.push(profile);
  }
  return result;
}

export function profilesFileOf(profiles: SettingsProfile[], unreadable: unknown[] = []): ProfilesFile {
  return { version: PROFILE_FORMAT_VERSION, profiles: [...profiles, ...unreadable] };
}

/** The .vkprofile document for profile. */
export function profileFileOf(profile: SettingsProfile): ProfileFileDocument {
  return { kind: PROFILE_FILE_KIND, version: PROFILE_FORMAT_VERSION, profile };
}

/** The profile in a .vkprofile file's parsed JSON, made valid, with a new id. */
export function profileFromFile(value: unknown): Checked<SettingsProfile> {
  if (!isObject(value) || value.kind !== PROFILE_FILE_KIND) return { ok: false, error: 'This is not a Vapourkit profile file.' };
  if (typeof value.version !== 'number' || value.version > PROFILE_FORMAT_VERSION) {
    return { ok: false, error: 'This profile was saved by a newer Vapourkit. Update Vapourkit to import it.' };
  }
  const checked = checkProfile(isObject(value.profile) ? { ...value.profile, id: undefined } : value.profile);
  return checked.ok ? checked : { ok: false, error: `The profile could not be read: ${checked.error}.` };
}

/** name, or name (2), name (3)... whichever no other profile has. Compared without case. */
export function uniqueProfileName(name: string, profiles: readonly { id: string; name: string }[], exceptId?: string): string {
  const taken = new Set(profiles.filter(profile => profile.id !== exceptId).map(profile => profile.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`;
    const candidate = `${name.slice(0, MAX_PROFILE_NAME_LENGTH - suffix.length)}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** A name for a file: what Windows and Linux both accept. */
export function profileFileName(name: string): string {
  const safe = name.replace(/[<>:"/\\|?*]/g, '_').replace(/[. ]+$/, '');
  return `${safe || 'profile'}.${PROFILE_FILE_EXTENSION}`;
}
