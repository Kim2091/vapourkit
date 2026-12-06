// What a model's output is handed on as: YUV to everything except another
// model, which takes the RGB as it is.

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { createPaths } from './platform/paths';

vi.mock('./logger', () => ({ logger: new Proxy({}, { get: () => vi.fn() }) }));

import { ScriptRenderer, emitsCode, modelFeedsModel, type Filter, type ScriptConfig } from './scriptRenderer';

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
