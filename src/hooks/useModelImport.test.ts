import { describe, expect, it } from 'vitest';
import { progressAfter } from './useModelImport';

describe('build progress', () => {
  it('keeps the bar where the build stopped when it fails', () => {
    const at62 = { type: 'converting' as const, progress: 62, message: 'Building' };
    expect(progressAfter(at62, { type: 'error', progress: 0, message: 'Initialization failed: out of video memory' }).progress).toBe(62);
    expect(progressAfter(null, { type: 'error', progress: 0, message: 'x' }).progress).toBe(0);
    expect(progressAfter(at62, { type: 'converting', progress: 70, message: 'Building' }).progress).toBe(70);
  });
});
