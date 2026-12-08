// electron/providers/tensorrt/index.ts
//
// TensorRT inference backend. Runs pre-built .engine files through vs-mlrt's
// vstrt plugin (core.trt.Model). Models are built from ONNX by the engine
// builder in this folder (see engineBuilder.ts and the bundled
// include/build_trt_engine.py).

import { PATHS, VS_MLRT_VERSION } from '../../constants';
import { getBackendDescriptor } from '../descriptors';
import { ONNXRUNTIME_PIP_SPECS } from '../../onnxruntimePin';
import type { InferenceProvider, ModelCallOptions, ModelBuildJob } from '../types';
import { TrtEngineBuildJob } from './engineBuilder';
import { pyPath } from '../../pythonLiteral';

export const tensorrtProvider: InferenceProvider = {
  descriptor: getBackendDescriptor('tensorrt'),

  // Filters store the .engine path directly in TensorRT mode.
  resolveModelFile(modelPath: string): string {
    return modelPath;
  },

  // The engine is built once in the build dialog. The loader checks the stage
  // size against the engine's shape profile, pads to the model's spatial
  // multiple and casts to the engine's I/O type from its build manifest.
  modelCallCode(inputExpr: string, modelFile: string, opts: ModelCallOptions): string {
    return [
      'import vk_model_runtime as _vk_models',
      `clip = _vk_models.load_model(${inputExpr}, ${pyPath(modelFile, opts.platform)}, streams=${opts.numStreams})`,
      '',
    ].join('\n');
  },

  pipPackages(): string[] {
    // TensorRT native libs (tensorrt-cu13-libs) are pinned by vapoursynth-mlrt-trt.
    // Naming tensorrt-cu13 alongside it keeps the Python bindings (imported by
    // include/build_trt_engine.py, vs_undistort, and vs_colorfix[tensorrt]) in
    // lockstep when vapoursynth-mlrt-trt moves across TensorRT releases. The
    // unversioned names are held by the lock (vsMlrtManager.vsMlrtInstallArgs).
    return [
      `vapoursynth-mlrt-trt==${VS_MLRT_VERSION}`,
      'tensorrt-cu13',
      // ModelOpt prepares fp32 ONNX models for FP16/BF16 TensorRT builds, then
      // the bundled builder probes TensorRT and learns safe FP32 fallbacks (see
      // include/build_trt_engine.py). The onnx-side packages
      // are named individually rather than pulled via the nvidia-modelopt[onnx]
      // extra, whose closure adds cupy-cuda12x (CUDA 12, against a CUDA 13
      // stack) and onnxruntime-gpu, and pins onnx back to 1.21 — none of which
      // this builder needs at inference time.
      // Capped at the minor releases the builder's indexed cleanup was
      // checked against; it falls back to ModelOpt's own converter on any
      // other release, but the rest of the builder uses ModelOpt's internal
      // module layout too.
      'nvidia-modelopt>=0.45,<0.47',
      'onnx_graphsurgeon',
      'onnxscript',
      'onnxslim',
      'polygraphy',
      ...ONNXRUNTIME_PIP_SPECS,
      // Imported unconditionally by modelopt.onnx.trt_utils, which AutoCast
      // pulls in through its graph sanitizer — so it is required despite
      // nothing here touching TRT plugin binaries. Only the [onnx] extra
      // declares it, and taking that extra costs cupy and an onnx downgrade.
      'lief',
    ];
  },

  pluginHealthPaths(): string[][] {
    return [[PATHS.TRT_PLUGIN_DLL]];
  },

  createBuildJob(): ModelBuildJob {
    return new TrtEngineBuildJob();
  },
};
