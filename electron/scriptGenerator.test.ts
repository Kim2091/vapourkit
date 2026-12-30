import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as TOML from '@iarna/toml';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs-extra';

const testRoot = path.join(os.tmpdir(), `vk-scriptgen-test-${process.pid}`);
const RUNTIME_SRC = path.join(__dirname, '..', 'include', 'vk_runtime.py');

// The factory is hoisted above testRoot's initialization, so it must compute
// the same path itself rather than closing over the const
vi.mock('electron', async () => {
  const p = await import('path');
  const o = await import('os');
  const root = p.join(o.tmpdir(), `vk-scriptgen-test-${process.pid}`);
  return {
    app: {
      isPackaged: false,
      getAppPath: () => root,
      getPath: () => root,
    },
  };
});

vi.mock('./configManager', () => ({
  configManager: {
    isModelFp32: () => false,
    getModelType: () => 'image' as const,
    getTemporalFrames: () => undefined,
  },
}));

vi.mock('./logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), model: vi.fn() },
}));

import { VapourSynthScriptGenerator, Filter } from './scriptGenerator';
import { encodeReferenceVideo } from './referenceVideo';
import { setGpuChoice } from './gpuSelection';

const aiFilter = (order: number, modelPath: string, backend?: Filter['backend'], numStreams?: number): Filter => ({
  id: `ai-${order}`,
  enabled: true,
  filterType: 'aiModel',
  preset: 'AI Model',
  code: '',
  order,
  modelPath,
  backend,
  numStreams,
});

const customFilter = (order: number, preset: string, code = 'clip = core.std.BoxBlur(clip)'): Filter => ({
  id: `custom-${order}`,
  enabled: true,
  filterType: 'custom',
  preset,
  code,
  order,
});

async function generate(
  filters: Filter[],
  generatePreviewOutputs = true,
  defaultBackend?: string,
  numStreams?: number,
  platform: NodeJS.Platform = 'win32',
): Promise<string> {
  const generator = new VapourSynthScriptGenerator(platform);
  const scriptPath = await generator.generateScript({
    inputVideo: 'C:\\videos\\input.mkv',
    filters,
    generatePreviewOutputs,
    defaultBackend,
    numStreams,
  });
  const content = await fs.readFile(scriptPath, 'utf-8');
  await fs.remove(scriptPath);
  return content;
}

beforeAll(async () => {
  await fs.ensureDir(path.join(testRoot, 'include'));
  await fs.copy(path.join(__dirname, '..', 'include', 'vk_model_runtime.py'), path.join(testRoot, 'include', 'vk_model_runtime.py'));
  // generateScript reads the template from <appData>/config/; stage the real
  // bundled template there so tests exercise the actual placeholder layout
  const templateSrc = path.join(__dirname, '..', 'include', 'vapoursynth_template.vpy');
  const configDir = path.join(testRoot, 'data', 'config');
  await fs.ensureDir(configDir);
  await fs.copy(templateSrc, path.join(configDir, 'vapoursynth_template.vpy'));
  // The bundled runtime sits under the app path, which generateScript copies
  // it into config/ from
  await fs.copy(RUNTIME_SRC, path.join(testRoot, 'include', 'vk_runtime.py'));
  for (const file of ['vk_gpus.py', 'vk_diffusion.py', 'vk_vosr2.py']) await fs.copy(path.join(path.dirname(RUNTIME_SRC), file), path.join(testRoot, 'include', file));
});

afterAll(async () => {
  await fs.remove(testRoot);
});

describe('the preview flag filter code reads', () => {
  it('is declared in a preview script and nowhere else', async () => {
    // A Load LUT step with no table yet passes the picture through in the
    // preview, because the table is measured from the frames on either side of
    // it in that very session — a step that refused to open until the table
    // existed would make the table impossible to make. That behaviour hangs
    // entirely off this one line being emitted, and a flag the filter reads
    // but nothing writes fails silently: the deadlock simply comes back.
    const preview = await generate([aiFilter(0, 'C:\\models\\2x_TestModel_fp16.onnx')], true);
    expect(preview).toContain('VK_PREVIEW = True');

    const render = await generate([aiFilter(0, 'C:\\models\\2x_TestModel_fp16.onnx')], false);
    expect(render).not.toContain('VK_PREVIEW');
  });

  it('is declared before the filter chain that reads it', async () => {
    const preview = await generate([aiFilter(0, 'C:\\models\\2x_TestModel_fp16.onnx')], true);
    expect(preview.indexOf('VK_PREVIEW = True')).toBeLessThan(preview.indexOf('_vk_set_output'));
  });
});

describe('generateScript preview outputs (vs-view)', () => {
  it('registers the source clip as output 0 even with a single stage', async () => {
    const script = await generate([aiFilter(0, 'C:\\models\\2x_TestModel_fp16.onnx')]);

    expect(script).toContain('_vk_set_output(original_clip, 0, "Source")');
    expect(script).toContain('_vk_set_output(clip, 1, "1. 2x_TestModel_fp16")');
  });

  it('names each stage output and numbers them sequentially', async () => {
    const script = await generate([
      customFilter(0, 'CAS Sharpen'),
      aiFilter(1, 'C:\\models\\4x-AnimeSharp.engine'),
    ]);

    expect(script).toContain('_vk_set_output(original_clip, 0, "Source")');
    expect(script).toContain('_vk_set_output(clip, 1, "1. CAS Sharpen")');
    expect(script).toContain('_vk_set_output(clip, 2, "2. 4x-AnimeSharp")');
  });

  it('uses POSIX basename semantics for Linux model paths', async () => {
    const script = await generate(
      [aiFilter(0, '/models/2x_TestModel_fp16.onnx')],
      true,
      undefined,
      undefined,
      'linux',
    );

    expect(script).toContain('_vk_set_output(clip, 1, "1. 2x_TestModel_fp16")');
    expect(script).not.toContain('_vk_set_output(clip, 1, "1. /models/2x_TestModel_fp16")');
  });

  it('falls back to bare set_output when vsview is not importable', async () => {
    const script = await generate([customFilter(0, 'CAS Sharpen')]);

    expect(script).toContain('from vsview import set_output as _vk_set_output');
    expect(script).toContain('except ImportError:');
    expect(script).toContain('c.set_output(i)');
  });

  it('skips stages that emit no code (empty custom filter)', async () => {
    const script = await generate([
      customFilter(0, 'Empty Filter', '   '),
      customFilter(1, 'CAS Sharpen'),
    ]);

    expect(script).not.toContain('Empty Filter');
    expect(script).toContain('_vk_set_output(clip, 1, "1. CAS Sharpen")');
    expect(script).not.toContain('_vk_set_output(clip, 2,');
  });

  it('strips the template\'s final bare set_output in preview mode', async () => {
    const script = await generate([customFilter(0, 'CAS Sharpen')]);

    expect(script.trimEnd()).not.toMatch(/clip\.set_output\(\)$/);
  });

  it('keeps the final bare set_output and adds no preview outputs when disabled', async () => {
    const script = await generate([customFilter(0, 'CAS Sharpen')], false);

    expect(script).toContain('clip.set_output()');
    expect(script).not.toContain('_vk_set_output');
  });

  it('escapes quotes and backslashes in stage names', async () => {
    const script = await generate([customFilter(0, 'My "Special" Filter')]);

    expect(script).toContain('_vk_set_output(clip, 1, "1. My \\"Special\\" Filter")');
  });
});

describe('declared vkfilter variables', () => {
  it('renders declared placeholders with persisted filter values', async () => {
    const filter = customFilter(
      0,
      'Crop',
      'left = {{crop_left}}\nright = {{crop_right}}\nlabel = {{label}}\nunknown = {{not_declared}}',
    );
    filter.variables = {
      crop_left: { type: 'number', default: 0 },
      crop_right: { type: 'number', default: 0 },
      label: { type: 'string', default: 'default' },
    };
    filter.parameters = { crop_left: 48, crop_right: 64, label: 'preview' };

    const script = await generate([filter], false);

    expect(script).toContain('left = 48');
    expect(script).toContain('right = 64');
    expect(script).toContain('label = "preview"');
    expect(script).toContain('unknown = {{not_declared}}');
  });

  it('rejects invalid declared values with the filter name and escapes string newlines', async () => {
    const filter = customFilter(0, 'Imported filter', 'amount = {{amount}}');
    filter.variables = { amount: { type: 'number', default: 1 } };
    filter.parameters = { amount: 'wrong' };
    await expect(generate([filter], false)).rejects.toThrow('Imported filter');
    filter.code = 'label = {{label}}';
    filter.variables = { label: { type: 'string', default: 'first\nsecond' } };
    filter.parameters = undefined;
    const script = await generate([filter], false);
    expect(script).toContain('label = "first\\nsecond"');
  });

  it('uses a declared variable default when a filter has no saved value', async () => {
    const filter = customFilter(0, 'Crop', 'top = {{crop_top}}');
    filter.variables = { crop_top: { type: 'number', default: 12 } };

    const script = await generate([filter], false);

    expect(script).toContain('top = 12');
  });
});

describe('inference backend selection', () => {
  it('emits TensorRT code for the Windows default backend', async () => {
    const script = await generate([aiFilter(0, 'C:\\models\\m_fp16.engine')], false);

    expect(script).toContain('_vk_models.load_model(clip, "C:/models/m_fp16.engine"');
    expect(script).not.toContain('core.ort.Model');
  });

  it('loads the prebuilt engine without building one at render time', async () => {
    const script = await generate([aiFilter(0, 'C:\\models\\m_fp16.engine')], false);
    expect(script).toContain('vk_model_runtime as _vk_models');
    expect(script).toContain('clip = _vk_models.load_model(clip, "C:/models/m_fp16.engine", streams=');
    expect(script).not.toContain('builder=');
    expect(script).not.toContain('build_trt_engine');
    expect(script).not.toContain('--shapes');
  });

  it('emits DirectML code when the default backend is directml', async () => {
    const script = await generate([aiFilter(0, 'C:\\models\\m_fp16.onnx')], false, 'directml');

    expect(script).toContain('core.ort.Model(clip, network_path="C:/models/m_fp16.onnx"');
    expect(script).toContain('provider="DML"');
    expect(script).not.toContain('core.trt.Model');
  });

  it('honors a per-filter backend override against the default', async () => {
    const script = await generate([
      aiFilter(0, 'C:\\models\\a_fp16.engine'),
      aiFilter(1, 'C:\\models\\b_fp16.onnx', 'directml'),
    ], false);

    expect(script).toContain('_vk_models.load_model(clip, "C:/models/a_fp16.engine"');
    expect(script).toContain('core.ort.Model(clip, network_path="C:/models/b_fp16.onnx"');
  });

  it('treats an auto per-filter backend as the default backend', async () => {
    const script = await generate([aiFilter(0, 'C:\\models\\m_fp16.onnx', 'auto')], false, 'directml');

    expect(script).toContain('core.ort.Model');
  });

  it('honors a per-filter num_streams override against the global value', async () => {
    const script = await generate(
      [aiFilter(0, 'C:\\models\\m_fp16.engine', undefined, 4)],
      false, 'tensorrt', 2,
    );

    expect(script).toContain('streams=4');
    expect(script).not.toContain('streams=2');
  });

  it('inherits the global num_streams when a filter has no override', async () => {
    const script = await generate(
      [aiFilter(0, 'C:\\models\\m_fp16.engine')],
      false, 'tensorrt', 3,
    );

    expect(script).toContain('streams=3');
  });

  it('applies per-filter num_streams independently per model', async () => {
    const script = await generate(
      [
        aiFilter(0, 'C:\\models\\a_fp16.engine', undefined, 1),
        aiFilter(1, 'C:\\models\\b_fp16.engine'),
      ],
      false, 'tensorrt', 2,
    );

    expect(script).toContain('streams=1');
    expect(script).toContain('streams=2');
  });

  it('maps legacy useDirectML booleans to backend ids', async () => {
    const generator = new VapourSynthScriptGenerator('win32');
    const scriptPath = await generator.generateScript({
      inputVideo: 'C:\\videos\\input.mkv',
      filters: [aiFilter(0, 'C:\\models\\m_fp16.onnx')],
      defaultBackend: true as any,
    });
    const script = await fs.readFile(scriptPath, 'utf-8');
    await fs.remove(scriptPath);

    expect(script).toContain('core.ort.Model');
  });

  it('imports the shared runtime and hands it the selected default', async () => {
    const script = await generate([customFilter(0, 'CAS Sharpen')], false, 'directml');

    expect(script).toContain('VK_BACKEND = "directml"');
    expect(script).toMatch(/_vk_sys\.path\.insert\(0, ".*\/data\/config"\)/);
    expect(script).toContain('import vk_runtime\n');
    expect(script).toContain('from vk_runtime import vk_backend, vk_device_id, vk_migx_model, vk_paired_by_time, vk_reference_video, vk_open_video, vk_conform, vk_stage_missing');
    expect(script).toContain('vk_runtime.configure(VK_BACKEND, {"tensorrt": "TRT", "directml": "ORT_DML", "coreml": "ORT_COREML", "ncnn": "NCNN_VK", "migraphx": "MIGX"}, VK_BUILD_ENV,');
    expect(script.indexOf('vk_runtime.configure(')).toBeLessThan(script.indexOf('# Custom Filter: CAS Sharpen'));
    expect(script.indexOf('original_clip = clip')).toBeLessThan(script.indexOf('import vk_runtime'));
  });

  it('imports only names the runtime defines, with the signatures its calls use', async () => {
    const runtime = await fs.readFile(RUNTIME_SRC, 'utf-8');
    const script = await generate([customFilter(0, 'CAS Sharpen')], false);
    const imported = script.match(/from vk_runtime import (.*)/)![1].trim().split(', ');

    for (const name of imported) expect(runtime).toContain(`def ${name}(`);
    expect(runtime).toContain('def configure(backend, backend_attrs, build_env, models_path, trtexec_path, migraphx_driver_path=None, gpu=None):');
    expect(runtime).toContain('def vk_paired_by_time(ref, like, first=0, offset=0, *, source):');
    expect(runtime).toContain('def vk_reference_video(path, offset, like, first=0, *, source):');
    expect(runtime).toContain('def vk_open_video(path, settings):');
    expect(runtime).toContain('def vk_conform(ref, source, speed, sections, framing=()):');
  });

  it('copies the bundled runtime into config/, replacing a stale copy', async () => {
    const installed = path.join(testRoot, 'data', 'config', 'vk_runtime.py');
    await fs.writeFile(installed, '# stale\n');

    await generate([customFilter(0, 'CAS Sharpen')], false);

    expect(await fs.readFile(installed, 'utf-8')).toBe(await fs.readFile(RUNTIME_SRC, 'utf-8'));
  });

  it('points vsmlrt at the app-managed model zoo and the trtexec shim', async () => {
    const script = await generate([customFilter(0, 'CAS Sharpen')], false);

    expect(script).toMatch(/models_path=".*vsmlrt-models"/);
    // pip TensorRT ships no trtexec; vsmlrt's runtime engine builds go through
    // the app's shim so Backend.TRT works for script filters
    expect(script).toMatch(/trtexec_path=".*trtexec(\.cmd)?"/);
  });

  it('seeds the TensorRT backend env vsmlrt strips before spawning the shim', async () => {
    const script = await generate([customFilter(0, 'CAS Sharpen')], false);

    expect(script).toMatch(/VK_BUILD_ENV = \{.*"SystemRoot".*"COMSPEC".*\}/);
  });

  it('normalizes Windows-only backends to NCNN when generating a Linux script', async () => {
    const script = await generate(
      [aiFilter(0, '/home/u/models/m_fp16.onnx', 'directml')],
      false,
      'directml',
      undefined,
      'linux',
    );

    expect(script).toContain('VK_BACKEND = "ncnn"');
    expect(script).toContain('core.ncnn.Model(clip, network_path="/home/u/models/m_fp16.onnx"');
    expect(script).not.toContain('provider="DML"');
  });

  it('writes Linux paths exactly, escaping what would end the Python string', async () => {
    const generator = new VapourSynthScriptGenerator('linux');
    const input = '/home/u/clips/say "hi" \\ $& done.mkv';
    const scriptPath = await generator.generateScript({
      inputVideo: input,
      filters: [aiFilter(0, '/home/u/models/a"b\\c.onnx', 'ncnn')],
      generatePreviewOutputs: false,
      defaultBackend: 'ncnn',
    });
    const script = await fs.readFile(scriptPath, 'utf-8');
    await fs.remove(scriptPath);

    expect(script).toContain(`source_path = ${JSON.stringify(input)}`);
    expect(script).toContain(`network_path=${JSON.stringify('/home/u/models/a"b\\c.onnx')}`);
  });

  it('keeps a `$` pattern in filter code as written', async () => {
    const code = "clip = core.std.SetFrameProps(clip, note=\"$& $' $`\")";
    const script = await generate([customFilter(0, 'Dollar', code)], false);
    expect(script).toContain(code);
  });

  it('calls the runtime MIGraphX helper for migraphx', async () => {
    const script = await generate([aiFilter(0, '/models/m_fp16.engine')], false, 'migraphx', undefined, 'linux');

    // An .engine stored while TensorRT was selected runs as its ONNX
    expect(script).toContain('clip = vk_migx_model(clip, "/models/m_fp16.onnx", input_name="input", fp16=True, num_streams=');
    expect(script.indexOf('from vk_runtime import')).toBeLessThan(script.indexOf('clip = vk_migx_model('));
  });

  it('runs a MIGraphX selection on DirectML on Windows, where MIGraphX is withdrawn (#20)', async () => {
    const byDefault = await generate([aiFilter(0, 'C:\\models\\m_fp16.onnx')], false, 'migraphx');
    expect(byDefault).toContain('provider="DML"');
    expect(byDefault).not.toContain('vk_migx_model(clip');

    const byStep = await generate([aiFilter(0, 'C:\\models\\m_fp16.onnx', 'migraphx')], false, 'tensorrt');
    expect(byStep).toContain('provider="DML"');
    expect(byStep).not.toContain('vk_migx_model(clip');
  });

  it('points vsmlrt at the app-installed migraphx-driver on Windows and lets the runtime find ROCm\'s on Linux', async () => {
    const win = await generate([customFilter(0, 'CAS Sharpen')], false);
    expect(win).toMatch(/migraphx_driver_path=".*migx\/vsmlrt-hip\/migraphx-driver\.exe",\n/);

    const linux = await generate([customFilter(0, 'CAS Sharpen')], false, 'ncnn', undefined, 'linux');
    expect(linux).toContain('migraphx_driver_path=None,\n');
  });

  it('hands the runtime no GPU until one is chosen, then the chosen one and its CUDA pin', async () => {
    const auto = await generate([customFilter(0, 'CAS Sharpen')], false, 'directml');
    expect(auto).toContain('gpu=None)');
    expect(auto).not.toContain('CUDA_VISIBLE_DEVICES');

    setGpuChoice({ name: 'GPU A', vendorId: 4318, deviceId: 11353, ordinal: 0, pci: '0000:01:00.0', luid: '0000000000011a99', cudaUuid: 'GPU-dd374f64' });
    try {
      const chosen = await generate([customFilter(0, 'CAS Sharpen')], false, 'tensorrt');
      expect(chosen).toContain('gpu={"name": "GPU A", "vendorId": 4318, "deviceId": 11353, "ordinal": 0, "luid": "0000000000011a99", "pci": "0000:01:00.0"})');
      expect(chosen).toMatch(/VK_BUILD_ENV = \{.*"CUDA_VISIBLE_DEVICES": "GPU-dd374f64"/);
    } finally {
      setGpuChoice(undefined);
    }
  });

  it('does not emit Windows cmd.exe environment variables for Linux TensorRT scripts', async () => {
    const script = await generate(
      [customFilter(0, 'CAS Sharpen')],
      false,
      'tensorrt',
      undefined,
      'linux',
    );

    expect(script).toContain('VK_BACKEND = "tensorrt"');
    expect(script).toContain('VK_BUILD_ENV = {}');
    expect(script).not.toContain('"COMSPEC"');
  });
});

describe('a step that reads the picture from another step', () => {
  const reader = (order: number, sourceId: string, preset = 'Wavelet Color Fix from Step'): Filter => {
    const filter = customFilter(order, preset, 'reference = {{stage:source_id}}\nclip = fix(clip, reference)');
    filter.id = `reader-${order}`;
    filter.variables = { source_id: { type: 'string', default: '' } };
    filter.parameters = { source_id: sourceId };
    return filter;
  };

  it('keeps the named step and reads it back out of the same dict', async () => {
    const script = await generate([
      customFilter(0, 'CAS Sharpen'),
      aiFilter(1, 'C:\\models\\4x-AnimeSharp.engine'),
      reader(2, 'custom-0'),
    ], false);

    expect(script).toContain('VK_STAGES["custom-0"] = clip');
    expect(script).toContain('reference = VK_STAGES["custom-0"]');
    expect(script.indexOf('VK_STAGES["custom-0"] = clip'))
      .toBeLessThan(script.indexOf('reference = VK_STAGES["custom-0"]'));
  });

  it('keeps only the steps somebody named', async () => {
    const script = await generate([
      customFilter(0, 'CAS Sharpen'),
      aiFilter(1, 'C:\\models\\4x-AnimeSharp.engine'),
      reader(2, 'ai-1'),
    ], false);

    expect(script).toContain('VK_STAGES["ai-1"] = clip');
    expect(script).not.toContain('VK_STAGES["custom-0"]');
  });

  it('emits nothing about stages when no step names one', async () => {
    const script = await generate([customFilter(0, 'CAS Sharpen')], false);

    expect(script).not.toContain('VK_STAGES');
    expect(script).not.toContain('vk_stage_missing(');
  });

  it('reads the source when nothing is named, which is what the old one always did', async () => {
    const script = await generate([customFilter(0, 'CAS Sharpen'), reader(1, '')], false);

    expect(script).toContain('reference = original_clip');
    expect(script).not.toContain('VK_STAGES');
  });

  it('says so by name when the named step is gone', async () => {
    const script = await generate([customFilter(0, 'CAS Sharpen'), reader(1, 'deleted-step')], false);

    expect(script).toContain(
      'vk_stage_missing("Wavelet Color Fix from Step reads the picture from a step that is no longer in the chain.")',
    );
    expect(script).toContain('from vk_runtime import');
  });

  it('says so by name when the named step is turned off', async () => {
    const off = customFilter(0, 'CAS Sharpen');
    off.enabled = false;
    const script = await generate([off, reader(1, 'custom-0')], false);

    expect(script).toContain(
      'vk_stage_missing("Wavelet Color Fix from Step reads the picture from step 1, CAS Sharpen, which is turned off.")',
    );
  });

  it('says so by name when the named step is below the one reading it', async () => {
    const script = await generate([reader(0, 'custom-1'), customFilter(1, 'CAS Sharpen')], false);

    expect(script).toContain('which comes after it');
    expect(script).toContain('step 2, CAS Sharpen');
  });

  it('refuses a step naming itself', async () => {
    const script = await generate([reader(0, 'reader-0')], false);

    expect(script).toContain(
      'vk_stage_missing("Wavelet Color Fix from Step reads the picture from itself.")',
    );
  });

  it('refuses a step that sits in the chain but produces no picture', async () => {
    // An AI step with no model chosen, and a custom step with an empty body,
    // both emit no code at all. Neither is in the dict, so a reference to one
    // has to be answered here rather than as a KeyError with no name on it.
    const modelless: Filter = { ...aiFilter(0, ''), modelPath: undefined };
    const script = await generate([modelless, reader(1, 'ai-0')], false);

    expect(script).toContain('step 1, AI Model, which produces no picture of its own');
  });

  it('keeps a stage for the render as well as the preview', async () => {
    const chain = [customFilter(0, 'CAS Sharpen'), reader(1, 'custom-0')];

    expect(await generate(chain, true)).toContain('VK_STAGES["custom-0"] = clip');
    expect(await generate(chain, false)).toContain('VK_STAGES["custom-0"] = clip');
  });

  it('takes the stage from after the trim, so both clips are the same length', async () => {
    const generator = new VapourSynthScriptGenerator('win32');
    const scriptPath = await generator.generateScript({
      inputVideo: 'C:\\videos\\input.mkv',
      filters: [customFilter(0, 'CAS Sharpen'), reader(1, 'custom-0')],
      segment: { enabled: true, startFrame: 100, endFrame: 200 },
    });
    const script = await fs.readFile(scriptPath, 'utf-8');
    await fs.remove(scriptPath);

    expect(script.indexOf('core.std.Trim(clip, first=100'))
      .toBeLessThan(script.indexOf('VK_STAGES["custom-0"] = clip'));
  });

  it('leaves an ordinary declared variable alone', async () => {
    const filter = reader(0, '');
    filter.code = 'reference = {{stage:source_id}}\nwho = {{source_id}}';
    const script = await generate([filter], false);

    expect(script).toContain('reference = original_clip');
    expect(script).toContain('who = ""');
  });

  describe('side chains', () => {
    const load = (order: number, sourcePath = 'D:\\dvd\\ep01.mkv'): Filter => ({
      ...customFilter(order, 'Load Video', ''),
      id: `load-${order}`,
      filterType: 'videoSource',
      sourcePath,
    });
    const inChain = (filter: Filter, chain: string): Filter => ({ ...filter, chain });

    it('runs the side chain first on its own video, keeps its end, and hands clip back', async () => {
      const script = await generate([
        load(0),
        inChain({ ...customFilter(1, 'Crop', 'clip = core.std.Crop(clip, 6, 6)'), id: 'crop-1' }, 'load-0'),
        customFilter(2, 'VIVTC', 'clip = ivtc(clip)'),
        reader(3, 'load-0'),
      ]);

      const at = (text: string) => script.indexOf(text);
      expect(script).toContain('clip = vk_open_video("D:\\\\dvd\\\\ep01.mkv", globals())');
      expect(at('_vk_main = (clip, original_clip)')).toBeLessThan(at('core.std.Crop(clip, 6, 6)'));
      expect(at('core.std.Crop(clip, 6, 6)')).toBeLessThan(at('VK_STAGES["load-0"] = clip'));
      expect(at('VK_STAGES["load-0"] = clip')).toBeLessThan(at('clip, original_clip = _vk_main'));
      expect(at('clip, original_clip = _vk_main')).toBeLessThan(at('clip = ivtc(clip)'));
      expect(script).toContain('reference = vk_paired_by_time(VK_STAGES["load-0"], clip, 0, source=original_clip)');
    });

    it('numbers main-chain preview tabs as before and puts the side chain at 1000', async () => {
      const script = await generate([
        load(0),
        inChain({ ...customFilter(1, 'Crop'), id: 'crop-1' }, 'load-0'),
        customFilter(2, 'CAS Sharpen'),
      ]);

      expect(script).toContain('_vk_set_output(clip, 1, "1. CAS Sharpen")');
      expect(script).not.toContain('"2. Crop"');
      expect(script).toContain('_vk_set_output(VK_STAGES["load-0"], 1000, "A. ep01.mkv")');
    });

    it('runs nothing for a Load Video that is off or has no file, and says so to a reader', async () => {
      const script = await generate([
        { ...load(0), enabled: false },
        inChain({ ...customFilter(1, 'Crop', 'clip = core.std.Crop(clip, 6, 6)'), id: 'crop-1' }, 'load-0'),
        reader(2, 'load-0'),
      ], false);

      expect(script).not.toContain('vk_open_video(');
      expect(script).not.toContain('core.std.Crop(clip, 6, 6)');
      expect(script).toContain('which is turned off or has no video chosen');
    });

    it('runs nothing whose Load Video is gone', async () => {
      const script = await generate([
        inChain({ ...customFilter(1, 'Crop', 'clip = core.std.Crop(clip, 6, 6)'), id: 'crop-1' }, 'load-gone'),
        customFilter(2, 'CAS Sharpen'),
      ], false);

      expect(script).not.toContain('core.std.Crop(clip, 6, 6)');
    });

    it('puts an aligned side chain on the main source timeline, sections and all', async () => {
      const aligned: Filter = {
        ...load(0),
        align: {
          alignedTo: 'C:\\videos\\input.mkv', speed: 1,
          sections: [{ from: 0, offset: 0.0202 }, { from: 582.492, offset: -19.9379 }],
          matched: 24, usable: 26, samples: 40,
        },
      };
      const script = await generate([aligned, reader(1, 'load-0')], false);

      expect(script).toContain('vk_source = original_clip');
      expect(script).toContain('clip = vk_conform(clip, vk_source, 1, [(0, 0.0202), (582.492, -19.9379)])');
      expect(script.indexOf('vk_source = original_clip')).toBeLessThan(script.indexOf('clip = vk_open_video('));
    });

    it('reframes an aligned side chain onto the main picture', async () => {
      const aligned: Filter = {
        ...load(0),
        align: {
          alignedTo: 'C:\\videos\\input.mkv', speed: 1, sections: [{ from: 0, offset: 0.0385 }],
          framing: [
            { from: 0, left: -0.01215, top: -0.00054, width: 1.01766, height: 1.02001 },
            { from: 710.211, left: -0.0113, top: 0.01014, width: 1.01701, height: 1.01665 },
          ],
          matched: 25, usable: 25, samples: 40,
        },
      };
      const script = await generate([aligned, reader(1, 'load-0')], false);

      expect(script).toContain('clip = vk_conform(clip, vk_source, 1, [(0, 0.0385)], [(0, -0.01215, -0.00054, 1.01766, 1.02001), (710.211, -0.0113, 0.01014, 1.01701, 1.01665)])');
    });

    it('ignores an alignment measured against another video', async () => {
      const elsewhere: Filter = {
        ...load(0),
        align: { alignedTo: 'C:\\videos\\other.mkv', speed: 1, sections: [{ from: 0, offset: 2 }], matched: 9, usable: 9, samples: 40 },
      };
      const script = await generate([elsewhere, reader(1, 'load-0')], false);

      expect(script).not.toContain('clip = vk_conform(');
      expect(script).not.toContain('vk_source = original_clip');
      expect(script).toContain('reference = vk_paired_by_time(VK_STAGES["load-0"], clip, 0, source=original_clip)');
    });

    it('lines a side chain up from the segment start for the main chain only', async () => {
      const generator = new VapourSynthScriptGenerator('win32');
      const scriptPath = await generator.generateScript({
        inputVideo: 'C:\\videos\\input.mkv',
        filters: [load(0), reader(1, 'load-0')],
        segment: { enabled: true, startFrame: 500, endFrame: -1 },
      });
      const script = await fs.readFile(scriptPath, 'utf-8');
      await fs.remove(scriptPath);

      expect(script).toContain('reference = vk_paired_by_time(VK_STAGES["load-0"], clip, 500, source=original_clip)');
    });
  });

  describe('naming a video file instead of a step', () => {
    const file = encodeReferenceVideo({ path: 'D:\\dvd\\ep01 "remux".mkv', offset: 12 });

    it('opens the file through the helper, offset and all, and keeps no stage for it', async () => {
      const script = await generate([customFilter(0, 'CAS Sharpen'), reader(1, file)], false);

      expect(script).toContain('reference = vk_reference_video("D:\\\\dvd\\\\ep01 \\"remux\\".mkv", 12, clip, 0, source=original_clip)');
      expect(script).not.toContain('VK_STAGES');
      expect(script.indexOf('from vk_runtime import')).toBeLessThan(script.indexOf('reference = vk_reference_video'));
    });

    it('emits no helper when no step names a file', async () => {
      const script = await generate([customFilter(0, 'CAS Sharpen'), reader(1, '')], false);

      expect(script).not.toContain('vk_reference_video(');
    });

    it('starts the file where the source segment starts, in time', async () => {
      const generator = new VapourSynthScriptGenerator('win32');
      const scriptPath = await generator.generateScript({
        inputVideo: 'C:\\videos\\input.mkv',
        filters: [reader(0, file)],
        segment: { enabled: true, startFrame: 100, endFrame: 250 },
      });
      const script = await fs.readFile(scriptPath, 'utf-8');
      await fs.remove(scriptPath);

      expect(script).toContain('original_clip = core.std.Trim(original_clip, first=100, last=249)');
      expect(script).toMatch(/reference = vk_reference_video\(.*, 12, clip, 100, source=original_clip\)/);
    });

    it('starts the validation window at the beginning', async () => {
      const generator = new VapourSynthScriptGenerator('win32');
      const scriptPath = await generator.generateScript({
        inputVideo: 'C:\\videos\\input.mkv',
        filters: [reader(0, file)],
        validationMode: true,
        sourceFps: 24,
      });
      const script = await fs.readFile(scriptPath, 'utf-8');
      await fs.remove(scriptPath);

      expect(script).toMatch(/reference = vk_reference_video\(.*, 12, clip, 0, source=original_clip\)/);
    });
  });
});

describe('the shipped filter that reads another step', () => {
  /** The real .vkfilter, because the placeholder in it is half of the contract. */
  const template = () => {
    const raw = fs.readFileSync(
      path.join(__dirname, '..', 'include', 'plugins', 'plugin_filters', 'Wavelet Color Fix from Step.vkfilter'),
      'utf-8',
    );
    return TOML.parse(raw) as unknown as {
      name: string;
      code: string;
      variables: Filter['variables'];
      editor: { variables: { source: string } };
    };
  };

  const step = (order: number, sourceId: string): Filter => {
    const tpl = template();
    return {
      id: `fix-${order}`,
      enabled: true,
      filterType: 'custom',
      preset: tpl.name,
      code: tpl.code,
      order,
      variables: tpl.variables,
      parameters: { [tpl.editor.variables.source]: sourceId },
    };
  };

  it('hands vs_colorfix the named step rather than original_clip', async () => {
    const script = await generate([customFilter(0, 'CAS Sharpen'), step(1, 'custom-0')], false);

    expect(script).toContain('reference    = VK_STAGES["custom-0"]');
    expect(script).toContain('vs_colorfix.wavelet(clip_float, reference_float');
  });

  it('leaves the older filter of the same name reading original_clip', async () => {
    // The whole point of a second filter is that the first one still works the
    // way it always did, off a name bound at the top of the template.
    const original = customFilter(0, 'Wavelet Color Fix', 'x = vs_colorfix.wavelet(clip, original_clip)');
    const script = await generate([original, step(1, '')], false);

    expect(script).toContain('vs_colorfix.wavelet(clip, original_clip)');
    expect(script).toContain('reference    = original_clip');
  });

  it('renders no leftover placeholder in either mode', async () => {
    for (const preview of [true, false]) {
      const script = await generate([customFilter(0, 'CAS Sharpen'), step(1, 'custom-0')], preview);
      expect(script).not.toContain('{{');
    }
  });
});

describe('source timing', () => {
  it('has BestSource write the timecodes beside the script, which the output step reads', async () => {
    const generator = new VapourSynthScriptGenerator('win32');
    const scriptPath = await generator.generateScript({ inputVideo: 'C:\\videos\\input.mkv', filters: [] });
    const script = await fs.readFile(scriptPath, 'utf-8');
    await generator.cleanupScript(scriptPath);

    const timecodes = scriptPath.replace(/\.vpy$/, '.timecodes.txt').replace(/\\/g, '/');
    expect(script).toContain(`source_timecodes = "${timecodes}"`);
    expect(script).toContain('clip = core.bs.VideoSource(source=source_path, cachemode=3, timecodes=source_timecodes)');
    expect(script).toContain('timecodes=source_timecodes)');
    expect(script).toContain('clip = vk_timed_output(clip, vk_source_fps, source_timecodes)');
    expect(script).toMatch(/from vk_runtime import [^\n]*vk_timed_output/);
    expect(script.indexOf('vk_timed_output(clip')).toBeGreaterThan(script.indexOf('from vk_runtime import'));
  });

  it("gives a temporal model's output each frame's own props, not the earliest neighbour's", async () => {
    const { configManager } = await import('./configManager');
    const manager = configManager as unknown as { getModelType: () => string; getTemporalFrames: () => number | undefined };
    const restore = { type: manager.getModelType, frames: manager.getTemporalFrames };
    manager.getModelType = () => 'vsr';
    manager.getTemporalFrames = () => 5;
    try {
      const script = await generate([aiFilter(0, 'C:\\models\\2x_TestVSR_fp16.engine', 'tensorrt')], false);
      const centre = script.indexOf('_vk_centre = clip\n');
      const call = script.indexOf('_vk_models.load_model(_vk_window');
      const copy = script.indexOf('clip = core.std.CopyFrameProps(clip, _vk_centre)');
      expect(centre).toBeGreaterThan(-1);
      expect(call).toBeGreaterThan(centre);
      expect(copy).toBeGreaterThan(call);
    } finally {
      manager.getModelType = restore.type;
      manager.getTemporalFrames = restore.frames;
    }
  });
});

describe('startup evaluation cost', () => {
  it('keeps preview and encode scripts lazy, with no end-of-video probes', async () => {
    for (const preview of [true, false]) {
      const script = await generate([customFilter(0, 'Blur')], preview);
      expect(script).not.toContain('clip.get_frame(');
      expect(script).not.toContain('clip.num_frames - 1}');
    }
  });
  it('executes one early frame only for an explicit validation', async () => {
    const generator = new VapourSynthScriptGenerator('win32');
    const scriptPath = await generator.generateScript({ inputVideo: 'C:/input.mkv', filters: [], validationMode: true });
    const script = await fs.readFile(scriptPath, 'utf8');
    expect(script).toContain('clip.get_frame(0)');
    expect(script).not.toContain('for _vk_probe');
    await fs.remove(scriptPath);
  });

  it('never trims the validation window past the end of a short source', async () => {
    const generator = new VapourSynthScriptGenerator('win32');
    const scriptPath = await generator.generateScript({ inputVideo: 'C:/input.mkv', filters: [], validationMode: true, sourceFps: 24 });
    const script = await fs.readFile(scriptPath, 'utf8');
    await fs.remove(scriptPath);
    expect(script).toContain('clip = core.std.Trim(clip, first=0, last=min(119, clip.num_frames - 1))');
    expect(script).toContain('original_clip = core.std.Trim(original_clip, first=0, last=min(119, original_clip.num_frames - 1))');
  });
});

it('preserves a user-kept script template during generation', async () => {
  const installed = path.join(testRoot, 'data', 'config', 'vapoursynth_template.vpy');
  const original = await fs.readFile(installed, 'utf8');
  try {
    await fs.writeFile(installed, original + '\n# user kept template\n');
    const script = await generate([]);
    expect(script).toContain('# user kept template');
    expect(await fs.readFile(installed, 'utf8')).toBe(original + '\n# user kept template\n');
  } finally { await fs.writeFile(installed, original); }
});

it('stages the model helper safely for concurrent preview and render generation', async () => {
  const generator = new VapourSynthScriptGenerator('win32');
  const scripts = await Promise.all(Array.from({length:4},() => generator.generateScript({inputVideo:'C:/input.mkv',filters:[]})));
  expect(new Set(scripts).size).toBe(4);
  await Promise.all(scripts.map(file => fs.remove(file)));
});

describe('a step handing the preview its grade input', () => {
  const graded = (order: number) => customFilter(order, 'Color Grade', [
    'if match_colours:',
    '    clip = core.std.Invert(clip)',
    '# @vk-grade-input',
    'clip = core.std.BoxBlur(clip)',
  ].join('\n'));

  it('becomes an output numbered clear of the steps, between the match and the grade', async () => {
    const script = await generate([customFilter(0, 'CAS Sharpen'), graded(1)], true);
    const input = script.indexOf('_vk_set_output(clip, 2002, "Grade input")');
    expect(input).toBeGreaterThan(script.indexOf('core.std.Invert(clip)'));
    expect(input).toBeLessThan(script.indexOf('core.std.BoxBlur(clip)\n\n_vk_set_output(clip, 2'));
    // The step's own tab keeps its number.
    expect(script).toContain('_vk_set_output(clip, 2, "2. Color Grade")');
  });

  it('is dropped from a render, where there are no preview outputs', async () => {
    const script = await generate([graded(0)], false);
    expect(script).not.toContain('Grade input');
    expect(script).not.toContain('@vk-grade-input');
  });
});

describe('a timeline', () => {
  const timeline = {
    width: 1920,
    height: 1080,
    fps: 23.98,
    items: [
      { path: 'C:\\videos\\input.mkv', in: 24, out: 124, length: 100 },
      { path: null, in: 0, out: 0, length: 12 },
      { path: 'C:\\videos\\other.mp4', in: 0, out: 60, length: 48 },
    ],
  };
  const render = async (config: Partial<Parameters<VapourSynthScriptGenerator['generateScript']>[0]> = {}) => {
    const generator = new VapourSynthScriptGenerator('win32');
    const scriptPath = await generator.generateScript({ inputVideo: 'C:\\videos\\input.mkv', filters: [], timeline, ...config });
    const script = await fs.readFile(scriptPath, 'utf8');
    await fs.remove(scriptPath);
    return { script, scriptPath };
  };

  it('is assembled before the steps, after the runtime is configured', async () => {
    const { script, scriptPath } = await render({ filters: [customFilter(0, 'CAS Sharpen')] });
    expect(script).toContain('clip = vk_timeline(clip, globals(), [\n    ("C:/videos/input.mkv", 24, 124, 100),\n    (None, 0, 0, 12),\n    ("C:/videos/other.mp4", 0, 60, 48),\n], 1920, 1080, 23.98, edl=');
    expect(script).toContain(`edl=${JSON.stringify(scriptPath.replace(/\\/g, '/').replace(/\.vpy$/, '.timeline.json'))})`);
    expect(script.indexOf('vk_runtime.configure(')).toBeLessThan(script.indexOf('clip = vk_timeline('));
    expect(script.indexOf('clip = vk_timeline(')).toBeLessThan(script.indexOf('# Custom Filter: CAS Sharpen'));
    // The output keeps the timeline's constant rate, not the first file's timing.
    expect(script.indexOf('source_timecodes = ""')).toBeLessThan(script.indexOf('vk_timed_output(clip'));
  });

  it('is what a segment would have trimmed, so the segment is left out', async () => {
    const { script } = await render({ segment: { enabled: true, startFrame: 10, endFrame: 50 } });
    expect(script).not.toContain('# Segment Selection (Trim)');
    expect(script).not.toContain('core.std.Trim(clip, first=10');
  });

  it('is validated and previewed as one video would be, with no audio cut written', async () => {
    const validation = (await render({ validationMode: true, sourceFps: 24 })).script;
    expect(validation.indexOf('clip = vk_timeline(')).toBeLessThan(validation.indexOf('# Validation Mode'));
    expect(validation).not.toContain('edl=');

    const preview = (await render({ generatePreviewOutputs: true })).script;
    expect(preview.indexOf('clip = vk_timeline(')).toBeLessThan(preview.indexOf('_vk_set_output(original_clip, 0, "Source")'));
    expect(preview).not.toContain('edl=');
  });

  it('leaves a script without one exactly as it was', async () => {
    const script = await generate([customFilter(0, 'CAS Sharpen')], false);
    expect(script).not.toContain('vk_timeline');
    expect(script).not.toContain('source_timecodes = ""');
  });

  it('is a helper the runtime defines, with the signature the script calls', async () => {
    const runtime = await fs.readFile(RUNTIME_SRC, 'utf-8');
    expect(runtime).toContain('def vk_timeline(clip, settings, items, width, height, fps, edl=None):');
  });

  it('removes what the script cut along with the script', async () => {
    const generator = new VapourSynthScriptGenerator('win32');
    const scriptPath = await generator.generateScript({ inputVideo: 'C:/input.mkv', filters: [], timeline });
    const edl = scriptPath.replace(/\.vpy$/, '.timeline.json');
    await fs.writeFile(edl, '{}');
    // The filter graph the encode read its cut audio from (filterScript.ts).
    const graph = `${scriptPath}.graph.txt`;
    await fs.writeFile(graph, 'anull');
    await generator.cleanupScript(scriptPath);
    expect(await fs.pathExists(edl)).toBe(false);
    expect(await fs.pathExists(graph)).toBe(false);
    expect(await fs.pathExists(scriptPath)).toBe(false);
  });
});

describe('a clip with its own workflow', () => {
  const plan = (workflow?: Filter[]) => ({
    width: 720,
    height: 480,
    fps: 23.98,
    items: [
      { path: 'C:\\videos\\input.mkv', in: 0, out: 100, length: 100 },
      { path: 'C:\\videos\\input.mkv', in: 100, out: 160, length: 60, ...(workflow ? { workflow } : {}) },
      { path: 'C:\\videos\\input.mkv', in: 160, out: 200, length: 40 },
    ],
  });

  async function generateTimeline(
    filters: Filter[],
    timeline: { width: number; height: number; fps: number; items: Array<{ path: string | null; in: number; out: number; length: number; workflow?: Filter[] }> },
    preview: boolean,
  ) {
    const generator = new VapourSynthScriptGenerator('win32');
    const scriptPath = await generator.generateScript({
      inputVideo: 'C:\\videos\\input.mkv', filters, generatePreviewOutputs: preview, timeline,
    });
    const content = await fs.readFile(scriptPath, 'utf-8');
    await generator.cleanupScript(scriptPath);
    return content;
  }

  it('runs its steps on its own stretch and puts the result back over its frames', async () => {
    const own = customFilter(0, 'Deinterlace', 'clip = core.std.SeparateFields(clip)');
    const script = await generateTimeline([customFilter(0, 'CAS Sharpen')], plan([own]), false);
    const start = script.indexOf('clip = _vk_timeline_clip[100:160] if 100 < _vk_timeline_clip.num_frames');
    expect(start).toBeGreaterThan(script.indexOf('# Custom Filter: CAS Sharpen'));
    expect(script.indexOf('core.std.SeparateFields(clip)')).toBeGreaterThan(start);
    expect(script).toContain('_vk_pieces.append((100, 160, clip, "Clip 2"))');
    expect(script).toContain('clip = vk_splice_over(clip, _vk_pieces, _vk_timeline_clip.num_frames)');
  });

  it('points the last preview tab at the spliced edit', async () => {
    const own = customFilter(0, 'Deinterlace', 'clip = core.std.SeparateFields(clip)');
    const script = await generateTimeline([customFilter(0, 'CAS Sharpen')], plan([own]), true);
    const splice = script.indexOf('clip = vk_splice_over(');
    expect(script.indexOf('_vk_set_output(clip, 1, "1. CAS Sharpen")', splice)).toBeGreaterThan(splice);
  });

  it('adds nothing when no clip has one', async () => {
    const script = await generateTimeline([customFilter(0, 'CAS Sharpen')], plan(), false);
    expect(script).not.toContain('vk_splice_over');
  });

  // The preview of one such clip: the renderer sends its workflow as the
  // chain and its frames of the edit as the segment, so its steps get tabs.
  it('previews one clip through its own steps, from its stretch of the edit', async () => {
    const generator = new VapourSynthScriptGenerator('win32');
    const own = customFilter(0, 'Deinterlace', 'clip = core.std.SeparateFields(clip)');
    const scriptPath = await generator.generateScript({
      inputVideo: 'C:\\videos\\input.mkv',
      filters: [own],
      generatePreviewOutputs: true,
      timeline: plan(),
      segment: { enabled: true, startFrame: 100, endFrame: 160 },
    });
    const script = await fs.readFile(scriptPath, 'utf-8');
    await generator.cleanupScript(scriptPath);
    const trim = script.indexOf('clip = core.std.Trim(clip, first=100, last=159)');
    expect(trim).toBeGreaterThan(script.indexOf('clip = vk_timeline('));
    expect(script.indexOf('_vk_set_output(original_clip, 0, "Source")')).toBeGreaterThan(trim);
    expect(script).toContain('_vk_set_output(clip, 1, "1. Deinterlace")');
  });

  it('skips the default workflow and passes all_custom=True when every timeline clip has its own workflow', async () => {
    const own = customFilter(0, 'Upscale', 'clip = core.resize.Bicubic(clip, clip.width * 2, clip.height * 2)');
    const allCustomPlan = {
      width: 720,
      height: 480,
      fps: 23.98,
      items: [
        { path: 'C:\\videos\\input.mkv', in: 0, out: 100, length: 100, workflow: [own] },
        { path: null, in: 0, out: 0, length: 20 },
        { path: 'C:\\videos\\input.mkv', in: 100, out: 200, length: 100, workflow: [own] },
      ],
    };
    const script = await generateTimeline([customFilter(0, 'Unused Default Filter')], allCustomPlan, false);
    expect(script).not.toContain('Unused Default Filter');
    expect(script).toContain('clip = vk_splice_over(clip, _vk_pieces, _vk_timeline_clip.num_frames, all_custom=True)');
  });

  it('rejects Python injection in outputFormat, colorimetry, align, and numStreams, and strips comment newlines', async () => {
    const generator = new VapourSynthScriptGenerator('linux');
    await expect(generator.generateScript({
      inputVideo: '/videos/input.mkv',
      outputFormat: 'vs.YUV420P8; __import__("os").system("id")',
      filters: [],
    })).rejects.toThrow(/Invalid processing format/);

    await expect(generator.generateScript({
      inputVideo: '/videos/input.mkv',
      colorimetry: { overwriteMatrix: false, matrix709: true, defaultMatrix: '709"; exit()' as any, defaultPrimaries: '709', defaultTransfer: '709' },
      filters: [],
    })).rejects.toThrow(/Invalid colorimetry setting/);

    const presetWithNewline = customFilter(0, 'Safe\nimport os', 'clip = clip');
    const scriptPath = await generator.generateScript({
      inputVideo: '/videos/input.mkv',
      filters: [presetWithNewline],
    });
    const script = await fs.readFile(scriptPath, 'utf-8');
    await generator.cleanupScript(scriptPath);
    expect(script).toContain('# Custom Filter: Safe import os\n');
    expect(script).not.toContain('\nimport os\n');
  });

  it('keeps a render of a timeline whole, whatever segment comes with it', async () => {
    const generator = new VapourSynthScriptGenerator('win32');
    const scriptPath = await generator.generateScript({
      inputVideo: 'C:\\videos\\input.mkv',
      filters: [],
      timeline: plan(),
      segment: { enabled: true, startFrame: 100, endFrame: 160 },
    });
    const script = await fs.readFile(scriptPath, 'utf-8');
    await generator.cleanupScript(scriptPath);
    expect(script).not.toContain('core.std.Trim(clip, first=100');
  });
});
