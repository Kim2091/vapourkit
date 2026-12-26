// electron/ipc/types.ts
//
// Types that cross the IPC boundary (contract.ts), kept in a module with no
// imports: the renderer's type check reads whatever the contract imports, and
// should not have to read the main process to do it. The modules that
// produce these values re-export them. (The imports below are types from
// small modules that import nothing from the rest of the main process.)

import type { EngineSize } from '../engineCatalog';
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
  /** staged: a portable update is extracted and swaps in on restart (portableSwap.ts) */
  | { success: true; path?: string; staged?: boolean }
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
  /**
   * The user's own files beside the exe that the version updated from moved
   * out of the way (2.2.0-RC1 and RC2's swap), and where they are now; see
   * rescueFromOldSwap in portableSwap.ts. Absent when the update moved none.
   */
  besideApp?: FilesBesideApp;
  /**
   * A launch with a set-up data folder brought it up to date for this update,
   * so nothing was set up again. False when the report was started only to
   * say where the user's files beside the exe went (an install not set up
   * yet, say); absent in reports from before this field (those were all true).
   */
  dataFolderKept?: boolean;
}

/** Settings that could not be read this session (configManager.ts ConfigLoadProblem), for the update notice. */
export interface SettingsResetInfo {
  /** Where the old settings file was kept; null when it stayed where it was */
  setAsideTo: string | null;
  /** The settings file */
  configFile: string;
}

/** Where an old portable swap's moves left the user's own files beside the exe. */
export interface FilesBesideApp {
  /** The install folder (beside Vapourkit.exe) */
  folder: string;
  /** Put back under their own names */
  restored: string[];
  /** Put back under another name, because the new build has an entry of that name */
  renamed: { name: string; as: string }[];
  /** Could not be put back, so they were moved into keptIn instead */
  kept: string[];
  keptIn: string | null;
  /** Some could not be moved at all: the old swap's whole backup folder was kept here instead */
  backupKeptIn: string | null;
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
  /** The kind of file: a built engine, an ONNX, or a diffusion model's manifest (diffusionModels.ts). */
  backend: 'tensorrt' | 'onnx' | 'diffusion';
  hasEngine?: boolean;
  modelType?: 'vsr' | 'image';
  displayTag?: string;
  description?: string;
  category?: string | string[];
  /** A built TensorRT engine's details (backend 'tensorrt' only). */
  engine?: EngineDetails;
}

/** What is known about a built engine, from its build record and its file. */
export interface EngineDetails {
  /** The precision it was built at: its build record's, else its name's. */
  precision?: 'fp16' | 'bf16' | 'fp32';
  /** The input sizes it takes: from its build record, else from its name; null when neither says. */
  size: EngineSize | null;
  /** Bytes on disk. */
  fileSize: number;
  /** When the engine file was written (ms since the epoch). */
  builtAt: number;
  /** The ONNX it was built from, when it is installed. */
  sourceOnnxPath?: string;
  /** Whether it has a build record (`<engine>.json`); engines from older versions do not. */
  hasBuildRecord: boolean;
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
  /** The precisions TensorRT can build this export at (an FP16 or BF16 export builds only at its own); left out when not known. */
  buildPrecisions?: Array<'fp16' | 'bf16' | 'fp32'>;
  /** Width and height must be multiples of this, from the model's `.onnx.contract.json`; left out when it does not say. */
  spatialMultiple?: number;
}

/** Which ROCm the MIGraphX backend runs against (Linux; rocmEnvironment.ts). */
export type RocmMode = 'auto' | 'environment' | 'custom';

export interface RocmSetting {
  mode: RocmMode;
  /** The ROCm root for custom mode, e.g. ~/therock-tarball/install */
  customRoot?: string;
}

/** An installed Python package that is not at the version this release was tested with. */
export interface ChangedPackage {
  name: string;
  installed: string;
  tested: string;
}

export interface PackageVersionsResult {
  /** The "Keep package versions I changed" setting */
  keep: boolean;
  /** On: the packages kept as installed. Off: the ones the next start puts back. */
  changed: ChangedPackage[];
}

/** What the setting resolves to on this machine, for the settings panel. */
export interface RocmStatus {
  /** False off Linux, where the setting does not apply */
  supported: boolean;
  /** The root the setting resolves to, null in environment mode or when missing */
  root: string | null;
  /** MIGraphX version read from libmigraphx.so.<MMmmmppp>, when present */
  migraphxVersion: string | null;
  hasMigraphxLibrary: boolean;
  hasMigraphxDriver: boolean;
  /** One line for the settings panel */
  summary: string;
}

export interface RocmSettingResult {
  setting: RocmSetting;
  status: RocmStatus;
}

/** One physical GPU and its number in each backend's API (gpuSelection.ts). */
export interface GpuInfo {
  name: string;
  vendorId: number;
  deviceId: number;
  type: string | null;
  /** Adapter LUID as hex; Windows only, and new at every boot. */
  luid: string | null;
  /** PCI location, e.g. 0000:01:00.0, when a driver reports it. */
  pci: string | null;
  vramMB: number | null;
  /** The GPU's number in each API, null when that API does not see it. */
  dxgi: number | null;
  vulkan: number | null;
  cuda: number | null;
  /** The value CUDA_VISIBLE_DEVICES takes, e.g. GPU-dd374f64-... */
  cudaUuid: string | null;
  hip: number | null;
}

export interface GpuListResult {
  gpus: GpuInfo[];
  /** Index into gpus of the chosen GPU; null for the default or when it is missing. */
  selected: number | null;
  /** The stored choice, which names a missing GPU when selected is null. */
  choice: { name: string } | null;
  error: string | null;
}

/** How sources are tagged when their own colour tags are missing or overridden. */
export interface ColorimetrySettings {
  overwriteMatrix: boolean;
  matrix709: boolean;
  defaultMatrix: '709' | '170m';
  defaultPrimaries: '709' | '601';
  defaultTransfer: '709' | '170m';
}

/** Whether TensorRT engines were built by another vs-mlrt than the bundled one. */
/** What changed under the built engines since the last start (engineRuntimeCheck.ts). */
export type EngineRuntimeChange =
  | { kind: 'vsmlrt'; from: string; to: string }
  | { kind: 'tensorrt'; from: string; to: string }
  /** Engines built by an older Vapourkit, which recorded nothing about them. */
  | { kind: 'unrecorded'; count: number; to?: string };

export interface VsMlrtVersionInfo {
  storedVersion: string | undefined;
  currentVersion: string;
  hasVersionMismatch: boolean;
  engineCount: number;
  needsNotification: boolean;
  /** Why the engines need rebuilding, when needsNotification. */
  change?: EngineRuntimeChange;
  /** The plain sentence for change. */
  reason?: string;
}

// ---- Events: what main sends the renderer (ipcEvents in contract.ts) ----

/** Setup's progress, the core runtime and then the plugins. */
export interface SetupProgress {
  // 'retrying': an attempt failed and another is starting; 'warning': worth
  // showing, stops nothing. Only 'complete' and 'error' end a phase.
  type: 'download' | 'extract' | 'installing' | 'python-setup' | 'retrying' | 'warning' | 'complete' | 'error' | 'model-extract';
  component: string;
  progress: number;
  message: string;
  /** On 'error': the one sentence to show, the lines it came from, and the log */
  summary?: string;
  evidence?: string;
  logPath?: string;
  warnings?: string[];
}

/** A plugin package install or uninstall outside setup. */
export interface PluginDependencyProgress {
  type: 'installing' | 'retrying' | 'warning' | 'complete' | 'error';
  progress: number;
  message: string;
  summary?: string;
  evidence?: string;
  logPath?: string;
  warnings?: string[];
}

/** An engine build for a model already in the folder, or an import. */
export interface ModelBuildProgress {
  type: 'validating' | 'copying' | 'converting' | 'complete' | 'error';
  progress: number;
  message: string;
  enginePath?: string;
  /** Set when a static-shape build only worked without shape arguments. */
  detectedShape?: string;
  detectedStatic?: boolean;
  /** For an error: the builder's output, shown behind "Details" (message is the plain summary). */
  details?: string;
}

/** An API 3 plugin a script called, which runs through the compatibility bridge. */
export interface Api3PluginUse {
  namespace: string;
  name?: string;
}

/** A profile run (profileHandlers.ts). */
export interface ProfileProgress {
  /** Writing and checking the script, the run itself, or the model measured alone afterwards. */
  phase: 'script' | 'run' | 'model';
  message: string;
  /** Frames done of the window, during the run. */
  done?: number;
  total?: number;
}

/** A processing run. */
export interface UpscaleProgress {
  type: 'progress' | 'complete' | 'error' | 'preview-frame' | 'warning';
  currentFrame: number;
  totalFrames: number;
  fps: number;
  percentage: number;
  message: string;
  previewFrame?: string;
  /** The run is stopping */
  isStopping?: boolean;
  /** Estimated seconds remaining, null until it can be estimated */
  eta?: number | null;
  /** GPU VRAM used and total in MB, and utilisation 0-100 */
  gpuMemoryUsed?: number;
  gpuMemoryTotal?: number;
  gpuUtilization?: number;
  /** With type 'warning': a bridged API 3 plugin the run used. */
  api3Plugins?: Api3PluginUse[];
}

/** A TensorRT engine build inside vspipe or the preview (engineBuildProtocol.ts). */
export interface EngineBuildStatus {
  status: 'building' | 'idle';
  label?: string;
  percent?: number;
}

/** BestSource indexing a source, which can take a while on a cold cache. */
export interface VideoIndexProgress {
  percentage: number;
  complete: boolean;
}

/** Lining up a Load Video's file with the main video. */
export interface AlignProgress {
  id: string;
  progress: number;
  message: string;
}

/** Downloading and installing a vs-mlrt backend. */
export interface VsMlrtProgress {
  progress: number;
  message: string;
}

// ---- The timeline: an edit of one or more sources, rendered as one video ----

/**
 * One stretch of a timeline: frames `in` to `out` - 1 of a source, shown for
 * `length` timeline frames, or a gap (`path` null, shown black and silent)
 * of `length` frames. `length` differs from the frame count only when the
 * source's frame rate is not the timeline's.
 */
export interface TimelinePlanItem {
  path: string | null;
  in: number;
  out: number;
  length: number;
  /**
   * The clip's own workflow, run on it in place of the whole video's. Each
   * process reads it as its own Filter type, as it does the main chain.
   */
  workflow?: object[];
}

/**
 * What the renderer asks main to assemble (timelinePlan.ts): the frame every
 * clip is fitted to, the rate, and the stretches in order. The rate is the
 * renderer's two-decimal one; the script resolves the exact one.
 */
export interface TimelinePlan {
  width: number;
  height: number;
  fps: number;
  items: TimelinePlanItem[];
}
