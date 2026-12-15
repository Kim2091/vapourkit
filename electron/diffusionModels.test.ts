import { describe, expect, it } from 'vitest';
import { diffusionUnavailable, diffusionValues, isDiffusionModel } from './diffusionModels';

describe('diffusion step settings', () => {
  it('uses the defaults for what is missing or not offered', () => {
    const defaults = { scale: 2, seed: 42, color_match: 'detail' };
    expect(diffusionValues(undefined)).toEqual(defaults);
    expect(diffusionValues({ scale: 5, seed: 1.5, color_match: 'x"); evil(' })).toEqual(defaults);
    expect(diffusionValues({ scale: '4', seed: -1 })).toEqual(defaults);
    expect(diffusionValues({ scale: 4, seed: 0, color_match: 'off' })).toEqual({ scale: 4, seed: 0, color_match: 'off' });
  });
  it('knows a manifest by its extension, and who can run it', () => {
    expect(isDiffusionModel('C:\\models\\VOSR2.vkmodel')).toBe(true);
    expect(isDiffusionModel('/models/a.onnx')).toBe(false);
    expect([diffusionUnavailable('nvidia'), diffusionUnavailable('amd')]).toEqual([null, 'Needs an NVIDIA GPU']);
  });
});
