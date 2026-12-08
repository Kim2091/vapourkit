import { describe, expect, it } from 'vitest';
import type { SettingsProfile } from '../electron.d';
import { DEFAULT_SETTINGS } from '../utils/workflowSettings';
import { profileSettingsOf } from '../utils/settingsProfiles';
import { profileNameError, switcherState } from './profileMenu';

const profile = (id: string, name: string): SettingsProfile =>
  ({ id, name, createdAt: '', updatedAt: '', settings: profileSettingsOf(DEFAULT_SETTINGS) });
const fast = profile('f', 'Fast');
const max = profile('m', 'Max quality');

describe('switcherState', () => {
  it('names the profile the settings match', () => {
    expect(switcherState([fast, max], max, 'f')).toEqual({ label: 'Max quality', activeId: 'm', modifiedFrom: null });
  });

  it('offers the last applied profile for updating once the settings moved away from it', () => {
    expect(switcherState([fast, max], null, 'f')).toEqual({ label: 'Fast (changed)', activeId: null, modifiedFrom: fast });
  });

  it('says Custom when nothing matches, and None saved before there are profiles', () => {
    expect(switcherState([fast], null, null).label).toBe('Custom');
    expect(switcherState([fast], null, 'deleted').label).toBe('Custom');
    expect(switcherState([], null, null).label).toBe('None saved');
  });
});

describe('profileNameError', () => {
  it('wants a name that is not empty, too long or taken', () => {
    expect(profileNameError('  ', [fast])).toBe('Enter a name.');
    expect(profileNameError('x'.repeat(61), [fast])).toContain('60 characters');
    expect(profileNameError(' fast ', [fast])).toBe('There is already a profile named "fast".');
    expect(profileNameError('Slow', [fast])).toBeNull();
  });

  it('lets a profile being renamed keep its own name', () => {
    expect(profileNameError('Fast', [fast, max], 'f')).toBeNull();
    expect(profileNameError('Max Quality', [fast, max], 'f')).not.toBeNull();
  });
});
