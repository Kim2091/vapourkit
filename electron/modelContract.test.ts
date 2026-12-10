import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { describeModel, parseModelDescriptor, profileFor, type ContractGraph } from './modelContract';
const graph = (channels = 3): ContractGraph => ({ inputs: [{ name: 'pixels', shape: [1, channels, 'h', 'w'], dataType: 'float32' }], outputs: [{ name: 'result', shape: [1, 3, 'oh', 'ow'], dataType: 'float32' }] });
describe('model contract', () => {
  it('keeps tensor types separate from build precision and derives legal stage profiles', () => {
    const c = describeModel(graph(27), { modelType: 'vsr', temporalFrames: 9 });
    expect(c.inputType).toBe('float32');
    expect(profileFor(c, 3840, 2160)).toBe('pixels:1x27x2160x3840');
  });
  it('rejects layouts the RGB adapter cannot interpret, rather than generating plausible flags', () => {
    expect(() => describeModel(graph(6))).toThrow('odd frame');
    expect(() => describeModel(graph(1))).toThrow('channel');
    const multi = graph(); multi.inputs.push({ ...multi.inputs[0], name: 'state' });
    expect(() => describeModel(multi)).toThrow('multiple');
    const five = graph(); five.inputs[0].shape = [1, 5, 3, 'h', 'w'];
    expect(() => describeModel(five)).toThrow('NCHW');
    expect(() => describeModel(graph(15), { temporalFrames: 9 })).toThrow('requires 5');
  });
  it('preserves static dimensions and enforces adapter constraints', () => {
    const g = graph(); g.inputs[0].shape = [1, 3, 480, 640];
    const c = describeModel(g, { spatialMultiple: 8 });
    expect(() => profileFor(c, 1280, 720)).toThrow('fixed');
    expect(() => profileFor(c, 641, 480)).toThrow('divisible');
    expect(profileFor(c, 640, 480)).toBe('pixels:1x3x480x640');
  });
});

describe('a model\'s size rules (.onnx.contract.json)', () => {
  it('reads the spatial multiple and scale, with or without a byte order mark, and drops what is out of range', () => {
    expect(parseModelDescriptor('{ "spatialMultiple": 16, "scale": 2 }')).toEqual({ spatialMultiple: 16, scale: 2 });
    expect(parseModelDescriptor('\uFEFF{ "spatialMultiple": 8 }')).toEqual({ spatialMultiple: 8 });
    expect(parseModelDescriptor('{ "spatialMultiple": 0, "scale": 2.5 }')).toEqual({});
    expect(parseModelDescriptor('{ "spatialMultiple": 512 }')).toEqual({});
    expect(parseModelDescriptor('not json')).toEqual({});
    expect(parseModelDescriptor('null')).toEqual({});
    expect(parseModelDescriptor('')).toEqual({});
  });

  it('is shipped for the FDAT models, which need width and height in multiples of 16', () => {
    // FDAT works on 8x8 windows of a half-size feature map. Checked on the
    // CPU with ONNX Runtime: 48, 64 and 80 run, 33 to 40, 56 and 72 fail in
    // /groups/groups.0/blocks.0/attn/Reshape. The other shipped models take any size.
    const models = path.join(__dirname, '..', 'include', 'models');
    for (const file of ['2x_bndl_animefilm_v1.5_FDAT_fp32.onnx', '2x_bndl_animefilm_v3_1x27xHxW_dyn-HW_fp32_op20.onnx']) {
      expect(fs.existsSync(path.join(models, file))).toBe(true);
      expect(parseModelDescriptor(fs.readFileSync(path.join(models, `${file}.contract.json`), 'utf8'))).toEqual({ spatialMultiple: 16, scale: 2 });
    }
  });
});
