import { describe, expect, it } from 'vitest';
import { canOpenAhead } from './previewAhead';

describe('canOpenAhead', () => {
  it('opens ahead for no steps and for plain filters', () => {
    expect(canOpenAhead([])).toBe(true);
    expect(canOpenAhead([{ enabled: true, filterType: 'custom', code: 'clip = core.std.Crop(clip, 8, 8)' }])).toBe(true);
  });

  it('waits for Play when a step would use the graphics card', () => {
    expect(canOpenAhead([{ enabled: true, filterType: 'aiModel', code: '' }])).toBe(false);
    expect(canOpenAhead([{ enabled: true, filterType: 'custom', code: 'clip = vsmlrt.inference(clip, backend=vk_backend())' }])).toBe(false);
    expect(canOpenAhead([{ enabled: true, filterType: 'custom', code: 'import torch' }])).toBe(false);
  });

  it('ignores steps that are switched off', () => {
    expect(canOpenAhead([{ enabled: false, filterType: 'aiModel', code: '' }])).toBe(true);
  });
});
