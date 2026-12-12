import { describe, expect, it } from 'vitest';
import {
  dimsLabel,
  staleText,
  engineBaseName,
  engineStaleReasons,
  engineTargetPath,
  normalizeGpuUuid,
  onnxStemCandidates,
  parseEngineName,
  precisionFromManifest,
  sameVersion,
  sizeFromBuildParams,
  sizeFromManifest,
  sizeFromTag,
  sizeLabel,
  sizeTag,
  stripEngineSuffix,
  SIZE_PRESETS,
  type EngineSize,
} from './engineCatalog';

const p1080: EngineSize = { kind: 'dynamic', ...SIZE_PRESETS['1080p'] };
const p4k: EngineSize = { kind: 'dynamic', ...SIZE_PRESETS['4k'] };

describe('engine names with size tags', () => {
  it('adds the size after the precision suffix', () => {
    expect(engineBaseName('celformer', 'fp16', p1080)).toBe('celformer_fp16_1080p');
    expect(engineBaseName('celformer', 'bf16', p4k)).toBe('celformer_bf16_4k');
    expect(engineBaseName('celformer', 'fp32', { kind: 'static', width: 1280, height: 720 })).toBe('celformer_fp32_720p-static');
    expect(engineBaseName('celformer', 'fp16', { kind: 'static', width: 1440, height: 1088 })).toBe('celformer_fp16_1440x1088-static');
  });

  it('keeps withPrecisionSuffix: an FP32-named ONNX built at FP16 is foo_fp32_fp16, then the size', () => {
    expect(engineBaseName('foo_fp32', 'fp16', p1080)).toBe('foo_fp32_fp16_1080p');
    expect(engineBaseName('foo_fp16', 'fp16', p1080)).toBe('foo_fp16_1080p');
    expect(engineBaseName('foo_bf16', 'bf16', p4k)).toBe('foo_bf16_4k');
  });

  it('names a custom range by its largest size, led by its smallest when that is not the usual one', () => {
    const custom = (min: [number, number], max: [number, number]): EngineSize => ({
      kind: 'dynamic', min: { width: min[0], height: min[1] }, opt: { width: min[0], height: min[1] }, max: { width: max[0], height: max[1] },
    });
    expect(sizeTag(custom([240, 240], [2560, 1440]))).toBe('2560x1440');
    expect(sizeTag(custom([480, 480], [2560, 1440]))).toBe('480x480-2560x1440');
    // Not the preset when the smallest size differs.
    expect(sizeTag(custom([480, 480], [1920, 1088]))).toBe('480x480-1920x1088');
  });

  it('leaves the size out when the build gives none (a model with a fixed shape)', () => {
    expect(engineBaseName('m', 'fp16', null)).toBe('m_fp16');
  });

  it('puts a new engine beside its ONNX, never in a new package', () => {
    const onnx = '/data/models/packages/cel-0123456789abcdef/cel.onnx';
    const build = { minShapes: 'input:1x3x240x240', optShapes: 'input:1x3x720x1280', maxShapes: 'input:1x3x1088x1920' };
    expect(engineTargetPath(onnx, 'cel', build)).toBe('/data/models/packages/cel-0123456789abcdef/cel_fp16_1080p.engine');
    expect(engineTargetPath(onnx, 'cel', { ...build, useFp32: true })).toBe('/data/models/packages/cel-0123456789abcdef/cel_fp32_1080p.engine');
    expect(engineTargetPath('C:\\vk\\models\\m.onnx', 'm', { useBf16: true, useCustomTrtexecParams: true, customTrtexecParams: '--shapes=input:1x3x720x1280 --bf16' }))
      .toBe('C:\\vk\\models\\m_bf16_720p-static.engine');
  });

  it('reads the precision and size back from a name', () => {
    expect(parseEngineName('foo_fp32_fp16_1080p')).toEqual({ precision: 'fp16', sizeTag: '1080p' });
    expect(parseEngineName('foo_bf16')).toEqual({ precision: 'bf16' });
    expect(parseEngineName('foo_fp16_720p-static')).toEqual({ precision: 'fp16', sizeTag: '720p-static' });
    expect(parseEngineName('foo')).toEqual({ precision: undefined });
    expect(sizeFromTag('1080p')).toEqual(p1080);
    expect(sizeFromTag('4k')).toEqual(p4k);
    expect(sizeFromTag('720p-static')).toEqual({ kind: 'static', width: 1280, height: 720 });
    expect(sizeFromTag('1440x1088-static')).toEqual({ kind: 'static', width: 1440, height: 1088 });
    expect(sizeFromTag('480x480-2560x1440')).toMatchObject({ kind: 'dynamic', min: { width: 480, height: 480 }, max: { width: 2560, height: 1440 } });
    expect(sizeFromTag('nonsense')).toBeNull();
  });

  it('finds the ONNX names an engine may come from', () => {
    expect(onnxStemCandidates('foo_fp16_1080p')).toEqual(['foo_fp16_1080p', 'foo_fp16', 'foo']);
    expect(onnxStemCandidates('foo_fp32_fp16_4k')).toEqual(['foo_fp32_fp16_4k', 'foo_fp32_fp16', 'foo_fp32']);
    expect(onnxStemCandidates('foo_bf16')).toEqual(['foo_bf16', 'foo']);
    expect(onnxStemCandidates('foo')).toEqual(['foo']);
    expect(stripEngineSuffix('foo_fp16_1080p')).toBe('foo');
    expect(stripEngineSuffix('foo_fp32_fp16_720p-static')).toBe('foo');
    expect(stripEngineSuffix('foo_bf16')).toBe('foo');
  });
});

describe('the size a build asks for', () => {
  it('reads the shape fields of a dynamic and a static build', () => {
    expect(sizeFromBuildParams({ minShapes: 'input:1x3x240x240', optShapes: 'input:1x3x720x1280', maxShapes: 'input:1x3x1088x1920' })).toEqual(p1080);
    expect(sizeFromBuildParams({ optShapes: 'input:1x15x720x1280', useStaticShape: true })).toEqual({ kind: 'static', width: 1280, height: 720 });
  });

  it('reads a custom trtexec command, which is what the builder runs', () => {
    expect(sizeFromBuildParams({
      minShapes: 'input:1x3x240x240', optShapes: 'input:1x3x720x1280', maxShapes: 'input:1x3x1088x1920',
      customParams: '--minShapes=input:1x3x240x240 --optShapes=input:1x3x1088x1920 --maxShapes=input:1x3x2176x3840 --saveEngine=OUTPUT_PATH --fp16',
    })).toEqual(p4k);
    expect(sizeFromBuildParams({ customParams: '--shapes=input:1x3x720x1280 --saveEngine=OUTPUT_PATH' })).toEqual({ kind: 'static', width: 1280, height: 720 });
    expect(sizeFromBuildParams({ customParams: '--saveEngine=OUTPUT_PATH --fp16' })).toBeNull();
  });
});

describe('the size an engine takes, from its build record', () => {
  const manifest = (shape: number[], profiles: number[][][] = []) => ({ schema: 1, precision: 'bf16', bindings: { inputs: [{ name: 'input', shape, profiles }], outputs: [] } });

  it('reads a dynamic profile', () => {
    const size = sizeFromManifest(manifest([1, 3, -1, -1], [[[1, 3, 240, 240], [1, 3, 720, 1280], [1, 3, 1088, 1920]]]));
    expect(size).toEqual(p1080);
    expect(sizeLabel(size)).toBe('240p to 1080p');
    expect(sizeLabel(sizeFromManifest(manifest([1, 15, -1, -1], [[[1, 15, 240, 240], [1, 15, 1088, 1920], [1, 15, 2176, 3840]]])))).toBe('240p to 4K');
  });

  it('reads a fixed shape', () => {
    const size = sizeFromManifest(manifest([1, 3, 720, 1280]));
    expect(size).toEqual({ kind: 'static', width: 1280, height: 720 });
    expect(sizeLabel(size)).toBe('720p only');
    expect(sizeLabel({ kind: 'static', width: 1440, height: 1080 })).toBe('1440x1080 only');
  });

  it('says the size is unknown for engines without a record', () => {
    expect(sizeFromManifest(null)).toBeNull();
    expect(sizeFromManifest({ bindings: {} })).toBeNull();
    expect(sizeLabel(null)).toBe('Size unknown');
  });

  it('reads the precision', () => {
    expect(precisionFromManifest(manifest([1, 3, 720, 1280]))).toBe('bf16');
    expect(precisionFromManifest({ precision: 'int8' })).toBeUndefined();
    expect(precisionFromManifest(null)).toBeUndefined();
  });

  it('names common sizes plainly', () => {
    expect(dimsLabel({ width: 1920, height: 1088 })).toBe('1080p');
    expect(dimsLabel({ width: 3840, height: 2176 })).toBe('4K');
    expect(dimsLabel({ width: 240, height: 240 })).toBe('240p');
    expect(dimsLabel({ width: 1000, height: 700 })).toBe('1000x700');
  });
});

describe('out-of-date engines', () => {
  const recorded = {
    tensorrt: '11.5.0.63',
    gpu: '0123456789abcdef0123456789abcdef',
    cudaDriver: 13000,
    plugin: { path: '/vs/plugins/libvstrt.so', binarySha256: 'aaa' },
  };
  const here = {
    tensorrt: '11.5.0.63',
    gpuUuids: [normalizeGpuUuid('GPU-01234567-89ab-cdef-0123-456789abcdef')],
    cudaDriver: 13000,
    pluginSha256: { '/vs/plugins/libvstrt.so': 'aaa' },
  };

  it('finds nothing to rebuild on the machine an engine was built on', () => {
    expect(engineStaleReasons(recorded, here)).toEqual([]);
  });

  it('names what changed', () => {
    expect(engineStaleReasons(recorded, { ...here, tensorrt: '11.6.0.1' })).toEqual(['tensorrt']);
    expect(engineStaleReasons(recorded, { ...here, gpuUuids: ['ffffffffffffffffffffffffffffffff'] })).toEqual(['gpu']);
    expect(engineStaleReasons(recorded, { ...here, cudaDriver: 13010 })).toEqual(['driver']);
    expect(engineStaleReasons(recorded, { ...here, pluginSha256: { '/vs/plugins/libvstrt.so': 'bbb' } })).toEqual(['plugin']);
    expect(engineStaleReasons(recorded, { ...here, tensorrt: '10.13', cudaDriver: 12080 })).toEqual(['tensorrt', 'driver']);
  });

  it('compares with the GPU chosen in Settings when there is one', () => {
    expect(engineStaleReasons(recorded, { ...here, gpuUuids: [...here.gpuUuids, 'f'.repeat(32)], chosenGpuUuid: 'f'.repeat(32) })).toEqual(['gpu']);
    expect(engineStaleReasons(recorded, { ...here, chosenGpuUuid: here.gpuUuids[0] })).toEqual([]);
  });

  it('never warns about what it could not find out', () => {
    expect(engineStaleReasons(recorded, {})).toEqual([]);
    expect(engineStaleReasons(recorded, { gpuUuids: [] })).toEqual([]);
    expect(engineStaleReasons(undefined, here)).toEqual([]);
    expect(engineStaleReasons({ tensorrt: 7 }, here)).toEqual([]);
  });

  it('compares versions over the parts both have', () => {
    expect(sameVersion('11.5.0.63', '11.5.0.63')).toBe(true);
    expect(sameVersion('11.5.0', '11.5.0.63')).toBe(true);
    expect(sameVersion('11.5.0.63', '11.5.1.2')).toBe(false);
    expect(normalizeGpuUuid('GPU-ABCDEF01-2345-6789-abcd-ef0123456789')).toBe('abcdef0123456789abcdef0123456789');
  });
});

describe('staleText', () => {
  it('fits several reasons on one line and keeps them all for the tooltip', () => {
    expect(staleText(['gpu'])).toEqual({
      short: 'Needs rebuild: built for a different GPU',
      full: 'Needs rebuild: built for a different GPU. It may not run until it is rebuilt.',
    });
    const all = staleText(['gpu', 'tensorrt', 'driver']);
    expect(all.short).toBe('Needs rebuild: GPU, TensorRT and driver changed');
    expect(all.full).toMatch(/^Needs rebuild: built for a different GPU, TensorRT was updated and GPU driver changed\./);
  });
});
