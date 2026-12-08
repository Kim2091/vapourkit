// src/hooks/useSettingsProfiles.ts - The saved profiles, as main keeps them (electron/settingsProfileHandlers.ts).

import { useCallback, useEffect, useState } from 'react';
import type { ProfileSettings, ProfilesSnapshot, SettingsProfile } from '../electron.d';
import { getErrorMessage } from '../types/errors';
import { notify } from '../utils/notifications';
import { portableProfile } from '../utils/settingsProfiles';

export interface SettingsProfilesApi {
  profiles: SettingsProfile[];
  /** Why some profiles are hidden or changes are not being saved; null when all is well. */
  notice: string | null;
  /** Saves a new profile, or replaces the settings (and name) of the one with id. The saved profile, or null. */
  saveProfile: (name: string, settings: ProfileSettings, id?: string) => Promise<SettingsProfile | null>;
  renameProfile: (id: string, name: string) => Promise<boolean>;
  deleteProfile: (id: string) => Promise<boolean>;
  exportProfile: (profile: SettingsProfile) => Promise<void>;
  importProfile: () => Promise<SettingsProfile | null>;
}

export function useSettingsProfiles(enabled: boolean, onLog: (message: string) => void): SettingsProfilesApi {
  const [snapshot, setSnapshot] = useState<ProfilesSnapshot>({ profiles: [] });

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    window.electronAPI.getSettingsProfiles()
      .then(loaded => {
        if (cancelled) return;
        setSnapshot(loaded);
        if (loaded.notice) onLog(`Profiles: ${loaded.notice}`);
      })
      .catch(error => onLog(`Error loading profiles: ${getErrorMessage(error)}`));
    return () => { cancelled = true; };
    // onLog is only for reporting; loading once per setup is the point.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  const fail = useCallback((title: string, error: unknown) => {
    const message = getErrorMessage(error);
    onLog(`${title}: ${message}`);
    notify.error(title, message);
  }, [onLog]);

  const saveProfile = useCallback(async (name: string, settings: ProfileSettings, id?: string) => {
    try {
      const result = await window.electronAPI.saveSettingsProfile({ id, name, settings });
      if (!result.success) {
        fail('Profile not saved', result.error);
        return null;
      }
      setSnapshot({ profiles: result.profiles, notice: result.notice });
      onLog(`${id ? 'Updated' : 'Saved'} profile "${result.profile.name}"`);
      return result.profile;
    } catch (error) {
      fail('Profile not saved', error);
      return null;
    }
  }, [fail, onLog]);

  const renameProfile = useCallback(async (id: string, name: string) => {
    try {
      const result = await window.electronAPI.renameSettingsProfile(id, name);
      if (!result.success) {
        fail('Profile not renamed', result.error);
        return false;
      }
      setSnapshot({ profiles: result.profiles, notice: result.notice });
      return true;
    } catch (error) {
      fail('Profile not renamed', error);
      return false;
    }
  }, [fail]);

  const deleteProfile = useCallback(async (id: string) => {
    try {
      const result = await window.electronAPI.deleteSettingsProfile(id);
      if (!result.success) {
        fail('Profile not deleted', result.error);
        return false;
      }
      setSnapshot({ profiles: result.profiles, notice: result.notice });
      return true;
    } catch (error) {
      fail('Profile not deleted', error);
      return false;
    }
  }, [fail]);

  const exportProfile = useCallback(async (profile: SettingsProfile) => {
    try {
      const result = await window.electronAPI.exportSettingsProfile(portableProfile(profile));
      if (result.success) {
        onLog(`Exported profile "${profile.name}" to ${result.path}`);
        notify.success('Profile exported', `Saved "${profile.name}" to ${result.path}`);
      } else if (!result.cancelled) {
        fail('Profile not exported', result.error);
      }
    } catch (error) {
      fail('Profile not exported', error);
    }
  }, [fail, onLog]);

  const importProfile = useCallback(async () => {
    try {
      const result = await window.electronAPI.importSettingsProfile();
      if (!result.success) {
        if (!('cancelled' in result && result.cancelled)) fail('Profile not imported', result.error);
        return null;
      }
      setSnapshot({ profiles: result.profiles, notice: result.notice });
      onLog(`Imported profile "${result.profile.name}"`);
      notify.success('Profile imported', `Added "${result.profile.name}".`);
      return result.profile;
    } catch (error) {
      fail('Profile not imported', error);
      return null;
    }
  }, [fail, onLog]);

  return {
    profiles: snapshot.profiles,
    notice: snapshot.notice ?? null,
    saveProfile,
    renameProfile,
    deleteProfile,
    exportProfile,
    importProfile,
  };
}
