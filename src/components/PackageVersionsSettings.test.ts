import { describe, expect, it } from 'vitest';
import { packageVersionsText } from './PackageVersionsSettings';

const changed = [{ name: 'vsjetpack', installed: '3.0.0', tested: '2.2.7' }];

describe('what the package setting says', () => {
  it('names what the next start puts back while it is off', () => {
    expect(packageVersionsText({ keep: false, changed })).toBe('The next start puts these back to the tested version: vsjetpack 3.0.0 → 2.2.7.');
    expect(packageVersionsText({ keep: false, changed: [] })).toBe('Every package is at the version Vapourkit was tested with.');
  });

  it('names what is kept while it is on', () => {
    expect(packageVersionsText({ keep: true, changed })).toBe('Kept as you installed them: vsjetpack 3.0.0 (tested with 2.2.7).');
    expect(packageVersionsText({ keep: true, changed: [] })).toContain('nothing to keep yet');
  });
});
