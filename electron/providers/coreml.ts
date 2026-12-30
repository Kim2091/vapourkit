// electron/providers/coreml.ts
//
// CoreML inference on macOS. Runs .onnx models directly through vs-mlrt's
// vsort plugin (core.ort.Model with provider="COREML"), as DirectML does on
// Windows. CoreML decides between the GPU, the Neural Engine and the
// processor itself, so there is no device to choose.

import { PATHS, VS_MLRT_VERSION } from '../constants';
import { getBackendDescriptor } from './descriptors';
import type { InferenceProvider, ModelCallOptions } from './types';
import { resolveOnnxPath } from './onnxPath';
import { pyPath } from '../pythonLiteral';

export const coremlProvider: InferenceProvider = {
  descriptor: getBackendDescriptor('coreml'),

  resolveModelFile(modelPath: string): string {
    return resolveOnnxPath(modelPath);
  },

  modelCallCode(inputExpr: string, modelFile: string, opts: ModelCallOptions): string {
    const fp16 = opts.useFp32 ? 'False' : 'True';
    // ml_program: CoreML's current model format, the one that runs FP16.
    return `clip = core.ort.Model(${inputExpr}, network_path=${pyPath(modelFile, opts.platform)}, num_streams=${opts.numStreams}, provider="COREML", fp16=${fp16}, ml_program=1, verbosity=2)\n`;
  },

  pipPackages(): string[] {
    return [`vapoursynth-mlrt-ort==${VS_MLRT_VERSION}`];
  },

  pluginHealthPaths(): string[][] {
    return [[PATHS.ORT_PLUGIN_DLL]];
  },
};
