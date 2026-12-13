import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { resolveOnnxPath } from './onnxPath';

const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe('resolveOnnxPath', () => {
  it('finds the ONNX an engine was built from when the build added its precision', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-onnx-path-'));
    temps.push(dir);
    for (const name of ['celformer_fp32.onnx', 'model.onnx']) fs.writeFileSync(path.join(dir, name), '');
    // An FP32-named export built at FP16 (withPrecisionSuffix).
    expect(resolveOnnxPath(path.join(dir, 'celformer_fp32_fp16.engine'))).toBe(path.join(dir, 'celformer_fp32.onnx'));
    expect(resolveOnnxPath(path.join(dir, 'celformer_fp32.engine'))).toBe(path.join(dir, 'celformer_fp32.onnx'));
    expect(resolveOnnxPath(path.join(dir, 'model_bf16.engine'))).toBe(path.join(dir, 'model.onnx'));
    // Engines named for their size range as well.
    expect(resolveOnnxPath(path.join(dir, 'model_fp16_1080p.engine'))).toBe(path.join(dir, 'model.onnx'));
    expect(resolveOnnxPath(path.join(dir, 'celformer_fp32_fp16_720p-static.engine'))).toBe(path.join(dir, 'celformer_fp32.onnx'));
    expect(resolveOnnxPath(path.join(dir, 'celformer_fp32_4k.engine'))).toBe(path.join(dir, 'celformer_fp32.onnx'));
  });
});
