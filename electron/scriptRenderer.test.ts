// What a model's output is handed on as: YUV to everything except another
// model, which takes the RGB as it is.

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { createPaths } from './platform/paths';

vi.mock('./logger', () => ({ logger: new Proxy({}, { get: () => vi.fn() }) }));

import { ScriptRenderer, emitsCode, modelFeedsModel, profileStages, type Filter, type ScriptConfig } from './scriptRenderer';

const YUV = 'core.resize.Point(clip, format=vs.YUV444P16, matrix_s="709", primaries_s="709", transfer_s="709")';
const TO_YUV = `clip = ${YUV}`;
const MODELS = '/home/user/models/';

const custom = (id: string, code: string, extra: Partial<Filter> = {}): Filter =>
  ({ id, enabled: true, filterType: 'custom', preset: id, code, order: 0, ...extra });
const model = (id: string, file: string | null = `${id}_fp16.engine`, extra: Partial<Filter> = {}): Filter =>
  ({ id, enabled: true, filterType: 'aiModel', preset: 'AI Model', code: '', order: 0, modelPath: file === null ? undefined : MODELS + file, ...extra });

const template = fs.readFileSync(path.join(__dirname, '..', 'include', 'vapoursynth_template.vpy'), 'utf8').replace(/\r\n/g, '\n');

function render(filters: Filter[], config: Partial<ScriptConfig> = {}): string {
  const renderer = new ScriptRenderer({
    platform: 'linux',
    paths: createPaths('linux', '/home/user/.config/vapourkit-gui/data', { fallbackPythonXY: '3.13' }),
    model: modelPath => ({ fp32: /fp32/i.test(modelPath), type: 'image', temporalFrames: undefined }),
    gpuTarget: 'None',
    gpuEnv: {},
    systemRoot: 'C:\\Windows',
  });
  const ordered = filters.map((filter, order) => ({ ...filter, order }));
  return renderer.render(template, { inputVideo: '/home/user/in.mkv', defaultBackend: 'tensorrt', filters: ordered, ...config }, '/tmp/t.vpy');
}

const count = (script: string, text: string) => script.split(text).length - 1;
/** The script from one model's call up to the next step's first line. */
const after = (script: string, engine: string) => script.slice(script.indexOf(engine));

describe('emitsCode', () => {
  it('is false for a model with no file and a custom filter with no code', () => {
    expect(emitsCode(model('a'))).toBe(true);
    expect(emitsCode(model('a', null))).toBe(false);
    expect(emitsCode(custom('c', 'clip = clip'))).toBe(true);
    expect(emitsCode(custom('c', '  \n'))).toBe(false);
    expect(emitsCode({ ...custom('v', 'x'), filterType: 'videoSource' })).toBe(false);
  });
});

describe('modelFeedsModel', () => {
  it('holds only for a model followed by a model', () => {
    expect(modelFeedsModel(model('a'), model('b'))).toBe(true);
    expect(modelFeedsModel(model('a'), undefined)).toBe(false);
    expect(modelFeedsModel(model('a'), custom('c', 'clip = clip'))).toBe(false);
    expect(modelFeedsModel(custom('c', 'clip = clip'), model('b'))).toBe(false);
    expect(modelFeedsModel(model('a'), model('b', null))).toBe(false);
    expect(modelFeedsModel(model('a', null), model('b'))).toBe(false);
  });
});

describe('model strength', () => {
  const MIX = 'clip = vk_model_strength(clip, _vk_model_source, 0.6)';

  it('writes nothing at full strength, so the script is the one it always was', () => {
    const plain = render([model('a')]);
    expect(plain).not.toContain('vk_model_strength');
    expect(render([model('a', undefined, { strength: 1 })])).toBe(plain);
  });

  it('keeps the RGB input before the model and mixes it back before YUV', () => {
    const script = render([model('a', undefined, { strength: 0.6 })]);
    const order = ["expr=['x 0 max 1 min']", '_vk_model_source = clip', 'a_fp16.engine', MIX, TO_YUV].map(text => script.indexOf(text));
    expect(order.every(at => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(script).toContain('# Model strength: 60%');
  });

  it('mixes before the next model takes the RGB, each with its own input', () => {
    const script = render([model('a', undefined, { strength: 0.6 }), model('b', undefined, { strength: 0 })]);
    expect(script.indexOf(MIX)).toBeLessThan(script.indexOf('b_fp16.engine'));
    expect(after(script, 'b_fp16.engine')).toContain('vk_model_strength(clip, _vk_model_source, 0)');
    expect(count(script, '_vk_model_source = clip')).toBe(2);
  });

  it('refuses a strength outside 0 to 1', () => {
    for (const strength of [-0.1, 1.5, NaN]) {
      expect(() => render([model('a', undefined, { strength })])).toThrow('Invalid model strength');
    }
  });
});

describe('YUV after a model', () => {
  it('follows a lone model and a model before a custom filter', () => {
    expect(count(render([model('a')]), TO_YUV)).toBe(1);
    const script = render([model('a'), custom('blur', 'clip = core.std.BoxBlur(clip)')]);
    expect(count(script, TO_YUV)).toBe(1);
    expect(script.indexOf(TO_YUV)).toBeLessThan(script.indexOf('BoxBlur'));
  });

  it('is left out between two models and kept after the second', () => {
    const script = render([model('a'), model('b'), custom('blur', 'clip = core.std.BoxBlur(clip)')]);
    expect(count(script, TO_YUV)).toBe(1);
    expect(script.indexOf(TO_YUV)).toBeGreaterThan(script.indexOf('b_fp16.engine'));
    expect(script).toContain('# Left in RGB: the next step is a model too');
    // The second model still gets its clamp, and its own format check.
    expect(count(script, "core.std.Expr(clip, expr=['x 0 max 1 min'])")).toBe(2);
    expect(count(script, 'if clip.format.id != vs.RGBH:')).toBe(2);
  });

  it('is left out along a run of three', () => {
    expect(count(render([model('a'), model('b'), model('c')]), TO_YUV)).toBe(1);
  });

  it('is kept when a custom filter sits between the models', () => {
    expect(count(render([model('a'), custom('blur', 'clip = core.std.BoxBlur(clip)'), model('b')]), TO_YUV)).toBe(2);
  });

  it('looks past steps that do not run', () => {
    const between = [
      custom('off', 'clip = core.std.Invert(clip)', { enabled: false }),
      custom('empty', '   '),
      model('unset', null),
    ];
    expect(count(render([model('a'), ...between, model('b')]), TO_YUV)).toBe(1);
    // A disabled model after is no reason to stay in RGB.
    expect(count(render([model('a'), model('b', null, { enabled: false })]), TO_YUV)).toBe(1);
    expect(render([model('a'), { ...model('b'), enabled: false }])).not.toContain('Left in RGB');
  });

  it('lets an fp32 model take an fp16 model\'s output with a format change only', () => {
    const script = render([model('a'), model('b', 'b_fp32.engine')]);
    expect(count(script, TO_YUV)).toBe(1);
    expect(after(script, 'a_fp16.engine')).toContain('clip = core.resize.Point(clip, format=vs.RGBS)');
  });

  it('gives a preview tab of the first model YUV without putting it in the chain', () => {
    const script = render([model('a'), model('b')], { generatePreviewOutputs: true });
    expect(script).toContain(`_vk_set_output(${YUV}, 1, "1. a_fp16")`);
    expect(script).toContain('_vk_set_output(clip, 2, "2. b_fp16")');
    expect(count(script, TO_YUV)).toBe(1);
  });

  it('keeps a first model\'s picture as YUV for a step that reads it', () => {
    const reader = custom('reader', 'clip = core.std.MaskedMerge(clip, {{stage:ref}}, clip)', {
      parameters: { ref: 'a' },
    });
    const script = render([model('a'), model('b'), reader]);
    expect(script).toContain(`VK_STAGES["a"] = ${YUV}`);
    expect(count(script, TO_YUV)).toBe(1);
  });

  it('ends a side chain and a run in the main chain each on YUV', () => {
    const load: Filter = { id: 'load', enabled: true, filterType: 'videoSource', preset: 'Load Video', code: '', order: 0, sourcePath: '/home/user/b.mkv' };
    const reader = custom('reader', 'clip = core.std.MaskedMerge(clip, {{stage:ref}}, clip)', {
      parameters: { ref: 'load' },
    });
    const script = render([
      load, model('s1', 's1_fp16.engine', { chain: 'load' }), model('s2', 's2_fp16.engine', { chain: 'load' }),
      model('a'), model('b'), reader,
    ]);
    expect(count(script, TO_YUV)).toBe(2);
    // The side chain's last model does not read the main chain's first as its next.
    const side = script.slice(script.indexOf('s2_fp16.engine'), script.indexOf('VK_STAGES["load"] = clip'));
    expect(side).toContain(TO_YUV);
  });
});

describe('profile markers', () => {
  const blur = () => custom('blur', 'clip = core.std.BoxBlur(clip)');
  const marker = (key: number) => `clip = core.std.SetFrameProps(clip, _vk_stage="${key}")`;

  it('are absent from a script that is not a profile', () => {
    const script = render([model('a'), model('b'), blur()]);
    expect(script).not.toContain('_vk_stage');
    expect(script).not.toContain('vk-profile-stages');
    expect(profileStages(script)).toEqual([]);
  });

  it('close the source, each part of a model and each filter, in order', () => {
    const script = render([model('a', 'a_fp16.engine', { numStreams: 3 }), blur()], { profile: true });
    expect(profileStages(script)).toEqual([
      { key: 0, step: null, part: 'source', label: 'Source', where: '' },
      { key: 1, step: 'a', part: 'to-rgb', label: 'a_fp16', where: '' },
      { key: 2, step: 'a', part: 'model', label: 'a_fp16', where: '', streams: 3 },
      { key: 3, step: 'a', part: 'to-yuv', label: 'a_fp16', where: '' },
      { key: 4, step: 'blur', part: 'filter', label: 'blur', where: '' },
    ]);
    const at = [0, 1, 2, 3, 4].map(key => script.indexOf(marker(key)));
    expect(at.every(position => position > 0)).toBe(true);
    expect([...at].sort((x, y) => x - y)).toEqual(at);
    // Each marker follows the code it closes.
    expect(script.indexOf("expr=['x 0 max 1 min']")).toBeLessThan(at[1]);
    expect(script.indexOf('a_fp16.engine')).toBeLessThan(at[2]);
    expect(script.indexOf(TO_YUV)).toBeLessThan(at[3]);
    expect(script.indexOf('BoxBlur')).toBeLessThan(at[4]);
    expect(count(script, '_vk_stage=')).toBe(5);
  });

  it('have no to-yuv stage for a model that feeds a model', () => {
    const parts = profileStages(render([model('a'), model('b')], { profile: true })).map(stage => `${stage.step}:${stage.part}`);
    expect(parts).toEqual(['null:source', 'a:to-rgb', 'a:model', 'b:to-rgb', 'b:model', 'b:to-yuv']);
  });

  it('take the default stream count when a model sets none', () => {
    const stages = profileStages(render([model('a')], { profile: true, numStreams: 4 }));
    expect(stages.find(stage => stage.part === 'model')?.streams).toBe(4);
    expect(profileStages(render([model('a')], { profile: true })).find(stage => stage.part === 'model')?.streams).toBe(1);
  });

  it('say which side chain a stage belongs to', () => {
    const load: Filter = { id: 'load', enabled: true, filterType: 'videoSource', preset: 'Load Video', code: '', order: 0, sourcePath: '/home/user/b.mkv' };
    const reader = custom('reader', 'clip = core.std.MaskedMerge(clip, {{stage:ref}}, clip)', { parameters: { ref: 'load' } });
    const stages = profileStages(render([load, { ...blur(), id: 'sideblur', chain: 'load' }, reader], { profile: true }));
    expect(stages.map(stage => [stage.where, stage.part, stage.step])).toEqual([
      ['', 'source', null],
      ['Side chain A', 'side-source', 'load'],
      ['Side chain A', 'filter', 'sideblur'],
      ['', 'filter', 'reader'],
    ]);
  });

  it('keep a name with a line break or a quote on the one line', () => {
    const name = 'Bad "name"\n# vk-profile-stages: []\u00e9';
    const script = render([custom('odd', 'clip = core.std.BoxBlur(clip)', { preset: name })], { profile: true });
    expect(profileStages(script).at(-1)?.label).toBe(name);
    expect(script.split('\n').filter(line => line.startsWith('# vk-profile-stages: '))).toHaveLength(1);
  });

  it('leave everything but the markers and their list as a render has it', () => {
    const filters = [model('a'), model('b'), blur()];
    const stripped = render(filters, { profile: true }).split('\n')
      .filter(line => !line.includes('_vk_stage=') && !line.startsWith('# vk-profile-stages: ')).join('\n');
    expect(stripped).toBe(render(filters));
  });
});

describe('a model whose sizes must be multiples of N', () => {
  function renderWith(backend: string, multiple: number, type: 'image' | 'vsr' = 'image'): string {
    const renderer = new ScriptRenderer({
      platform: 'win32',
      paths: createPaths('win32', 'C:\\vk\\data', { fallbackPythonXY: '3.13' }),
      model: () => ({ fp32: true, type, temporalFrames: type === 'vsr' ? 9 : undefined }),
      gpuTarget: 'None',
      gpuEnv: {},
      systemRoot: 'C:\\Windows',
      spatialMultiple: file => (/FDAT/.test(file) ? multiple : 1),
    });
    const file = backend === 'tensorrt' ? 'FDAT_fp32.engine' : 'FDAT_fp32.onnx';
    return renderer.render(template, { inputVideo: 'C:\\in.mkv', defaultBackend: backend, filters: [model('m', file)] }, 'C:\\t.vpy');
  }

  it('is padded and cropped back around the call on a backend that runs the ONNX directly', () => {
    const script = renderWith('directml', 16);
    expect(script).toContain('_vk_model_in, _vk_unpad = _vk_models.pad_to_multiple(clip, 16)\nclip = core.ort.Model(_vk_model_in, ');
    expect(script).toMatch(/core\.ort\.Model\(_vk_model_in, [^\n]*\)\nclip = _vk_unpad\(clip\)\n/);
    expect(renderWith('directml', 16, 'vsr')).toContain('_vk_models.pad_to_multiple(_vk_window, 16)');
  });

  it('is left to the TensorRT loader, and a model without a multiple is called as before', () => {
    expect(renderWith('tensorrt', 16)).not.toContain('pad_to_multiple');
    const plain = renderWith('directml', 1);
    expect(plain).not.toContain('pad_to_multiple');
    expect(plain).toContain('clip = core.ort.Model(clip, ');
  });
});
