// Golden scripts: what the generator writes for a fixed set of configurations,
// on each target platform, compared byte for byte with the committed files in
// electron/__golden__/scripts/. Any change to a generated script shows up as
// a diff to review, and every script must compile as Python.
//
// Paths that depend on the machine running the test (the temp root, the
// script's random name) are replaced with placeholders before comparing.
// To accept an intended change: npx vitest run -c vitest.config.electron.ts
//   electron/scriptGenerator.golden.test.ts -u

import { spawnSync } from 'child_process';
import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const testRoot = path.join(os.tmpdir(), `vk-golden-test-${process.pid}`);

vi.mock('electron', async () => {
  const p = await import('path');
  const o = await import('os');
  const root = p.join(o.tmpdir(), `vk-golden-test-${process.pid}`);
  return { app: { isPackaged: false, getAppPath: () => root, getPath: () => root, getVersion: () => '0.0.0' } };
});

vi.mock('./configManager', () => ({
  configManager: {
    isModelFp32: (modelPath: string) => /fp32/i.test(modelPath),
    getModelType: () => 'image' as const,
    getTemporalFrames: () => undefined,
  },
}));

vi.mock('./logger', () => ({
  logger: new Proxy({}, { get: () => vi.fn() }),
}));

import { VapourSynthScriptGenerator, type Filter, type ScriptConfig } from './scriptGenerator';

const custom = (order: number, preset: string, code: string, extra: Partial<Filter> = {}): Filter =>
  ({ id: `custom-${order}`, enabled: true, filterType: 'custom', preset, code, order, ...extra });
const model = (order: number, modelPath: string, backend?: Filter['backend']): Filter =>
  ({ id: `ai-${order}`, enabled: true, filterType: 'aiModel', preset: 'AI Model', code: '', order, modelPath, backend });

interface Case {
  name: string;
  config: (p: { video: string; models: string; hostile: string }) => ScriptConfig;
}

const CASES: Case[] = [
  {
    name: 'source-only',
    config: ({ video }) => ({ inputVideo: video, filters: [] }),
  },
  {
    name: 'custom-chain-with-preview',
    config: ({ video }) => ({
      inputVideo: video,
      generatePreviewOutputs: true,
      filters: [
        custom(0, 'Levels', 'clip = core.std.Levels(clip, gamma={{gamma}})', {
          variables: { gamma: { type: 'number', default: 1.0 } },
          parameters: { gamma: 1.2 },
        }),
        custom(1, 'Box Blur', 'clip = core.std.BoxBlur(clip, hradius=2)'),
        custom(2, 'Disabled', 'clip = core.std.Invert(clip)', { enabled: false }),
      ],
    }),
  },
  {
    name: 'ai-model-ncnn',
    config: ({ video, models }) => ({
      inputVideo: video,
      defaultBackend: 'ncnn',
      numStreams: 2,
      filters: [model(0, `${models}2x_model_fp16.onnx`)],
    }),
  },
  {
    name: 'ai-model-tensorrt',
    config: ({ video, models }) => ({
      inputVideo: video,
      defaultBackend: 'tensorrt',
      filters: [model(0, `${models}2x_model_fp16.engine`), custom(1, 'Box Blur', 'clip = core.std.BoxBlur(clip)')],
    }),
  },
  {
    name: 'segment',
    config: ({ video }) => ({
      inputVideo: video,
      segment: { enabled: true, startFrame: 24, endFrame: 96 },
      filters: [custom(0, 'Box Blur', 'clip = core.std.BoxBlur(clip)')],
    }),
  },
  {
    // Everything a file name may hold that once broke the generated Python.
    name: 'hostile-paths',
    config: ({ hostile, models }) => ({
      inputVideo: hostile,
      defaultBackend: 'ncnn',
      filters: [
        model(0, `${models}say "hi" $& 'x'.onnx`),
        custom(1, 'Dollar', "clip = core.std.SetFrameProps(clip, note=\"$& $' $`\")"),
      ],
    }),
  },
];

const PLATFORMS = {
  win32: {
    video: 'C:\\Videos\\input.mkv',
    models: 'C:\\Vapourkit\\data\\models\\',
    hostile: 'D:\\Clips\\say "hi" $& ünïcödé\\ep 01.mkv',
  },
  linux: {
    video: '/home/user/Videos/input.mkv',
    models: '/home/user/.config/vapourkit-gui/data/models/',
    hostile: '/home/user/Clips/say "hi" $& ünïcödé \\ back?#%.mkv',
  },
} as const;

/** The generated script with machine-dependent paths replaced by placeholders. */
function normalize(script: string): string {
  // Each root as it may appear: native, with forward slashes, and escaped
  // inside a Python string literal. The test root lives under the temp dir,
  // so it is replaced first.
  const spellings = (root: string) => [...new Set([root, root.replace(/\\/g, '/'), JSON.stringify(root).slice(1, -1)])];
  // The template is read from the checkout, which is CRLF on a Windows runner.
  let out = script.replace(/\r\n/g, '\n');
  for (const [root, placeholder] of [[testRoot, '<ROOT>'], [os.tmpdir(), '<TMP>']] as const) {
    for (const spelling of spellings(root)) out = out.split(spelling).join(placeholder);
  }
  return out
    .replace(/VSR_upscale_\d+_[a-z0-9]+/g, 'VSR_upscale_<ID>')
    // The trtexec shim is named for the host (trtexec.cmd on Windows), not the
    // target platform; PATHS has no notion of a target until the platform
    // layer exists, so one name stands for both.
    .replace(/trtexec\.cmd"/g, 'trtexec"')
    // The rest of a path under these roots is the app's own layout, never a
    // user's file name, so its separators can be made uniform up to the quote.
    .replace(/(<ROOT>|<TMP>)[^"\n]*/g, match => match.replace(/\\\\|\\/g, '/'));
}

function findPython(): string | null {
  for (const command of process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']) {
    const probe = spawnSync(command, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.trim() === '3') return command;
  }
  return null;
}

beforeAll(async () => {
  const configDir = path.join(testRoot, 'data', 'config');
  await fs.ensureDir(configDir);
  await fs.ensureDir(path.join(testRoot, 'include'));
  const include = path.join(__dirname, '..', 'include');
  await fs.copy(path.join(include, 'vapoursynth_template.vpy'), path.join(configDir, 'vapoursynth_template.vpy'));
  for (const file of ['vk_runtime.py', 'vk_gpus.py', 'vk_model_runtime.py']) {
    await fs.copy(path.join(include, file), path.join(testRoot, 'include', file));
  }
});

afterAll(async () => {
  await fs.remove(testRoot);
});

const python = findPython();

describe('golden generated scripts', () => {
  for (const [platform, paths] of Object.entries(PLATFORMS) as Array<[keyof typeof PLATFORMS, typeof PLATFORMS[keyof typeof PLATFORMS]]>) {
    for (const testCase of CASES) {
      it(`${platform}: ${testCase.name}`, async () => {
        const generator = new VapourSynthScriptGenerator(platform);
        const scriptPath = await generator.generateScript(testCase.config(paths));
        const script = await fs.readFile(scriptPath, 'utf8');
        await fs.remove(scriptPath);

        await expect(normalize(script)).toMatchFileSnapshot(path.join('__golden__', 'scripts', `${platform}-${testCase.name}.vpy`));

        // CI has Python; a missing interpreter there must fail, not skip.
        if (!python) {
          if (process.env.CI) throw new Error('No Python 3 interpreter to compile the generated script');
          return;
        }
        const compiled = spawnSync(python, ['-c', 'import sys; compile(sys.stdin.read(), "generated.vpy", "exec")'], {
          input: script,
          encoding: 'utf8',
        });
        expect(compiled.stderr, `${platform}-${testCase.name} does not compile`).toBe('');
        expect(compiled.status).toBe(0);
      });
    }
  }
});
