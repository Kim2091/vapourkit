// Golden scripts: what the renderer writes for a fixed set of configurations,
// on each target platform, compared byte for byte with the committed files in
// electron/__golden__/scripts/. Any change to a generated script shows up as
// a diff to review, and every script must compile as Python.
//
// ScriptRenderer is pure, so each platform's script is rendered with that
// platform's own paths (createPaths) on any host, with nothing normalised:
// a Windows golden holds the paths a Windows install writes, a Linux one a
// Linux install's. Only the logger is mocked (the provider modules load it,
// and it reads Electron as it starts).
// To accept an intended change: npx vitest run -c vitest.config.electron.ts
//   electron/scriptGenerator.golden.test.ts -u

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { createPaths } from './platform/paths';

vi.mock('./logger', () => ({ logger: new Proxy({}, { get: () => vi.fn() }) }));

import { ScriptRenderer, type Filter, type ScriptConfig } from './scriptRenderer';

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
    // A diffusion model before an ONNX one: RGB in between, as for any two
    // models. The last one is turned down, so its input is mixed back in.
    name: 'diffusion-model',
    config: ({ video, models }) => ({
      inputVideo: video,
      defaultBackend: 'tensorrt',
      filters: [
        { ...model(0, `${models}diffusion/vosr2-1/VOSR2.vkmodel`), parameters: { scale: 3, seed: 7, color_match: 'off' } },
        model(1, `${models}2x_model_fp16.engine`),
        { ...model(2, `${models}diffusion/vosr2-1/VOSR2.vkmodel`), strength: 0.6 },
      ],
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
    // Two models in a row stay in RGB between them; the fp16 one feeding the
    // fp32 one, with a tab on each and a filter after.
    name: 'ai-model-chain',
    config: ({ video, models }) => ({
      inputVideo: video,
      defaultBackend: 'tensorrt',
      generatePreviewOutputs: true,
      filters: [
        model(0, `${models}1x_clean_fp16.engine`),
        model(1, `${models}2x_model_fp32.engine`),
        custom(2, 'Box Blur', 'clip = core.std.BoxBlur(clip)'),
      ],
    }),
  },
  {
    // Below full strength: each model's input kept before it and mixed back
    // after it, in RGB, whether a model or a filter comes next.
    name: 'ai-model-strength',
    config: ({ video, models }) => ({
      inputVideo: video,
      defaultBackend: 'tensorrt',
      filters: [
        { ...model(0, `${models}1x_dehalo_fp16.engine`), strength: 0.6 },
        { ...model(1, `${models}2x_model_fp32.engine`), strength: 0.35 },
      ],
    }),
  },
  {
    // A profile run of the same chain: a marker after each stage, and what
    // the markers mean in the script's last filter line.
    name: 'profile-chain',
    config: ({ video, models }) => ({
      inputVideo: video,
      defaultBackend: 'tensorrt',
      profile: true,
      filters: [
        model(0, `${models}1x_clean_fp16.engine`),
        model(1, `${models}2x_model_fp32.engine`),
        custom(2, 'Box Blur', 'clip = core.std.BoxBlur(clip)'),
      ],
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

// Each platform's install, as createPaths lays it out.
const INSTALLS = {
  win32: { data: 'C:\\Users\\user\\AppData\\Local\\Programs\\Vapourkit\\data', script: 'C:\\Users\\user\\AppData\\Local\\Temp\\VSR_upscale_golden.vpy' },
  linux: { data: '/home/user/.config/vapourkit-gui/data', script: '/tmp/VSR_upscale_golden.vpy' },
} as const;

// The checkout is CRLF on a Windows runner; the template is LF in the repo.
// The checkout is CRLF on a Windows runner; the template is LF in the repo.
const template = fs.readFileSync(path.join(__dirname, '..', 'include', 'vapoursynth_template.vpy'), 'utf8').replace(/\r\n/g, '\n');

function renderer(platform: keyof typeof INSTALLS): ScriptRenderer {
  return new ScriptRenderer({
    platform,
    paths: createPaths(platform, INSTALLS[platform].data, { fallbackPythonXY: '3.13' }),
    model: modelPath => ({ fp32: /fp32/i.test(modelPath), type: 'image', temporalFrames: undefined }),
    gpuTarget: 'None',
    gpuEnv: {},
    systemRoot: 'C:\\Windows',
  });
}

function findPython(): string | null {
  for (const command of process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']) {
    const probe = spawnSync(command, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.trim() === '3') return command;
  }
  return null;
}

const python = findPython();

describe('golden generated scripts', () => {
  for (const [platform, paths] of Object.entries(PLATFORMS) as Array<[keyof typeof PLATFORMS, typeof PLATFORMS[keyof typeof PLATFORMS]]>) {
    for (const testCase of CASES) {
      it(`${platform}: ${testCase.name}`, async () => {
        const script = renderer(platform).render(template, testCase.config(paths), INSTALLS[platform].script);
        await expect(script).toMatchFileSnapshot(path.join('__golden__', 'scripts', `${platform}-${testCase.name}.vpy`));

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
