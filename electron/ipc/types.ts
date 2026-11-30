// electron/ipc/types.ts
//
// Types that cross the IPC boundary (contract.ts), kept in a module with no
// imports: the renderer's type check reads whatever the contract imports, and
// should not have to read the main process to do it. The modules that
// produce these values re-export them. (The one import below is a type from a
// module that imports nothing either.)

import type { ModelContract } from '../modelContract';

export interface UpdateInfo {
  available: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseUrl: string;
  changelog: string;
  publishedAt: string;
}

export interface UpdateProgress {
  percent: number;
  transferred: number;
  total: number;
}

export type UpdateResult =
  | { success: true; path?: string }
  | { success: false; error: string; busy?: boolean };

export interface UpdateReport {
  /** null when the install predates version tracking */
  fromVersion: string | null;
  toVersion: string;
  createdAt: string;
  /** The notice opens itself once; after that it waits in Settings */
  seen: boolean;
  templatesAdded: string[];
  templatesUpdated: string[];
  templatesRemoved: string[];
  packagesInstalled: string[];
  pluginsUpdated: string[];
  scriptsUpdated: string[];
  /** Scripts the user edited, left as they were; the new versions were not installed */
  scriptsKept: string[];
}

/** How this copy of Vapourkit is updated; see updateMode.ts. */
export type UpdateMode = 'auto' | 'portable' | 'manual' | 'off';

/** One step of the chain, as the open preview script exposes it. */
export interface PreviewOutput {
  /** Script output index: 0 is the source, then one per enabled filter. */
  index: number;
  width: number;
  height: number;
  frames: number;
  fpsNum: number;
  fpsDen: number;
  format: string | null;
}

/** Floor, ceiling and 0.1/99.9 percentiles, in 8-bit code values. */
export interface PreviewSpread {
  min: number;
  max: number;
  low: number;
  high: number;
}

/**
 * Where the picture actually sits. Luma is the one that answers "are these
 * blacks raised": on anything with saturated colour, a single channel's floor
 * is set by the primaries rather than by the shadows.
 */
export interface PreviewLevels {
  r: PreviewSpread;
  g: PreviewSpread;
  b: PreviewSpread;
  /** Rec.709 luma: the trace a colourist reads a black level off. */
  y: PreviewSpread;
}

/** How the clip feeding a step is tagged, before the conversion to RGB. */
export interface PreviewSourceProps {
  /** VapourSynth's convention: 0 full, 1 limited, null when untagged. */
  colorRange: number | null;
  matrix: number | null;
  transfer: number | null;
  primaries: number | null;
  format: string | null;
}

/** A rendered preview frame: packed RGB24, three bytes per pixel, no padding. */
export interface PreviewFrameResult {
  success: boolean;
  error?: string;
  n?: number;
  width?: number;
  height?: number;
  output?: number;
  data?: Uint8Array;
  levels?: PreviewLevels | null;
  source?: PreviewSourceProps | null;
}

/** How an install, uninstall or setup phase ended (installFlow.ts). */
export interface InstallResult {
  success: boolean;
  /** summary plus where the full log is, for places that show one string */
  error?: string;
  /** One sentence saying what went wrong and what to do */
  summary?: string;
  /** The output lines the summary was drawn from, for a collapsible details area */
  evidence?: string;
  logPath?: string;
  /** Stopped because the user cancelled it; not a failure to report */
  cancelled?: boolean;
  /** Refused because another install or uninstall was already running */
  alreadyRunning?: boolean;
  /** Refused before it started (preflight); running it again cannot help */
  blocked?: boolean;
  /** Things the user should know about an install that otherwise worked */
  warnings?: string[];
}

/** NVIDIA GPU load, from nvidia-smi. */
export interface GpuStats {
  gpuMemoryUsed: number;
  gpuMemoryTotal: number;
  gpuUtilization: number;
}

/** A model in the models folder, as the model lists show it (modelHandlers.ts). */
export interface ModelFile {
  id: string;
  metadataId?: string;
  name: string;
  path: string;
  precision: string;
  backend: 'tensorrt' | 'onnx';
  hasEngine?: boolean;
  modelType?: 'vsr' | 'image';
  displayTag?: string;
  description?: string;
  category?: string | string[];
}

/** An ONNX model with no TensorRT engine built for it yet. */
export interface UninitializedModel {
  id: string;
  name: string;
  onnxPath: string;
  modelType?: 'vsr' | 'image';
  displayTag?: string;
}

/** What the config keeps about a model. */
export interface ModelMetadata {
  useFp32: boolean;
  useBf16?: boolean;
  modelType: 'vsr' | 'image';
  temporalFrames?: number; // Number of frames for VSR models (default: 5)
  displayTag?: string;
  description?: string;
  category?: string | string[];
  createdAt?: string;
}

export interface ValidateOnnxModelResult {
  contract?: ModelContract;
  compatibilityError?: string;
  isValid: boolean;
  error?: string;
  inputShape?: number[];
  outputShape?: number[];
  inputName?: string;
  isStatic?: boolean;
  inputDataType?: string;
  /**
   * Build precision resolved in the main process from the model name and the
   * ONNX weights. Undefined when neither says - the input data type alone is
   * not enough, since FP16 and BF16 exports keep FP32 inputs.
   */
  precision?: 'fp16' | 'bf16' | 'fp32';
}
