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
import type { ContainerTrack, ExternalFilePick, ExternalTrackProbed } from '../electron/mediaTracks';
import type { SettingsProfile as StoredSettingsProfile, ProfileSettings as StoredProfileSettings } from '../electron/settingsProfiles';
import type { Capabilities } from '../electron/platform/capabilities';
import type { ContractApi, EventApi, ImportModelParams, InitializeModelParams, ModelBuildResult, RendererTypedMethod, SyncResult } from '../electron/ipc/contract';
import type { ChangedPackage, PackageVersionsResult, AlignProgress, Api3PluginUse, FilesBesideApp, ColorimetrySettings, EngineBuildStatus, GpuInfo, ModelBuildProgress, PluginDependencyProgress, SetupProgress, UpdateProgress, UpscaleProgress, VideoIndexProgress, VsMlrtProgress, GpuListResult, InstallResult, ModelFile, RocmMode, RocmSetting, RocmSettingResult, RocmStatus, VsMlrtVersionInfo, ModelMetadata, PreviewFrameResult, UninitializedModel, ValidateOnnxModelResult, PreviewLevels, PreviewOutput, PreviewSourceProps, PreviewSpread, TimelinePlan } from '../electron/ipc/types';

export type ImportModelResult = ModelBuildResult;
export type ModelInitProgress = ModelBuildProgress;
export type ModelImportProgress = ModelBuildProgress;
export type UpdateDownloadProgress = UpdateProgress;
export type InitializeModelResult = ModelBuildResult;

export type {
  AlignProgress,
  FilesBesideApp,
  AudioTrackRule,
  EngineBuildStatus,
  PluginDependencyProgress,
  SetupProgress,
  UpscaleProgress,
  Api3PluginUse,
  VideoIndexProgress,
  VsMlrtProgress,
  ColorimetrySettings,
  GpuInfo,
  GpuListResult,
  ChangedPackage,
  PackageVersionsResult,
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
  ExternalFilePick,
  ExternalTrack,
  ExternalTrackProbed,
  FilterBackend,
  SideChainAlignment,
  SubtitleTrackRule,
  TrackAudioCodec,
};

/**
 * window.electronAPI. Every call into main and every event from it is
 * declared in electron/ipc/contract.ts (ContractApi, EventApi); only the
 * build's capabilities and the file-path helper are written out here.
 */
export interface ElectronAPI extends Omit<ContractApi, RendererTypedMethod>, EventApi {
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
  getSettingsProfiles: () => Promise<ProfilesSnapshot>;
  saveSettingsProfile: (profile: { id?: string; name: string; settings: ProfileSettings }) => Promise<ProfileChange<{ profile: SettingsProfile }>>;
  renameSettingsProfile: (id: string, name: string) => Promise<ProfileChange<{ profile: SettingsProfile }>>;
  deleteSettingsProfile: (id: string) => Promise<ProfileChange>;
  exportSettingsProfile: (profile: SettingsProfile) => Promise<{ success: true; path: string } | { success: false; error: string; cancelled?: boolean }>;
  importSettingsProfile: () => Promise<ProfileChange<{ profile: SettingsProfile }> | { success: false; error: string; cancelled?: boolean }>;

  /** What this build can do (electron/platform/capabilities.ts). */
  capabilities: Capabilities;
  /** The path of a dropped or picked File (webUtils.getPathForFile). */
  getFilePathFromFile: (file: File) => string;
}

/** A saved profile (electron/settingsProfiles.ts), its chain typed as this side's filters. */
export type SettingsProfile = StoredSettingsProfile<Filter>;
export type ProfileSettings = StoredProfileSettings<Filter>;
export interface ProfilesSnapshot {
  profiles: SettingsProfile[];
  /** Why some profiles are hidden, or why changes are not being saved. */
  notice?: string;
}
type ProfileChange<T extends object = object> = ({ success: true } & ProfilesSnapshot & T) | { success: false; error: string };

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
  /** The user's files beside the exe that an old portable swap moved, and where they are now */
  besideApp?: FilesBesideApp;
  /** False when no set-up data folder was brought up to date for this update; absent means true */
  dataFolderKept?: boolean;
}

/** An edited filter template the update left for the user; see electron/templateReconcile.ts. */
export interface TemplateDecision {
  file: string;
  name: string;
  kind: 'edited-outdated' | 'edited-dropped';
  replacement?: string;
}

export type TemplateDecisionChoice = 'replace' | 'keep' | 'remove';

/** Settings that could not be read this session, so they started from the defaults */
export interface SettingsResetInfo {
  setAsideTo: string | null;
  configFile: string;
}

export interface UpdateReportSnapshot {
  report: UpdateReport | null;
  decisions: TemplateDecision[];
  settingsReset?: SettingsResetInfo | null;
}

/** An install failure as the UI shows it: the sentence up front, the evidence behind "Details". */
export interface InstallFailureInfo {
  summary: string;
  evidence?: string;
  logPath?: string;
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

/**
 * Status of a TensorRT engine being built at runtime inside vspipe, parsed from
 * the `[vk-build]` stderr protocol (see electron/engineBuildProtocol.ts).
 * `percent` is absent when the emitting tool reports no progress.
 */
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
  /** How much of this AI model's result is kept, 0 to 1; unset is 1, its full result. */
  strength?: number;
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

/** A selectable option for a .vkfilter variable dropdown. */
export type FilterVariableOption = string | number | { value: string | number; label: string };

/** A variable a .vkfilter intentionally exposes to the application UI. */
export interface FilterVariable {
  type?: 'number' | 'string' | 'boolean';
  default?: FilterParameterValue;
  label?: string;
  description?: string;
  min?: number;
  max?: number;
  step?: number;
  options?: FilterVariableOption[];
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
    strength?: number;
    parameters?: FilterParameterValues;
    variables?: FilterVariables;
    editor?: FilterEditor;
  }[];
  createdAt?: string;
  description?: string;
  /** Set on import: one plain sentence per added track that was left out, and why. */
  droppedTracks?: string[];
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
    /**
     * The edited timeline (Tracks) the item renders in place of its video,
     * which then only names the output: the cuts and each clip's own chain,
     * as Start would render them. A clip without its own chain runs the
     * item's filters; the segment does not apply.
     */
    timeline?: TimelinePlan;
  };
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
