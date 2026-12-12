import { describe, expect, it } from 'vitest';
import { engineTargetPath, sizeFromBuildParams, sizeTag } from '../../electron/engineCatalog';
import {
  DEFAULT_IMPORT_FORM,
  buildRequest,
  choicesForSize,
  engineSizeFor,
  paddedSize,
  withBuildChoices,
  type ImportForm,
} from './engineBuildForm';
import { buildablePrecision, freshForm } from './engineBuildForm';

const form = (patch: Partial<ImportForm>): ImportForm => withBuildChoices({ ...DEFAULT_IMPORT_FORM, onnxPath: '/m/packages/cel-1/cel.onnx', modelName: 'cel', ...patch });
const nameOf = (f: ImportForm) => engineTargetPath(f.onnxPath, f.modelName, f).split('/').pop();

describe('the build page choices', () => {
  it('keeps the old default: 240x240 to 1080p, middle 720p, FP16', () => {
    const f = form({});
    expect(f.customTrtexecParams).toBe('--minShapes=input:1x3x240x240 --optShapes=input:1x3x720x1280 --maxShapes=input:1x3x1088x1920 --saveEngine=OUTPUT_PATH --builderOptimizationLevel=3 --fp16');
    expect(nameOf(f)).toBe('cel_fp16_1080p.engine');
  });

  it('builds up to 4K with a range that still fits padded frames', () => {
    const f = form({ sizeChoice: '4k', useBf16: true, inputName: 'pixels' });
    expect(f.customTrtexecParams).toContain('--maxShapes=pixels:1x3x2176x3840');
    expect(f.customTrtexecParams).toContain('--bf16');
    expect(nameOf(f)).toBe('cel_bf16_4k.engine');
  });

  it("builds only the loaded video's size, padded to the model's multiple", () => {
    const staticSize = paddedSize({ width: 1920, height: 1080 }, 16);
    expect(staticSize).toEqual({ width: 1920, height: 1088 });
    const f = form({ sizeChoice: 'static', staticSize, modelType: 'vsr', temporalFrames: 5, useFp32: true });
    expect(f.useStaticShape).toBe(true);
    expect(f.customTrtexecParams).toBe('--shapes=input:1x15x1088x1920 --saveEngine=OUTPUT_PATH --builderOptimizationLevel=3');
    expect(nameOf(f)).toBe('cel_fp32_1080p-static.engine');
    expect(nameOf(form({ sizeChoice: 'static', staticSize: { width: 1440, height: 1080 } }))).toBe('cel_fp16_1440x1080-static.engine');
  });

  it('builds a custom range, its largest size padded', () => {
    const f = form({ sizeChoice: 'custom', spatialMultiple: 64, customSize: { min: { width: 240, height: 240 }, max: { width: 2560, height: 1440 } } });
    expect(engineSizeFor(f)).toMatchObject({ kind: 'dynamic', max: { width: 2560, height: 1472 }, opt: { width: 1280, height: 720 } });
    expect(nameOf(f)).toBe('cel_fp16_2560x1472.engine');
  });

  it("uses the model's own shape when its ONNX fixes one", () => {
    const f = form({ fixedShape: [1, 3, 540, 720] });
    expect(f.customTrtexecParams.startsWith('--shapes=input:1x3x540x720 ')).toBe(true);
    expect(engineSizeFor(f)).toBeNull();
  });

  it('keeps withPrecisionSuffix in the name: an FP32 export built at FP16', () => {
    expect(nameOf(form({ onnxPath: '/m/foo_fp32.onnx', modelName: 'foo_fp32' }))).toBe('foo_fp32_fp16_1080p.engine');
  });

  it('rebuilds an engine with the size it had', () => {
    for (const tag of ['1080p', '4k', '720p-static', '480x480-2560x1440']) {
      const built = form(tagToChoices(tag));
      const rebuilt = form(choicesForSize(engineSizeFor(built)));
      expect(sizeTag(sizeFromBuildParams({ customParams: rebuilt.customTrtexecParams }))).toBe(tag);
      expect(rebuilt.customTrtexecParams).toBe(built.customTrtexecParams);
    }
    // An engine whose size was never recorded is rebuilt as the default range.
    expect(choicesForSize(null).sizeChoice).toBe('1080p');
  });
});

function tagToChoices(tag: string): Partial<ImportForm> {
  if (tag === '1080p' || tag === '4k') return { sizeChoice: tag };
  if (tag === '720p-static') return { sizeChoice: 'static', staticSize: { width: 1280, height: 720 } };
  return { sizeChoice: 'custom', customSize: { min: { width: 480, height: 480 }, max: { width: 2560, height: 1440 } } };
}

describe('what the build button asks for', () => {
  it('builds a new engine from the installed ONNX, without importing it again', () => {
    const request = buildRequest(form({}), 'build');
    expect(request.kind).toBe('initialize');
    expect(request.params.onnxPath).toBe('/m/packages/cel-1/cel.onnx');
    expect(request.params).not.toHaveProperty('targetEnginePath');
    expect(request.params).not.toHaveProperty('backend');
  });

  it('rebuilds one engine in place', () => {
    const request = buildRequest(form({ targetEnginePath: '/m/packages/cel-1/cel_fp16.engine' }), 'build');
    expect(request).toMatchObject({ kind: 'initialize', params: { targetEnginePath: '/m/packages/cel-1/cel_fp16.engine' } });
  });

  it('imports a new model', () => {
    expect(buildRequest(form({ backend: 'directml', skipValidation: true }), 'import')).toMatchObject({ kind: 'import', params: { backend: 'directml', skipValidation: true } });
  });
});

describe('the form after a build', () => {
  it('keeps the loaded video, so "only this video\'s size" stays available', () => {
    const built = withBuildChoices({ ...DEFAULT_IMPORT_FORM, onnxPath: '/m/a.onnx', videoSize: { width: 1920, height: 1080 }, sizeChoice: '4k' });
    const next = freshForm(built, 'tensorrt');
    expect(next.videoSize).toEqual({ width: 1920, height: 1080 });
    expect(next.onnxPath).toBe('');
    expect(next.sizeChoice).toBe('1080p');
  });
});

describe('the precision a build starts at', () => {
  it('moves to one the export can be built at', () => {
    expect(buildablePrecision('fp32', ['fp16'])).toBe('fp16');
    expect(buildablePrecision('bf16', ['fp16', 'bf16', 'fp32'])).toBe('bf16');
    expect(buildablePrecision('fp32', null)).toBe('fp32');
  });
});
