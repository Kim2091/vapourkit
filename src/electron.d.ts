// src/electron.d.ts
import type { BackendId, FilterBackend } from '../electron/providers/descriptors';
import type { SideChainAlignment } from '../electron/chainGraph';
import type {
  AudioTrackRule,
  EncodingSettings,
  ExternalTrack,
  SubtitleTrackRule,
  TrackAudioCodec,
} from '../electron/encodingSettings';
import type { ContainerTrack, ExternalTrackProbed } from '../electron/mediaTracks';
import type { ContractApi, ImportModelParams, InitializeModelParams, ModelBuildResult, RendererTypedMethod, SyncResult } from '../electron/ipc/contract';
import type { ColorimetrySettings, GpuInfo, GpuListResult, InstallResult, ModelFile, RocmMode, RocmSetting, RocmSettingResult, RocmStatus, VsMlrtVersionInfo, ModelMetadata, PreviewFrameResult, UninitializedModel, ValidateOnnxModelResult, PreviewLevels, PreviewOutput, PreviewSourceProps, PreviewSpread } from '../electron/ipc/types';

export type ImportModelResult = ModelBuildResult;
export type InitializeModelResult = ModelBuildResult;

export type {
  AudioTrackRule,
  ColorimetrySettings,
  GpuInfo,
  GpuListResult,
  RocmMode,
  RocmSetting,
  RocmSettingResult,
  RocmStatus,
  VsMlrtVersionInfo,
  ImportModelParams,
  InitializeModelParams,
  ModelFile,
  ModelMetadata,
  UninitializedModel,
  ValidateOnnxModelResult,
  InstallResult,
  PreviewFrameResult,
  PreviewLevels,
  PreviewOutput,
  PreviewSourceProps,
  PreviewSpread,
  BackendId,
  ContainerTrack,
  EncodingSettings,
  ExternalTrack,
  ExternalTrackProbed,
  FilterBackend,
  SideChainAlignment,
  SubtitleTrackRule,
  TrackAudioCodec,
};

/**
 * window.electronAPI. Every call into main is declared in
 * electron/ipc/contract.ts and comes from ContractApi; what is written out
 * here is event subscriptions, the platform, and the file-path helper.
 */
export interface ElectronAPI extends Omit<ContractApi, RendererTypedMethod> {
  // Contract methods whose payloads the renderer types (RendererTypedMethod):
  // the queue, filter templates and workflows are this side's records, which
  // main only checks are objects and stores.
  getQueue: () => Promise<QueueItem[]>;
  saveQueue: (queue: QueueItem[]) => Promise<{ success: boolean; error?: string }>;
  /** Blocks until written: for saving while the window closes. */
  saveQueueSync: (queue: QueueItem[]) => SyncResult;
  getFilterTemplates: () => Promise<FilterTemplate[]>;
  saveFilterTemplate: (template: FilterTemplate) => Promise<{ success: boolean; error?: string }>;
  importTemplateFile: (filePath: string) => Promise<{ success: boolean; template?: FilterTemplate; error?: string; warnings?: string[] }>;
  exportWorkflow: (workflow: WorkflowData, filePath: string) => Promise<{ success: boolean; error?: string }>;
  importWorkflow: (filePath: string) => Promise<{ success: boolean; workflow?: WorkflowData; error?: string }>;
  getFilterConfigurations: () => Promise<Filter[]>;

  // Dependency management
  platform: NodeJS.Platform;
  onSetupProgress: (callback: (progress: SetupProgress) => void) => () => void;

  // Video operations
  onAlignProgress: (callback: (progress: { id: string; progress: number; message: string }) => void) => () => void;
  onVideoIndexProgress: (callback: (progress: { percentage: number; complete: boolean }) => void) => () => void;

  getFilePathFromFile: (file: File) => string;

  // Model operations
  onModelInitProgress: (callback: (progress: ModelInitProgress) => void) => () => void;
  onModelImportProgress: (callback: (progress: ModelImportProgress) => void) => () => void;

  // Upscaling operations
  onUpscaleProgress: (callback: (progress: UpscaleProgress) => void) => () => void;
  onEngineBuildProgress: (callback: (status: EngineBuildStatus) => void) => () => void;

  // Console logs
  onDevConsoleLog: (callback: (log: DevConsoleLog) => void) => () => void;

  // Plugin dependency operations
  onPluginDependencyProgress: (callback: (progress: PluginDependencyProgress) => void) => () => void;

  // Update operations
  onUpdateDownloadProgress: (callback: (progress: UpdateDownloadProgress) => void) => () => void;

  // vs-mlrt version management
  onVsMlrtUpdateProgress: (callback: (progress: { progress: number; message: string }) => void) => () => void;
}

/** What the last app update did on its own; see electron/installLedger.ts. */
export interface UpdateReport {
  /** null when the install predates version tracking */
  fromVersion: string | null;
  toVersion: string;
  createdAt: string;
  seen: boolean;
  templatesAdded: string[];
  templatesUpdated: string[];
  templatesRemoved: string[];
  packagesInstalled: string[];
  pluginsUpdated: string[];
  scriptsUpdated: string[];
  /** Scripts the user edited, left as they were */
  scriptsKept: string[];
}

/** An edited filter template the update left for the user; see electron/templateReconcile.ts. */
export interface TemplateDecision {
  file: string;
  name: string;
  kind: 'edited-outdated' | 'edited-dropped';
  replacement?: string;
}

export type TemplateDecisionChoice = 'replace' | 'keep' | 'remove';

export interface UpdateReportSnapshot {
  report: UpdateReport | null;
  decisions: TemplateDecision[];
}

export interface DevConsoleLog {
  level: 'info' | 'warn' | 'error' | 'debug';
  message: string;
  timestamp: string;
}

/** An install failure as the UI shows it: the sentence up front, the evidence behind "Details". */
export interface InstallFailureInfo {
  summary: string;
  evidence?: string;
  logPath?: string;
}

export interface SetupProgress {
  // 'retrying': an attempt failed and another is starting; 'warning': worth
  // showing, stops nothing. Only 'complete' and 'error' end a phase.
  type: 'download' | 'extract' | 'installing' | 'python-setup' | 'retrying' | 'warning' | 'complete' | 'error' | 'model-extract';
  component: string;
  progress: number;
  message: string;
  summary?: string;
  evidence?: string;
  logPath?: string;
  warnings?: string[];
}

/** One selectable step of the chain, as the open script exposes it. */
export interface PreviewPlayOptions {
  /** Caller-assigned id, echoed on every frame so stale ones can be dropped. */
  stream: number;
  output: number;
  /** First frame, in the output's own numbering. */
  from: number;
  width: number;
  /** Frames the server may send before it waits for more credit. */
  credits: number;
  prefetch?: number;
}

/** What arrives on the playback port. */
export type PreviewStreamMessage =
  | {
      type: 'pframe';
      stream: number;
      n: number;
      output: number;
      width: number;
      height: number;
      data: Uint8Array;
    }
  | { type: 'end'; stream: number; n: number | null }
  | { type: 'error'; stream: number; n: number; error: string };

export interface VideoInfo {
  tracks?: import('../electron/mediaTracks').ContainerTrack[];
  path: string;
  name: string;
  size: number;
  sizeFormatted: string;
  resolution?: string;
  outputResolution?: string;
  fps?: number;
  outputFps?: number;
  duration?: string;
  frameCount?: number;
  pixelFormat?: string;
  codec?: string;
  container?: string;
  scanType?: string;
  colorSpace?: string;
  outputPixelFormat?: string;
  outputCodec?: string;
  outputScanType?: string;
}

export interface ModelInitProgress {
  type: 'converting' | 'complete' | 'error';
  progress: number;
  message: string;
  enginePath?: string;
}

export interface ModelImportProgress {
  type: 'validating' | 'copying' | 'converting' | 'complete' | 'error';
  progress: number;
  message: string;
  enginePath?: string;
  detectedShape?: string;
  detectedStatic?: boolean;
}

/**
 * Status of a TensorRT engine being built at runtime inside vspipe, parsed from
 * the `[vk-build]` stderr protocol (see electron/engineBuildProtocol.ts).
 * `percent` is absent when the emitting tool reports no progress.
 */
export interface EngineBuildStatus {
  status: 'building' | 'idle';
  label?: string;
  percent?: number;
}

export interface UpscaleProgress {
  type: 'progress' | 'complete' | 'error' | 'preview-frame';
  currentFrame: number;
  totalFrames: number;
  fps: number;
  percentage: number;
  message: string;
  previewFrame?: string;
  isStopping?: boolean;
  eta?: number | null; // Estimated seconds remaining, null if not yet calculable
  gpuMemoryUsed?: number; // GPU VRAM used in MB
  gpuMemoryTotal?: number; // GPU VRAM total in MB
  gpuUtilization?: number; // GPU utilization percentage 0-100
}

export interface UpscaleResult {
  success: boolean;
  outputPath?: string;
  error?: string;
}

export interface Filter {
  id: string;
  enabled: boolean;
  /** 'videoSource' is a Load Video step, which heads a side chain (electron/chainGraph.ts). */
  filterType: 'aiModel' | 'custom' | 'videoSource';
  preset: string;
  code: string;
  order: number;
  /** A Load Video step's file. */
  sourcePath?: string;
  /** A Load Video's measured timing against the main source (electron/chainGraph.ts). */
  align?: SideChainAlignment;
  /** The Load Video step whose side chain this step is in; absent for the main chain. */
  chain?: string;
  modelPath?: string;
  modelType?: 'vsr' | 'image';
  category?: string | string[];
  /** Inference backend override; 'auto' or unset inherits the app default. */
  backend?: FilterBackend;
  /** num_streams override for this AI model; unset inherits the app default. */
  numStreams?: number;
  /** Values supplied to {{variable}} placeholders in this filter's code. */
  parameters?: FilterParameterValues;
  /** Public variables declared by the .vkfilter template. */
  variables?: FilterVariables;
  /** Optional visual editor declared by the .vkfilter template. */
  editor?: FilterEditor;
}

export interface DiscordRichPresenceSettings {
  enabled: boolean;
}

export interface DiscordRichPresenceActivity {
  details?: string;
  state?: string;
  /** Unix timestamp in seconds. */
  startTimestamp?: number;
}

export type FilterParameterValue = string | number | boolean;
export type FilterParameterValues = Record<string, FilterParameterValue>;

/** A variable a .vkfilter intentionally exposes to the application UI. */
export interface FilterVariable {
  type?: 'number' | 'string' | 'boolean';
  default?: FilterParameterValue;
  description?: string;
  /**
   * Declared for the generator, not for a person to type.
   *
   * A step id, a path the file picker wrote, a fingerprint the app compares
   * against — the value is the app's to keep, and offering it as a text box
   * only lets someone edit a working step into a broken one. It stays in
   * [variables] because the generated code still substitutes it; it just does
   * not appear as a control.
   */
  hidden?: boolean;
}

export type FilterVariables = Record<string, FilterVariable>;

/**
 * Visual editors are opt-in template metadata. More editor kinds can be added
 * without teaching a filter's Python code about the renderer implementation.
 * Every editor maps its own roles onto the template's variable names, so the
 * emitted Python stays readable and editable by hand.
 */
export interface CropFilterEditor {
  type: 'crop';
  label?: string;
  variables: {
    left: string;
    right: string;
    top: string;
    bottom: string;
  };
}

/** A trackball's four variables, in R, G, B, master order. */
export type ColorGradeBallVariables = [string, string, string, string];

export interface ColorGradeFilterEditor {
  type: 'colorGrade';
  label?: string;
  variables: {
    lift: ColorGradeBallVariables;
    gamma: ColorGradeBallVariables;
    gain: ColorGradeBallVariables;
    offset: ColorGradeBallVariables;
    temperature: string;
    tint: string;
    contrast: string;
    pivot: string;
    saturation: string;
    hue: string;
    brightness: string;
  };
}

/**
 * A Create LUT step. It remembers the colour where it sits and holds nothing
 * about any table but how finely the colour work above it is sampled when
 * that is saved as a file.
 */
export interface CreateLutFilterEditor {
  type: 'createLut';
  label?: string;
  variables: {
    size: string;
    frames: string;
  };
}

/**
 * A Load LUT step's table, and how it was made.
 *
 * `source` is the Create LUT whose colour this puts back and `path` is the
 * file actually applied. The path is what the Python reads — a step id means
 * nothing to VapourSynth — and the app writes it when the step generates,
 * with `generatedKey` recording what sat between the two so the step can
 * say when the chain has moved out from under its table.
 */
export interface LutSourceFilterEditor {
  type: 'lutSource';
  label?: string;
  variables: {
    source: string;
    path: string;
    size: string;
    frames: string;
    generatedKey: string;
  };
}

/**
 * A step that reads the picture from another step of the chain.
 *
 * `source` names the variable holding that step's filter id; empty means the
 * source, before anything. An id rather than a position, because a position
 * stops being true the moment something above it moves — and the emitted
 * Python answers every way an id can stop naming a usable step by message
 * rather than by a KeyError.
 *
 * Deliberately one variable and nothing else. The reference is the whole of
 * what this editor knows; what a filter does with the clip it gets back is
 * the filter's own business.
 */
export interface StageSourceFilterEditor {
  type: 'stageSource';
  label?: string;
  /**
   * Also offer a video file outside the chain, held in the same variable
   * (electron/referenceVideo.ts). Only for a filter whose code copes with a
   * picture of a different size; the file is fitted to the source's length.
   */
  videoFile?: boolean;
  variables: {
    source: string;
  };
}

export type FilterEditor =
  | CropFilterEditor
  | ColorGradeFilterEditor
  | CreateLutFilterEditor
  | LutSourceFilterEditor
  | StageSourceFilterEditor;

export interface SegmentSelection {
  enabled: boolean;
  startFrame: number;
  endFrame: number; // -1 means end of video
}

export interface FilterTemplate {
  name: string;
  code: string;
  category?: string | string[]; // Can be a single category or multiple categories
  description?: string;
  variables?: FilterVariables;
  editor?: FilterEditor;
  metadata?: {
    author?: string;
    createdAt?: string;
    tags?: string[];
    [key: string]: any;
  };
}

export interface WorkflowData {
  name: string;
  version: string;
  filters: {
    /**
     * The filter's id at the time of export, carried only so that a step
     * naming another step still names it once the import hands out new ones.
     * Optional: workflows written before references existed have none.
     */
    id?: string;
    name: string;
    code: string;
    description?: string;
    enabled: boolean;
    order: number;
    filterType: 'aiModel' | 'custom' | 'videoSource';
    /** A Load Video step's file. Absolute, so a workflow moved to another machine names it as it was. */
    sourcePath?: string;
    align?: SideChainAlignment;
    /** The exported id of the Load Video step heading this step's side chain. */
    chain?: string;
    modelPath?: string;
    modelType?: 'vsr' | 'image';
    category?: string | string[];
    backend?: FilterBackend;
    numStreams?: number;
    parameters?: FilterParameterValues;
    variables?: FilterVariables;
    editor?: FilterEditor;
  }[];
  createdAt?: string;
  description?: string;
  // Encoding settings
  encodingSettings?: {
    encoding?: EncodingSettings;
    /** What encoding resolves to; the only encoding field of older workflow files. */
    ffmpegArgs?: string;
    processingFormat?: string;
    outputFormat?: string;
    videoCompareArgs?: string;
    defaultBackend?: BackendId;
    numStreams?: number;
    segment?: SegmentSelection;
    colorimetry?: ColorimetrySettings;
  };
}

export interface PluginDependencyProgress {
  type: 'installing' | 'retrying' | 'warning' | 'complete' | 'error';
  progress: number;
  message: string;
  summary?: string;
  evidence?: string;
  logPath?: string;
  warnings?: string[];
}

export interface UpdateInfo {
  available: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseUrl: string;
  changelog: string;
  publishedAt: string;
  /** How this copy updates; see electron/updateMode.ts. */
  mode?: 'auto' | 'portable' | 'manual' | 'off';
}

export interface UpdateDownloadProgress {
  percent: number;
  transferred: number;
  total: number;
}

export type UpdateActionResult =
  | { success: true; path?: string }
  | { success: false; error: string; busy?: boolean };

export interface QueueItem {
  id: string;
  videoPath: string;
  videoName: string;
  outputPath: string;
  status: 'pending' | 'processing' | 'completed' | 'error';
  progress?: number;
  errorMessage?: string;
  addedAt: string;
  completedAt?: string;
  // Workflow snapshot for this video
  workflow: {
    selectedModel: string | null;
    filters: Filter[];
    encoding?: EncodingSettings;
    /** What encoding resolves to; the only encoding field of older queue items. */
    ffmpegArgs: string;
    processingFormat: string;
    outputFormat: string;
    videoCompareArgs: string;
    defaultBackend: BackendId;
    /** Legacy field from pre-backend-registry queue files; migrated on load. */
    useDirectML?: boolean;
    numStreams: number;
    segment?: SegmentSelection;
    colorimetry?: ColorimetrySettings;
  };
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
