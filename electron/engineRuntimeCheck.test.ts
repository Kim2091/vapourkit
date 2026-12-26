import { describe, expect, it } from 'vitest';
import { engineRuntimeChange, engineRuntimeChangeText, shortVersion, type EngineRuntimeCheck } from './engineRuntimeCheck';

const check: EngineRuntimeCheck = {
  storedVsMlrt: '17.1.1', currentVsMlrt: '17.1.1',
  storedTensorRt: '11.5.0.63', currentTensorRt: '11.5.0.63',
  engineCount: 3, unrecordedEngineCount: 0, recordedTensorRts: ['11.5.0.63'], settingsReset: false,
};

describe('engineRuntimeChange', () => {
  it('asks nothing when nothing changed, or there are no engines', () => {
    expect(engineRuntimeChange(check)).toBeNull();
    expect(engineRuntimeChange({ ...check, storedVsMlrt: '16.0', engineCount: 0 })).toBeNull();
  });

  it('asks when the vs-mlrt version changed', () => {
    expect(engineRuntimeChange({ ...check, storedVsMlrt: '15.13' })).toEqual({ kind: 'vsmlrt', from: '15.13', to: '17.1.1' });
  });

  it('asks when TensorRT changed since the last start, though vs-mlrt did not', () => {
    expect(engineRuntimeChange({ ...check, storedTensorRt: '10.13.0.35' })).toEqual({ kind: 'tensorrt', from: '10.13.0.35', to: '11.5.0.63' });
    // The same release written longer or shorter is no change.
    expect(engineRuntimeChange({ ...check, storedTensorRt: '11.5' })).toBeNull();
    // An unreadable TensorRT is not taken for a change.
    expect(engineRuntimeChange({ ...check, storedTensorRt: '10.13.0.35', currentTensorRt: undefined })).toBeNull();
  });

  describe('settings from 2.2.0 or older, which recorded no TensorRT version', () => {
    const older = { ...check, storedTensorRt: undefined };

    it('asks once about engines without a build record', () => {
      expect(engineRuntimeChange({ ...older, unrecordedEngineCount: 2, recordedTensorRts: ['11.5.0.63'] }))
        .toEqual({ kind: 'unrecorded', count: 2, to: '11.5.0.63' });
    });

    it('asks when a build record names another TensorRT', () => {
      expect(engineRuntimeChange({ ...older, recordedTensorRts: ['11.5.0.63', '10.13.0.35'] })).toEqual({ kind: 'tensorrt', from: '10.13.0.35', to: '11.5.0.63' });
    });

    it('asks nothing when every engine\'s record fits the TensorRT installed', () => {
      expect(engineRuntimeChange(older)).toBeNull();
    });

    it('asks nothing when the settings were reset this session, which is why nothing is recorded', () => {
      expect(engineRuntimeChange({ ...older, storedVsMlrt: undefined, unrecordedEngineCount: 3, settingsReset: true })).toBeNull();
    });

    it('still asks, as before, when even the vs-mlrt version was never recorded', () => {
      expect(engineRuntimeChange({ ...older, storedVsMlrt: undefined })).toEqual({ kind: 'unrecorded', count: 3, to: '11.5.0.63' });
    });
  });
});

describe('engineRuntimeChangeText', () => {
  it('says what changed in plain words', () => {
    expect(shortVersion('10.13.0.35')).toBe('10.13');
    expect(engineRuntimeChangeText({ kind: 'tensorrt', from: '10.13.0.35', to: '11.5.0.63' }, 4))
      .toBe('TensorRT was updated from 10.13 to 11.5, so the 4 engines you built before need rebuilding. They won\'t load until they are.');
    expect(engineRuntimeChangeText({ kind: 'vsmlrt', from: '15.13', to: '17.1.1' }, 1))
      .toBe('The TensorRT plugin (vs-mlrt) was updated from 15.13 to 17.1.1, so the engine you built before needs rebuilding.');
    expect(engineRuntimeChangeText({ kind: 'unrecorded', count: 2, to: '11.5.0.63' }, 5))
      .toBe('2 of your engines were built by an older Vapourkit, and TensorRT has most likely been updated since (it is 11.5 now). Engines built for another TensorRT version don\'t load.');
  });
});
