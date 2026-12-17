import { describe, expect, it } from 'vitest';
import { engineDialogDoneText, engineDialogText } from './VsMlrtUpdateModal';
import type { VsMlrtVersionInfo } from '../electron';

const info: VsMlrtVersionInfo = { storedVersion: '17.1.1', currentVersion: '17.1.1', hasVersionMismatch: false, engineCount: 4, needsNotification: true };

describe('the engine rebuild dialog', () => {
  it('names a TensorRT update with both versions, and deletes only engines that may not run', () => {
    const text = engineDialogText({ ...info, change: { kind: 'tensorrt', from: '10.13.0.35', to: '11.5.0.63' }, reason: 'TensorRT was updated from 10.13 to 11.5.' });
    expect(text).toMatchObject({ title: 'TensorRT was updated', versions: { from: '10.13.0.35', to: '11.5.0.63' }, reason: 'TensorRT was updated from 10.13 to 11.5.', action: 'Delete the old engines', onlyOutdated: true, updatesPlugin: false });
  });

  it('updates the plugin first for a vs-mlrt change, then deletes every engine', () => {
    expect(engineDialogText({ ...info, change: { kind: 'vsmlrt', from: '15.13', to: '17.1.1' } }))
      .toMatchObject({ title: 'The TensorRT plugin was updated', action: 'Update the plugin and delete old engines', onlyOutdated: false, updatesPlugin: true });
  });

  it('asks about engines from an older Vapourkit without showing versions', () => {
    expect(engineDialogText({ ...info, storedVersion: undefined, change: { kind: 'unrecorded', count: 2 } }))
      .toMatchObject({ title: 'Your TensorRT engines may need rebuilding', versions: null, onlyOutdated: true });
  });

  it('says how many engines went and where to rebuild them', () => {
    expect(engineDialogDoneText(1)).toBe('Deleted 1 engine. Each step that used one now shows Rebuild engine at the top of the window.');
    expect(engineDialogDoneText(0)).toBe('No engine needed deleting.');
  });
});
