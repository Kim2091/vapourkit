// src/components/profileMenu.ts - What the profile switcher and the profiles dialog show, apart from React.

import type { SettingsProfile } from '../electron.d';
import { cleanProfileName, MAX_PROFILE_NAME_LENGTH } from '../../electron/settingsProfiles';

export interface SwitcherState {
  /** The switcher's text. */
  label: string;
  /** The profile the settings match, if any. */
  activeId: string | null;
  /** The profile last applied here, when the settings have been changed since: offered for updating. */
  modifiedFrom: SettingsProfile | null;
}

/**
 * The switcher for settings that match active (or none), where lastAppliedId
 * is the profile last applied to what the window shows.
 */
export function switcherState(
  profiles: readonly SettingsProfile[],
  active: SettingsProfile | null,
  lastAppliedId: string | null,
): SwitcherState {
  if (active) return { label: active.name, activeId: active.id, modifiedFrom: null };
  const lastApplied = lastAppliedId ? profiles.find(profile => profile.id === lastAppliedId) ?? null : null;
  if (lastApplied) return { label: `${lastApplied.name} (changed)`, activeId: null, modifiedFrom: lastApplied };
  return { label: profiles.length === 0 ? 'None saved' : 'Custom', activeId: null, modifiedFrom: null };
}

/** Why name cannot be a profile's name (another profile than exceptId has it, say), or null when it can. */
export function profileNameError(name: string, profiles: readonly SettingsProfile[], exceptId?: string): string | null {
  if (!name.trim()) return 'Enter a name.';
  const clean = cleanProfileName(name);
  if (!clean) return `Use at most ${MAX_PROFILE_NAME_LENGTH} characters.`;
  if (profiles.some(profile => profile.id !== exceptId && profile.name.toLowerCase() === clean.toLowerCase())) {
    return `There is already a profile named "${clean}".`;
  }
  return null;
}
