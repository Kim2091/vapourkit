import { describe, it, expect } from 'vitest';
import {
  filterModels,
  getModelDisplayName,
  modelNeedsBuild,
  hasUnbuiltEngineModel,
  shouldShowBuildNotification,
  getEnabledAIModelPaths,
  getPortableModelName,
  resolvePortableModelName,
  groupModels,
  engineSummary,
  findMissingEngineStep,
  findStaleEngineStep,
  engineStartProblem,
  engineTakesSize,
  stepModelText,
  diffusionModelIn,
} from './modelUtils';
import type { ModelFile } from '../electron.d';

function makeModel(overrides: Partial<ModelFile> & { path: string; name: string; backend: ModelFile['backend'] }): ModelFile {
  return {
    hasEngine: false,
    ...overrides,
  } as ModelFile;
}

describe('filterModels', () => {
  const models: ModelFile[] = [
    makeModel({ path: 'a.engine', name: 'ModelA', backend: 'tensorrt', hasEngine: true }),
    makeModel({ path: 'b.onnx', name: 'ModelB', backend: 'onnx' }),
    makeModel({ path: 'c.onnx', name: 'ModelC', backend: 'onnx' }),
  ];

  it('shows only ONNX models for ONNX-direct backends (DirectML)', () => {
    const result = filterModels(models, 'directml');
    expect(result.every(m => m.backend === 'onnx')).toBe(true);
    expect(result).toHaveLength(2);
  });

  it('shows all models for engine-building backends (TensorRT)', () => {
    const result = filterModels(models, 'tensorrt');
    expect(result).toHaveLength(3);
  });

  it('sorts TensorRT engines to the top', () => {
    const result = filterModels(models, 'tensorrt');
    expect(result[0].backend).toBe('tensorrt');
  });

  it('returns empty array when no models match', () => {
    const engineOnly = [makeModel({ path: 'a.engine', name: 'A', backend: 'tensorrt', hasEngine: true })];
    expect(filterModels(engineOnly, 'directml')).toHaveLength(0);
  });
});

describe('getModelDisplayName', () => {
  it('returns the model name when no display tag', () => {
    const model = makeModel({ path: 'a.onnx', name: 'MyModel', backend: 'onnx' });
    expect(getModelDisplayName(model, 'directml')).toBe('MyModel');
  });

  it('appends display tag in brackets', () => {
    const model = makeModel({ path: 'a.onnx', name: 'MyModel', backend: 'onnx', displayTag: '2x' } as any);
    expect(getModelDisplayName(model, 'directml')).toBe('MyModel [2x]');
  });

  it('adds [Unbuilt] prefix for ONNX without engine on TensorRT', () => {
    const model = makeModel({ path: 'a.onnx', name: 'MyModel', backend: 'onnx', hasEngine: false });
    expect(getModelDisplayName(model, 'tensorrt')).toBe('[Unbuilt] MyModel');
  });

  it('does not add [Unbuilt] on DirectML', () => {
    const model = makeModel({ path: 'a.onnx', name: 'MyModel', backend: 'onnx', hasEngine: false });
    expect(getModelDisplayName(model, 'directml')).toBe('MyModel');
  });
});

describe('modelNeedsBuild', () => {
  it('returns false for null model', () => {
    expect(modelNeedsBuild(null, 'tensorrt')).toBe(false);
  });

  it('returns false on DirectML', () => {
    const model = makeModel({ path: 'a.onnx', name: 'M', backend: 'onnx' });
    expect(modelNeedsBuild(model, 'directml')).toBe(false);
  });

  it('returns true for ONNX without engine on TensorRT', () => {
    const model = makeModel({ path: 'a.onnx', name: 'M', backend: 'onnx', hasEngine: false });
    expect(modelNeedsBuild(model, 'tensorrt')).toBe(true);
  });

  it('returns false for ONNX with engine on TensorRT', () => {
    const model = makeModel({ path: 'a.onnx', name: 'M', backend: 'onnx', hasEngine: true });
    expect(modelNeedsBuild(model, 'tensorrt')).toBe(false);
  });
});

describe('shouldShowBuildNotification', () => {
  it('returns false for null model', () => {
    expect(shouldShowBuildNotification(null, 'tensorrt')).toBe(false);
  });

  it('returns false on DirectML', () => {
    const model = makeModel({ path: 'a.onnx', name: 'M', backend: 'onnx' });
    expect(shouldShowBuildNotification(model, 'directml')).toBe(false);
  });

  it('returns true for any ONNX on TensorRT (allows rebuilding)', () => {
    const model = makeModel({ path: 'a.onnx', name: 'M', backend: 'onnx', hasEngine: true });
    expect(shouldShowBuildNotification(model, 'tensorrt')).toBe(true);
  });
});

describe('getEnabledAIModelPaths', () => {
  it('returns paths of enabled AI model filters', () => {
    const filters = [
      { enabled: true, filterType: 'aiModel', modelPath: '/a.onnx' },
      { enabled: false, filterType: 'aiModel', modelPath: '/b.onnx' },
      { enabled: true, filterType: 'custom' },
      { enabled: true, filterType: 'aiModel', modelPath: '/c.onnx' },
    ];
    expect(getEnabledAIModelPaths(filters)).toEqual(['/a.onnx', '/c.onnx']);
  });

  it('returns empty array when no AI model filters', () => {
    expect(getEnabledAIModelPaths([])).toEqual([]);
  });
});

describe('getPortableModelName', () => {
  it('extracts filename and removes extension', () => {
    expect(getPortableModelName('C:\\models\\RealESRGAN_x4.onnx')).toBe('RealESRGAN_x4');
  });

  it('removes _fp16 suffix', () => {
    expect(getPortableModelName('2x-AniRemaster_fp16.onnx')).toBe('2x-AniRemaster');
  });

  it('removes _fp32 suffix', () => {
    expect(getPortableModelName('2x-AniRemaster_fp32.engine')).toBe('2x-AniRemaster');
  });

  it('handles double precision suffix from engine builds', () => {
    expect(getPortableModelName('2x-AniRemaster_TSPAN_fp16_fp16.engine')).toBe('2x-AniRemaster_TSPAN');
  });

  it('handles forward slash paths', () => {
    expect(getPortableModelName('/home/user/models/Model_fp16.onnx')).toBe('Model');
  });

  it('handles bare filename without path', () => {
    expect(getPortableModelName('Model.onnx')).toBe('Model');
  });

  it('preserves names without precision suffix', () => {
    expect(getPortableModelName('2x-AnimeSharpV4_Fast.onnx')).toBe('2x-AnimeSharpV4_Fast');
  });

  it('removes a BF16 suffix, so BF16 engines group under their ONNX', () => {
    expect(getPortableModelName('/m/2x-Cel_bf16.engine')).toBe('2x-Cel');
    expect(getPortableModelName('/m/2x-Cel_bf16.onnx')).toBe('2x-Cel');
    expect(getPortableModelName('/m/2x-Cel_fp32_bf16.engine')).toBe('2x-Cel');
  });

  it('removes the size an engine was built for', () => {
    expect(getPortableModelName('/m/2x-Cel_fp16_1080p.engine')).toBe('2x-Cel');
    expect(getPortableModelName('/m/2x-Cel_bf16_4k.engine')).toBe('2x-Cel');
    expect(getPortableModelName('/m/2x-Cel_fp32_fp16_720p-static.engine')).toBe('2x-Cel');
    expect(getPortableModelName('/m/2x-Cel_fp16_480x480-2560x1440.engine')).toBe('2x-Cel');
    // An ONNX keeps a size that is part of its own name.
    expect(getPortableModelName('/m/2x-Cel_540x720.onnx')).toBe('2x-Cel_540x720');
  });

  it('reads names older profiles saved', () => {
    expect(getPortableModelName('2x-Cel')).toBe('2x-Cel');
    expect(getPortableModelName('2x-Cel_bf16')).toBe('2x-Cel');
  });
});

describe('resolvePortableModelName', () => {
  const models: ModelFile[] = [
    makeModel({ path: '/models/MyModel_fp16.onnx', name: 'MyModel_fp16', backend: 'onnx' }),
    makeModel({ path: '/models/MyModel_fp16_fp16.engine', name: 'MyModel_fp16_fp16', backend: 'tensorrt' }),
    makeModel({ path: '/models/Other.onnx', name: 'Other', backend: 'onnx' }),
  ];

  it('returns null for empty name', () => {
    expect(resolvePortableModelName('', models)).toBeNull();
  });

  it('returns null when no match found', () => {
    expect(resolvePortableModelName('NonExistent', models)).toBeNull();
  });

  it('prefers TensorRT engine over ONNX', () => {
    const result = resolvePortableModelName('MyModel', models);
    expect(result).toBe('/models/MyModel_fp16_fp16.engine');
  });

  it('falls back to ONNX when no engine exists', () => {
    const result = resolvePortableModelName('Other', models);
    expect(result).toBe('/models/Other.onnx');
  });
});

describe('engines under their ONNX', () => {
  const onnx = makeModel({ path: '/models/packages/cel-1/cel.onnx', name: 'cel', backend: 'onnx' });
  const recorded = makeModel({
    path: '/models/packages/cel-1/cel_fp16_1080p.engine', name: 'cel_fp16_1080p', backend: 'tensorrt',
    engine: { precision: 'fp16', size: { kind: 'dynamic', min: { width: 240, height: 240 }, opt: { width: 1280, height: 720 }, max: { width: 1920, height: 1088 } }, fileSize: 1, builtAt: 2, sourceOnnxPath: '/models/packages/cel-1/cel.onnx', hasBuildRecord: true },
  });
  const old = makeModel({ path: '/models/packages/cel-1/cel_bf16.engine', name: 'cel_bf16', backend: 'tensorrt', engine: { precision: 'bf16', size: null, fileSize: 1, builtAt: 1, hasBuildRecord: false } });
  const lost = makeModel({ path: '/models/gone_fp16.engine', name: 'gone_fp16', backend: 'tensorrt' });

  it('groups an ONNX with every engine built from it, BF16 and older names too, newest first', () => {
    const groups = groupModels([old, lost, onnx, recorded]);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ key: onnx.path, onnx, engines: [recorded, old] });
    expect(groups[1]).toMatchObject({ key: lost.path, onnx: null, engines: [lost] });
  });

  it('sums an engine up in plain words', () => {
    expect(engineSummary(recorded)).toBe('FP16 · 240p to 1080p');
    expect(engineSummary(old)).toBe('BF16 · Size unknown');
    expect(engineSummary({ path: '/m/x_fp32_720p-static.engine' })).toBe('FP32 · 720p only');
  });

  it('resolves a profile that saved an old engine name to an engine built since', () => {
    expect(resolvePortableModelName(getPortableModelName('/elsewhere/cel_bf16.engine'), [onnx, recorded, old])).toBe(recorded.path);
    expect(resolvePortableModelName('cel', [onnx])).toBe(onnx.path);
  });
});

describe('stepModelText', () => {
  const onnx = makeModel({ path: '/models/cel.onnx', name: 'cel', backend: 'onnx', displayTag: 'Anime' });
  const engine = makeModel({ path: '/models/cel_bf16_4k.engine', name: 'cel_bf16_4k', backend: 'tensorrt' });

  it("names a step's engine by its model, precision and size", () => {
    expect(stepModelText(engine.path, [onnx, engine])).toEqual({ name: 'cel [Anime]', engine: 'BF16 · 240p to 4K', missing: false });
    expect(stepModelText(onnx.path, [onnx, engine])).toEqual({ name: 'cel [Anime]', missing: false });
    expect(stepModelText('/models/cel_fp16_1080p.engine', [onnx])).toEqual({ name: 'cel [Anime]', engine: 'FP16 · 240p to 1080p', missing: true });
    expect(stepModelText('/models/gone_fp16.engine', [onnx])).toEqual({ name: 'gone', engine: 'FP16 · Size unknown', missing: true });
  });
});

describe('findMissingEngineStep', () => {
  const onnx = makeModel({ path: '/models/cel.onnx', name: 'cel', backend: 'onnx' });
  const other = makeModel({ path: '/models/cel_fp16_4k.engine', name: 'cel_fp16_4k', backend: 'tensorrt' });
  const step = (modelPath: string, extra: Record<string, unknown> = {}) => ({ id: 's1', enabled: true, filterType: 'aiModel', modelPath, ...extra });

  it('finds an enabled TensorRT step whose engine was removed, with the ONNX and the old size and precision', () => {
    const missing = findMissingEngineStep([step('/models/cel_bf16_1080p.engine')], [onnx, other], 'tensorrt');
    expect(missing).toMatchObject({ stepId: 's1', enginePath: '/models/cel_bf16_1080p.engine', onnx, precision: 'bf16', size: { kind: 'dynamic', max: { width: 1920, height: 1088 } } });
    // An older engine name says only its precision.
    expect(findMissingEngineStep([step('/models/cel_fp32.engine')], [onnx], 'tensorrt')).toMatchObject({ onnx, precision: 'fp32', size: null });
  });

  it('says nothing when the engine is there, the step is off, or the backend runs ONNX directly', () => {
    expect(findMissingEngineStep([step('/models/cel_fp16_4k.engine')], [onnx, other], 'tensorrt')).toBeNull();
    expect(findMissingEngineStep([step('/models/cel_fp16_1080p.engine', { enabled: false })], [onnx], 'tensorrt')).toBeNull();
    expect(findMissingEngineStep([step('/models/cel_fp16_1080p.engine')], [onnx], 'directml')).toBeNull();
    expect(findMissingEngineStep([step('/models/cel.onnx')], [onnx], 'tensorrt')).toBeNull();
  });

  it('still reports an engine whose ONNX is gone too, without one to build from', () => {
    expect(findMissingEngineStep([step('/models/lost_fp16_1080p.engine')], [onnx], 'tensorrt')).toMatchObject({ onnx: null });
  });
});

describe('hasUnbuiltEngineModel', () => {
  const ai = (modelPath: string, backend?: 'tensorrt' | 'directml' | 'auto') => ({ enabled: true, filterType: 'aiModel', modelPath, backend });

  it('blocks processing while a TensorRT filter still points at an ONNX', () => {
    expect(hasUnbuiltEngineModel([ai('C:/models/m_fp16.onnx')], 'tensorrt')).toBe(true);
    expect(hasUnbuiltEngineModel([ai('C:/models/packages/cat-1-abc/cat-1.ONNX', 'auto')], 'tensorrt')).toBe(true);
  });

  it('allows built engines, ONNX-direct backends and disabled filters', () => {
    expect(hasUnbuiltEngineModel([ai('C:/models/m_fp16.engine')], 'tensorrt')).toBe(false);
    expect(hasUnbuiltEngineModel([ai('C:/models/m_fp16.onnx', 'directml')], 'tensorrt')).toBe(false);
    expect(hasUnbuiltEngineModel([{ ...ai('C:/models/m_fp16.onnx'), enabled: false }], 'tensorrt')).toBe(false);
  });
});

describe('engineStartProblem', () => {
  const onnx = makeModel({ path: '/models/cel.onnx', name: 'cel', backend: 'onnx' });
  const record = (size: import('../../electron/engineCatalog').EngineSize) => ({ precision: 'fp16' as const, size, fileSize: 1, builtAt: 1, sourceOnnxPath: onnx.path, hasBuildRecord: true });
  const static720 = makeModel({ path: '/models/cel_fp16_720p-static.engine', name: 'cel_fp16_720p-static', backend: 'tensorrt', engine: record({ kind: 'static', width: 1280, height: 720 }) });
  const upTo1080 = makeModel({ path: '/models/cel_fp16_1080p.engine', name: 'cel_fp16_1080p', backend: 'tensorrt',
    engine: record({ kind: 'dynamic', min: { width: 240, height: 240 }, opt: { width: 1280, height: 720 }, max: { width: 1920, height: 1088 } }) });
  const step = (modelPath: string, extra: Record<string, unknown> = {}) => ({ id: 's1', enabled: true, filterType: 'aiModel', modelPath, ...extra });
  const hd = { width: 1920, height: 1080 };

  it('blocks a missing engine, in the words of the bar and without its path', () => {
    expect(engineStartProblem([step('/models/cel_fp16_4k.engine')], [onnx], 'tensorrt', hd))
      .toBe('The engine for cel is missing. Use Rebuild engine at the top of the window.');
  });

  it('blocks a deleted diffusion model by name, and passes it while installed', () => {
    const vosr = makeModel({ path: '/models/diffusion/vosr2-1/VOSR2.vkmodel', name: 'VOSR2', backend: 'diffusion' as never });
    expect(engineStartProblem([step(vosr.path)], [onnx], 'tensorrt', hd))
      .toBe('VOSR2 is no longer installed. Install it again in Settings, Models, or pick another model for this step.');
    expect(engineStartProblem([step(vosr.path)], [onnx, vosr], 'tensorrt', hd)).toBeNull();
  });

  it('blocks a first-step engine whose recorded sizes leave the video out', () => {
    expect(engineStartProblem([step(static720.path)], [onnx, static720], 'tensorrt', hd))
      .toBe('The step\'s FP16 · 720p only engine can\'t take 1920x1080 video. Pick or build an engine that covers it.');
    expect(engineStartProblem([step(upTo1080.path)], [onnx, upTo1080], 'tensorrt', { width: 3840, height: 2160 })).toMatch(/can't take 3840x2160 video/);
  });

  it('lets a video through that the engine takes, and does not judge sizes it can\'t know', () => {
    expect(engineStartProblem([step(upTo1080.path)], [onnx, upTo1080], 'tensorrt', hd)).toBeNull();
    expect(engineStartProblem([step(static720.path)], [onnx, static720], 'tensorrt', { width: 1280, height: 720 })).toBeNull();
    // An earlier step may resize; no video; no build record.
    expect(engineStartProblem([{ id: 'c', enabled: true, filterType: 'custom' }, step(static720.path)], [onnx, static720], 'tensorrt', hd)).toBeNull();
    expect(engineStartProblem([step(static720.path)], [onnx, static720], 'tensorrt', null)).toBeNull();
    const old = makeModel({ path: '/models/cel_fp16.engine', name: 'cel_fp16', backend: 'tensorrt', engine: { precision: 'fp16', size: null, fileSize: 1, builtAt: 1, hasBuildRecord: false } });
    expect(engineStartProblem([step(old.path)], [onnx, old], 'tensorrt', hd)).toBeNull();
  });

  it('allows a static engine the padding made a little larger', () => {
    expect(engineTakesSize({ kind: 'static', width: 1920, height: 1088 }, hd)).toBe(true);
    expect(engineTakesSize({ kind: 'static', width: 1920, height: 1088 }, { width: 1280, height: 720 })).toBe(false);
  });
});

describe('diffusion models', () => {
  const diffusion: ModelFile = { id: 'd', name: 'VOSR2', path: '/m/diffusion/vosr2-1/VOSR2.vkmodel', precision: 'FP16', backend: 'diffusion' };

  it('are offered whatever backend is picked, as a model without engines', () => {
    expect(filterModels([diffusion], 'tensorrt')).toEqual([diffusion]);
    expect(filterModels([diffusion], 'directml')).toEqual([diffusion]);
    expect(groupModels([diffusion])).toEqual([{ key: diffusion.path, onnx: diffusion, engines: [] }]);
  });

  it('never ask for an engine build and go by their name in profiles', () => {
    expect(modelNeedsBuild(diffusion, 'tensorrt')).toBe(false);
    expect(hasUnbuiltEngineModel([{ enabled: true, filterType: 'aiModel', modelPath: diffusion.path }], 'tensorrt')).toBe(false);
    expect(getPortableModelName(diffusion.path)).toBe('VOSR2');
    expect(resolvePortableModelName('VOSR2', [diffusion])).toBe(diffusion.path);
    expect(stepModelText(diffusion.path, [diffusion])).toEqual({ name: 'VOSR2', missing: false });
  });

  it('are found in any chain, enabled steps only', () => {
    const vosr = { enabled: true, filterType: 'aiModel', modelPath: diffusion.path };
    const esrgan = { enabled: true, filterType: 'aiModel', modelPath: '/m/esrgan.onnx' };
    expect(diffusionModelIn([[esrgan], [esrgan, vosr]])).toBe('VOSR2');
    expect(diffusionModelIn([[esrgan], [{ ...vosr, enabled: false }]])).toBeNull();
    expect(diffusionModelIn([])).toBeNull();
  });
});

describe('findStaleEngineStep', () => {
  const onnx = makeModel({ path: '/models/cel.onnx', name: 'cel', backend: 'onnx' });
  const engine = makeModel({ path: '/models/cel_fp16_4k.engine', name: 'cel_fp16_4k', backend: 'tensorrt' });
  const step = (modelPath: string, extra: Record<string, unknown> = {}) => ({ id: 's1', enabled: true, filterType: 'aiModel', modelPath, ...extra });

  it('finds an enabled step whose engine is marked for a rebuild, with what rebuilding it needs', () => {
    const stale = findStaleEngineStep([step('/models/cel_fp16_4k.engine')], [onnx, engine], { '/models/cel_fp16_4k.engine': ['failed'] }, 'tensorrt');
    expect(stale).toMatchObject({ stepId: 's1', enginePath: engine.path, onnx, precision: 'fp16', reasons: ['failed'], size: { kind: 'dynamic', max: { width: 3840, height: 2176 } } });
    // Windows separators on one side only still pair.
    expect(findStaleEngineStep([step('\\models\\cel_fp16_4k.engine')], [onnx, engine], { '/models/cel_fp16_4k.engine': ['gpu'] }, 'tensorrt')).toMatchObject({ reasons: ['gpu'] });
  });

  it('counts only the reasons asked for', () => {
    const marks = { '/models/cel_fp16_4k.engine': ['tensorrt', 'driver'] as const };
    expect(findStaleEngineStep([step(engine.path)], [onnx, engine], marks, 'tensorrt', reason => reason === 'failed')).toBeNull();
    expect(findStaleEngineStep([step(engine.path)], [onnx, engine], marks, 'tensorrt', reason => reason === 'driver')).toMatchObject({ reasons: ['driver'] });
  });

  it('says nothing for an unmarked or missing engine, a step that is off, or a backend that runs ONNX', () => {
    const marks = { '/models/cel_fp16_4k.engine': ['failed'] as const };
    expect(findStaleEngineStep([step(engine.path)], [onnx, engine], {}, 'tensorrt')).toBeNull();
    expect(findStaleEngineStep([step(engine.path)], [onnx], marks, 'tensorrt')).toBeNull();
    expect(findStaleEngineStep([step(engine.path, { enabled: false })], [onnx, engine], marks, 'tensorrt')).toBeNull();
    expect(findStaleEngineStep([step(engine.path)], [onnx, engine], marks, 'directml')).toBeNull();
  });
});
