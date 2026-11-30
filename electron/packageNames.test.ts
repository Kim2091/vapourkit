import { describe, expect, it } from 'vitest';
import { normalizePackageName } from './packageNames';

describe('normalizePackageName', () => {
  it.each([
    ['vs_undistort', 'vs-undistort'],
    ['Torch', 'torch'],
    // A dist-info folder keeps the dots of a name like this one; the lock and
    // pip spell it with a dash.
    ['jaraco.classes', 'jaraco-classes'],
    ['Some__Odd-.-Name ', 'some-odd-name'],
  ])('%s -> %s', (name, expected) => {
    expect(normalizePackageName(name)).toBe(expected);
  });
});
