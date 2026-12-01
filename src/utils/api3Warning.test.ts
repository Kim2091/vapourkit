import { describe, it, expect, beforeEach } from 'vitest';
import { api3WarningFor, resetApi3Warnings } from './api3Warning';

describe('api3WarningFor', () => {
  beforeEach(() => resetApi3Warnings());

  it('names the plugin and warns about each one only once', () => {
    const first = api3WarningFor([{ namespace: 'depan', name: 'DePan' }]);
    expect(first?.title).toBe('API 3 plugin in use');
    expect(first?.message).toContain('DePan (depan) is an API 3 plugin');
    expect(api3WarningFor([{ namespace: 'depan', name: 'DePan' }])).toBeNull();
  });

  it('groups several plugins, leaving out ones already warned about', () => {
    api3WarningFor([{ namespace: 'depan' }]);
    const warning = api3WarningFor([{ namespace: 'depan' }, { namespace: 'mv' }, { namespace: 'ftf' }]);
    expect(warning?.title).toBe('API 3 plugins in use');
    expect(warning?.message).toMatch(/^mv, ftf are API 3 plugins/);
  });

  it('says nothing without plugins', () => {
    expect(api3WarningFor(undefined)).toBeNull();
    expect(api3WarningFor([])).toBeNull();
  });
});
