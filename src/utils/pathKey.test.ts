import { describe, expect, it } from 'vitest';
import { pathKey } from './pathKey';
import { uniqueOutputPath } from './queueOutputPath';

describe('pathKey', () => {
  it('folds case unless paths are case-sensitive (Linux), and when that is unknown', () => {
    expect(pathKey('C:\\Videos\\A.mp4', false)).toBe('c:\\videos\\a.mp4');
    expect(pathKey('/v/A.mp4')).toBe('/v/a.mp4');
    expect(pathKey('/v/A.mp4', true)).toBe('/v/A.mp4');
  });

  it('lets two Linux outputs differ only in case', () => {
    expect(uniqueOutputPath('/v/a.mp4', ['/v/A.mp4'], true)).toBe('/v/a.mp4');
    expect(uniqueOutputPath('C:\\v\\a.mp4', ['C:\\v\\A.mp4'], false)).toBe('C:\\v\\a-2.mp4');
  });
});
