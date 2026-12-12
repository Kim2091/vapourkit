import { describe, expect, it } from 'vitest';
import type { ModelFile } from '../electron.d';
import { builtPrecisionText, editablePrecisions, formFromModel, precisionHint } from './ModelEditDialog';

const onnx: ModelFile = { id: 'a', name: 'A', path: '/m/a.onnx', precision: 'FP16', backend: 'onnx', category: 'Anime', modelType: 'vsr' };
const engine: ModelFile = { id: 'b', name: 'B', path: '/m/b.engine', precision: 'FP16', backend: 'tensorrt' };

describe('editablePrecisions', () => {
  it('offers nothing for a TensorRT engine: its precision was fixed when it was built', () => {
    expect(editablePrecisions(engine, 'directml')).toEqual([]);
    expect(builtPrecisionText(engine)).toEqual({ label: 'Built at FP16', hint: 'Build a new engine to change it.' });
    expect(builtPrecisionText({ ...engine, engine: { precision: 'bf16', size: { kind: 'static', width: 1280, height: 720 }, fileSize: 1, builtAt: 1, hasBuildRecord: true } }))
      .toMatchObject({ label: 'Built at BF16' });
  });

  it('offers what an ONNX runtime can run for an ONNX file, whatever the app backend', () => {
    expect(editablePrecisions(onnx, 'directml')).toEqual(['fp16', 'fp32']);
    expect(editablePrecisions(onnx, 'tensorrt')).toEqual(['fp16', 'fp32']);
  });

  it('offers an FP16 export only FP16 once its weights are known, keeping a precision already saved', () => {
    expect(editablePrecisions(onnx, 'directml', ['fp16'])).toEqual(['fp16']);
    expect(editablePrecisions(onnx, 'directml', ['fp16'], 'fp32')).toEqual(['fp16', 'fp32']);
    expect(editablePrecisions(onnx, 'directml', ['fp16', 'bf16', 'fp32'])).toEqual(['fp16', 'fp32']);
    // ONNX Runtime can't run a BF16 export at all; the list stays as it was.
    expect(editablePrecisions(onnx, 'directml', ['bf16'])).toEqual(['fp16', 'fp32']);
  });
});

describe('formFromModel', () => {
  it('starts from what the model list says', () => {
    expect(formFromModel(onnx)).toEqual({
      name: 'A', displayTag: '', description: '', categories: ['Anime'], modelType: 'vsr',
      temporalFrames: undefined, useFp32: false, useBf16: false,
    });
    expect(formFromModel(engine).modelType).toBe('image');
  });
});

describe('precisionHint', () => {
  it('matches the choices: an FP16 export says why it has only FP16', () => {
    expect(precisionHint(['fp16'], 'fp16', ['fp16'])).toBe('This model was exported at FP16, so it runs only at FP16.');
    expect(precisionHint(['fp16', 'fp32'], 'fp16', null)).toBe('FP32 is more exact, FP16 is faster.');
    expect(precisionHint(['fp16', 'fp32'], 'fp32', ['fp16'])).toBe('FP32 is more exact, FP16 is faster.');
  });
});
