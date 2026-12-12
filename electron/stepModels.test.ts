import { describe, expect, it } from 'vitest';
import { modelsInSteps } from './stepModels';

describe('modelsInSteps', () => {
  it('names the engine each enabled model step loads, once each', () => {
    expect(modelsInSteps([
      { filterType: 'aiModel', enabled: true, modelPath: '/m/a_fp16_720p-static.engine' },
      { filterType: 'custom', enabled: true },
      { filterType: 'aiModel', enabled: false, modelPath: '/m/a_fp16_4k.engine' },
      { filterType: 'aiModel', enabled: true, modelPath: '/m/a_fp16_720p-static.engine' },
      { filterType: 'aiModel', enabled: true, modelPath: '' },
    ])).toEqual(['/m/a_fp16_720p-static.engine']);
    expect(modelsInSteps(undefined)).toEqual([]);
  });
});
