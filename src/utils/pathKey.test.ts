import { describe, expect, it } from 'vitest';
import { pathKey } from './pathKey';
import { uniqueOutputPath } from './queueOutputPath';

describe('pathKey', () => {
  it('folds case on Windows and when the platform is unknown, but not on Linux', () => {
    expect(pathKey('C:\\Videos\\A.mp4', 'win32')).toBe('c:\\videos\\a.mp4');
    expect(pathKey('/v/A.mp4', undefined)).toBe('/v/a.mp4');
    expect(pathKey('/v/A.mp4', 'linux')).toBe('/v/A.mp4');
  });

  it('lets two Linux outputs differ only in case', () => {
    expect(uniqueOutputPath('/v/a.mp4', ['/v/A.mp4'], 'linux')).toBe('/v/a.mp4');
    expect(uniqueOutputPath('C:\\v\\a.mp4', ['C:\\v\\A.mp4'], 'win32')).toBe('C:\\v\\a-2.mp4');
  });
});
