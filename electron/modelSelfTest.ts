// electron/modelSelfTest.ts
//
// `--self-test --self-test-models`: installs the plugins as setup does, then
// runs every bundled model on each backend this machine gets, and compares
// the picture with ONNX Runtime on the processor. A model can load, run fast
// and still give a wrong picture, so speed alone proves nothing.
//
// Prints one line per model and backend and writes model-test.json into the
// data folder. Only a model that fails on every backend, or differs on the
// default one, fails the test.

import { spawnSync } from 'child_process';
import * as fs from 'fs-extra';
import * as path from 'path';
import { PATHS } from './constants';
import { configManager } from './configManager';
import { PluginInstaller } from './pluginInstaller';
import { getProvider } from './providers/registry';
import { getBackendsForVendor } from './vendorPackages';
import { setupVSEnvironment } from './utils';
import { inspectOnnxGraph } from './onnxGraphInspector';
import { pyString } from './pythonLiteral';

const say = (message: string) => console.log(`[model-test] ${message}`);

const WIDTH = 320;
const HEIGHT = 192;
const FRAMES = 8;
/** Largest mean and single-value difference from the processor, on a 0-1 scale. */
const MEAN_LIMIT = 0.004;
const MAX_LIMIT = 0.1;

export interface ModelTestResult {
  model: string;
  backend: string;
  ok: boolean;
  fps?: number;
  meanDifference?: number;
  maxDifference?: number;
  error?: string;
}

/** The test script for one model call. The reference is the same file on the processor. */
export function modelTestScript(clip: string, modelCall: string, modelFile: string, input: { half: boolean; frames: number }): string {
  return `import json, time
import numpy as np
# As RIFE, DPIR and the PyTorch filters do: each brings its own ONNX or
# protobuf into the process, which crashed the Mac plugins (machoSymbols.ts).
import onnx, torch
import vapoursynth as vs
core = vs.core
def vk_device_id(_backend):
    return 0
source = core.bs.VideoSource(${pyString(clip)}, cachemode=0)
source = core.resize.Bicubic(source, format=${input.half ? 'vs.RGBH' : 'vs.RGBS'}, matrix_in=1)[:${FRAMES}]
clip = ${input.frames > 1 ? `[source] * ${input.frames}` : 'source'}
reference = core.ort.Model(clip, network_path=${pyString(modelFile)}, provider="", fp16=False)
${modelCall}
clip = core.resize.Point(clip, format=vs.RGBS)
reference = core.resize.Point(reference, format=vs.RGBS)
clip.get_frame(0)
started = time.perf_counter()
for frame in clip[1:].frames(close=True):
    pass
seconds = time.perf_counter() - started
a, b = (np.stack([np.asarray(f[p]) for p in range(3)]) for f in (clip.get_frame(2), reference.get_frame(2)))
if a.shape != b.shape:
    raise SystemExit(f"wrong size: {a.shape} instead of {b.shape}")
difference = np.abs(np.clip(a, 0, 1) - np.clip(b, 0, 1))
finite = bool(np.isfinite(a).all())
print("RESULT " + json.dumps({"fps": ${FRAMES - 1} / seconds, "mean": float(difference.mean()) if finite else 1, "max": float(difference.max()) if finite else 1, "finite": finite}))
`;
}

export async function runModelSelfTest(ffmpeg: string, work: string): Promise<boolean> {
  say('installing the plugins, as setup does...');
  const installed = await new PluginInstaller(null).installDependenciesForSetup();
  if (!installed.success) {
    console.error(`[model-test] FAIL: ${installed.error ?? installed.summary}\n${installed.evidence ?? ''}`);
    return false;
  }

  const clip = path.join(work, 'model-clip.mkv');
  const made = spawnSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${WIDTH}x${HEIGHT}:rate=24`,
    '-frames:v', String(FRAMES), '-pix_fmt', 'yuv420p', '-c:v', 'ffv1', clip], { encoding: 'utf8' });
  if (made.status !== 0) {
    console.error(`[model-test] FAIL: could not make the clip\n${made.stderr}`);
    return false;
  }

  const backends = getBackendsForVendor(configManager.getPluginsGpuVendor() ?? 'unknown').filter(id => !getProvider(id).descriptor.requiresEngineBuild);
  const models = (await fs.readdir(PATHS.MODELS)).filter(file => file.endsWith('.onnx')).sort();
  const results: ModelTestResult[] = [];
  for (const model of models) {
    const file = path.join(PATHS.MODELS, model);
    const input = inspectOnnxGraph(file)?.inputs[0];
    // As imported: an FP16 file takes half floats, and 3 channels go in per frame.
    const half = input?.dataType === 'float16';
    const channels = Number(input?.shape[1]);
    const frames = Number.isFinite(channels) ? Math.max(1, channels / 3) : 1;
    for (const backend of backends) {
      const call = getProvider(backend).modelCallCode('clip', file, { numStreams: 1, useFp32: !half });
      const script = path.join(work, 'model-test.py');
      await fs.writeFile(script, modelTestScript(clip, call, file, { half, frames }));
      const run = spawnSync(PATHS.PYTHON, [script], {
        encoding: 'utf8', env: setupVSEnvironment(PATHS.PYTHON), timeout: 600000, maxBuffer: 64 * 1024 * 1024,
      });
      const line = run.stdout?.split('\n').find(text => text.startsWith('RESULT '));
      if (run.status === 0 && line) {
        const { fps, mean, max, finite } = JSON.parse(line.slice(7)) as { fps: number; mean: number; max: number; finite: boolean };
        const ok = finite && mean <= MEAN_LIMIT && max <= MAX_LIMIT;
        results.push({ model, backend, ok, fps, meanDifference: mean, maxDifference: max, ...(ok ? {} : { error: 'the picture differs from the processor' }) });
      } else {
        const why = (run.stderr || run.error?.message || '').trim().split('\n').slice(-3).join(' | ');
        results.push({ model, backend, ok: false, error: `${run.signal ? `crashed (${run.signal}) ` : ''}${why}`.slice(0, 600) });
      }
      const last = results[results.length - 1];
      say(`${last.ok ? 'ok  ' : 'FAIL'} ${backend.padEnd(6)} ${model}${last.fps ? `  ${last.fps.toFixed(2)} fps, mean ${last.meanDifference!.toFixed(5)}, max ${last.maxDifference!.toFixed(3)}` : ''}${last.error ? `  ${last.error}` : ''}`);
    }
  }
  await fs.writeJson(path.join(PATHS.APP_DATA, 'model-test.json'), { width: WIDTH, height: HEIGHT, results }, { spaces: 2 });
  const failed = models.filter(model => !results.some(result => result.model === model && result.backend === backends[0] && result.ok));
  say(`${models.length - failed.length} of ${models.length} models are right on ${backends[0]}`);
  if (failed.length > 0) console.error(`[model-test] FAIL on ${backends[0]}: ${failed.join(', ')}`);
  return failed.length === 0;
}
