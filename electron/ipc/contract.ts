// electron/ipc/contract.ts
//
// The IPC between renderer and main, declared once. Each entry is a method
// of window.electronAPI: its channel, a schema for its arguments, and the
// type it resolves to. From this one table:
//   - main registers the handler with handleContract (handle.ts), which
//     validates the arguments and type-checks the implementation;
//   - the preload builds the method (preload.ts loops over the table);
//   - the renderer's ElectronAPI type gains it (src/electron.d.ts extends
//     ContractApi).
// So a method cannot take one shape in the renderer and another in main.
// The events main sends back are a second table at the end (ipcEvents).
// Every call and event goes through these; contractRatchet.test.ts fails on
// a handler registered, or an event sent, any other way.
//
// The preload is bundled (scripts/bundlePreload.mjs), so this file may be
// imported there; keep it to zod, type-only imports and modules that import
// nothing but zod themselves (encodingSupportTypes.ts, pipelineSettings.ts).

import { z } from 'zod';
import type {
  AlignProgress,
  ColorimetrySettings,
  EngineBuildStatus,
  ModelBuildProgress,
  PluginDependencyProgress,
  SetupProgress,
  UpdateProgress,
  UpscaleProgress,
  VideoIndexProgress,
  VsMlrtProgress,
  GpuListResult,
  GpuStats,
  InstallResult,
  ModelFile,
  ModelMetadata,
  PreviewFrameResult,
  PreviewOutput,
  ProfileProgress,
  Api3PluginUse,
  RocmSettingResult,
  UninitializedModel,
  UpdateInfo,
  UpdateMode,
  SettingsResetInfo,
  UpdateReport,
  UpdateResult,
  ValidateOnnxModelResult,
  VsMlrtVersionInfo,
} from './types';
import { NVENC_FORMATS, type EncodingSupport } from '../encodingSupportTypes';
import type { BackendId } from '../providers/descriptors';
import { pipelineSettingsSchema, type PipelineSettings } from '../pipelineSettings';
import type { EncodingSettings } from '../encodingSettings';
import type { TemplateDecision } from '../templateReconcile';
import type { ContainerTrack, ExternalFilePick } from '../mediaTracks';
import type { SideChainAlignment } from '../chainGraph';
import type { RepositoryEntry } from '../filterRepositoryTypes';
import type { AvsImportResult, AvsPluginsState } from '../avsPluginsTypes';
import type { ComponentSnapshot } from '../componentCatalog';
import type { ProfileReport } from '../profileReport';
import type { SettingsProfile } from '../settingsProfiles';
import type { EngineStaleReason } from '../engineCatalog';

type Args = z.ZodTuple<readonly z.ZodTypeAny[], null>;

export interface IpcDef<A extends Args = Args, R = unknown> {
  channel: string;
  args: A;
  /** Answered with sendSync and event.returnValue instead of invoke. */
  sync?: true;
  /** Phantom: carries the result type, never set. */
  readonly result?: R;
}

/** An entry: `def('channel', z.tuple([...]))<Result>()`. */
function def<A extends Args>(channel: string, args: A) {
  return <R>(): IpcDef<A, R> => ({ channel, args });
}

/** What a synchronous entry answers; a failure is a value, as nothing can reject. */
export type SyncResult = { success: true } | { success: false; error: string };

/**
 * A synchronous entry, for the one moment an invoke is too late: while the
 * window unloads, an async reply may never arrive.
 */
function defSync<A extends Args>(channel: string, args: A) {
  return <R extends SyncResult>(): IpcDef<A, R> & { sync: true } => ({ channel, args, sync: true });
}

const none = z.tuple([]);

export interface UpdateReportSnapshot {
  report: UpdateReport | null;
  decisions: TemplateDecision[];
  /**
   * This session's settings file could not be read, so settings started
   * from the defaults (the "Settings reset" notice): the update notice must
   * not say the settings were kept. Null when they loaded.
   */
  settingsReset?: SettingsResetInfo | null;
}

/**
 * Web pages only. The catalog links to whatever site a model came from, so
 * there is no list of hosts; but nothing but http(s) is handed to the shell,
 * which would otherwise open file: paths and any registered protocol handler.
 */
const webUrl = z.string().refine(url => /^https?:\/\//i.test(url), 'not a web address');

/** Release pages only: the update dialog opens what GitHub's API answered. */
const releaseUrl = z.string().refine(
  url => url.startsWith('https://github.com/Kim2091/vapourkit/'),
  'not a Vapourkit release page',
);

type Outcome<T extends object = object> = ({ success: true } & T) | { success: false; error: string };

const discordSettings = z.object({ enabled: z.boolean() });
const discordActivity = z.object({
  details: z.string().optional(),
  state: z.string().optional(),
  /** Unix timestamp in seconds. */
  startTimestamp: z.number().optional(),
});

/**
 * Records main stores as they come and hands back unread (the queue, filter
 * templates, workflows, the saved filter list). Main checks they are objects; their fields are the renderer's
 * business, so the renderer declares their types (see RendererTypedMethod).
 */
const record = z.looseObject({});
/** What main hands back: any object; the renderer restates the type. */
type StoredRecord = object;

/** A filter template: main validates the rest (filterValidation.ts). */
const filterTemplate = z.looseObject({ name: z.string().min(1), code: z.string() });

/** A source video as get-video-info reads it (videoInfoHandlers.ts). */
export interface SourceVideoInfo {
  path: string;
  name: string;
  size: number;
  sizeFormatted: string;
  resolution?: string;
  fps?: number;
  pixelFormat?: string;
  codec?: string;
  container?: string;
  scanType?: string;
  colorSpace?: string;
  duration?: string;
  frameCount?: number;
  tracks?: ContainerTrack[];
}

/**
 * An object the renderer defines and main only reads from (a filter step).
 * Its input type is plain `object`, so the renderer's interfaces pass as they
 * are without being restated here.
 */
const rendererObject = z.custom<object>(
  value => typeof value === 'object' && value !== null && !Array.isArray(value),
  'expected an object',
);

/** The workflow a run, validation or preview renders. */
const workflowArgs = {
  videoPath: z.string().min(1),
  modelPath: z.string().nullable(),
  /** Resolved by resolveBackendId, which falls back for unknown names. */
  defaultBackend: z.string().optional(),
  upscalingEnabled: z.boolean().optional(),
  filters: z.array(rendererObject).optional(),
  upscalePosition: z.number().optional(),
  numStreams: z.number().optional(),
  segment: z.object({ enabled: z.boolean(), startFrame: z.number(), endFrame: z.number() }).optional(),
} as const;

/**
 * An edited timeline to render in place of the one video (timelinePlan.ts).
 * With one, videoPath is its first clip's source and no segment applies.
 */
const timelinePlan = z.object({
  width: z.number().int().positive().max(16384),
  height: z.number().int().positive().max(16384),
  fps: z.number().positive().max(1000),
  items: z.array(z.object({
    path: z.string().min(1).nullable(),
    in: z.number().int().nonnegative(),
    out: z.number().int().nonnegative(),
    length: z.number().int().positive(),
    workflow: z.array(rendererObject).max(200).optional(),
  })).min(1).max(5000),
}).optional();

/** A frame number, output index, stream id or width. */
const frameIndex = z.number().int().nonnegative();

const modelType = z.enum(['vsr', 'image']);

/** What building a TensorRT engine for an ONNX model takes (modelHandlers.ts). */
const engineBuild = {
  onnxPath: z.string().min(1),
  modelName: z.string().min(1),
  minShapes: z.string(),
  optShapes: z.string(),
  maxShapes: z.string(),
  useFp32: z.boolean(),
  useBf16: z.boolean().optional(),
  modelType: modelType.optional(),
  temporalFrames: z.number().int().nonnegative().optional(),
  displayTag: z.string().optional(),
  useStaticShape: z.boolean().optional(),
  useCustomTrtexecParams: z.boolean().optional(),
  customTrtexecParams: z.string().optional(),
};
const initializeModelParams = z.object({
  ...engineBuild,
  /** Rebuild this engine in place (same name), instead of naming a new one from precision and size. */
  targetEnginePath: z.string().min(1).optional(),
});
const importModelParams = z.object({
  ...engineBuild,
  /** Resolved by resolveProvider, which falls back for unknown names. */
  backend: z.string().optional(),
  skipValidation: z.boolean().optional(),
});
export type InitializeModelParams = z.input<typeof initializeModelParams>;
export type ImportModelParams = z.input<typeof importModelParams>;
export interface ModelBuildResult {
  success: boolean;
  enginePath?: string;
  error?: string;
  /** A failed build's output, for "Details"; error is the plain summary. */
  details?: string;
}

const modelCategory = z.union([z.string(), z.array(z.string())]);

const colorimetrySettings = z.object({
  overwriteMatrix: z.boolean(),
  matrix709: z.boolean(),
  defaultMatrix: z.enum(['709', '170m']),
  defaultPrimaries: z.enum(['709', '601']),
  defaultTransfer: z.enum(['709', '170m']),
});

type Done = { success: boolean };
type DoneOr<T extends object = object> = { success: boolean; error?: string } & Partial<T>;

/** A workflow to export: main reads its filters and encoding settings. */
const workflowToExport = z.looseObject({ filters: z.array(record) });

/** The saved profiles, and anything the user should know about the file they came from. */
export interface ProfilesSnapshot {
  profiles: SettingsProfile[];
  notice?: string;
}
/** A profile to save: main checks the settings (settingsProfiles.ts). Without an id it is a new one. */
const profileToSave = z.object({ id: z.string().min(1).max(100).optional(), name: z.string().max(200), settings: record });
const profileId = z.string().min(1).max(100);

export const ipcContract = {
  // In-app updates (updateHandlers.ts)
  checkForUpdates: def('check-for-updates', none)<{ success: boolean; data?: UpdateInfo & { mode: UpdateMode }; error?: string }>(),
  openReleasesPage: def('open-releases-page', none)<{ success: boolean; error?: string }>(),
  openReleaseUrl: def('open-release-url', z.tuple([releaseUrl]))<{ success: boolean; error?: string }>(),
  downloadUpdate: def('update-download', none)<UpdateResult>(),
  installUpdate: def('update-install', none)<UpdateResult>(),

  // The post-update notice and the built-in templates (updateReportHandlers.ts)
  getUpdateReport: def('update-report-get', none)<UpdateReportSnapshot>(),
  markUpdateReportSeen: def('update-report-mark-seen', none)<void>(),
  clearUpdateReport: def('update-report-clear', none)<void>(),
  resolveTemplateDecision: def('update-report-resolve', z.tuple([z.string().min(1), z.enum(['replace', 'keep', 'remove'])]))<UpdateReportSnapshot & { backupPath?: string }>(),
  openTemplateBackups: def('update-report-open-backups', none)<void>(),
  getMissingBundledTemplates: def('templates-missing-bundled', none)<string[]>(),
  restoreMissingBundledTemplates: def('templates-restore-bundled', none)<string[]>(),

  // File pickers and folders (dialogHandlers.ts)
  selectVideoFile: def('select-video-file', none)<string[] | null>(),
  selectReferenceVideo: def('select-reference-video', none)<string | null>(),
  selectOnnxFile: def('select-onnx-file', none)<string | null>(),
  selectTemplateFile: def('select-template-file', none)<string | null>(),
  selectExternalTrack: def('select-external-track', z.tuple([z.object({ kind: z.enum(['audio', 'subtitle', 'any']).optional() }).optional()]))<ExternalFilePick | null>(),
  selectOutputFile: def('select-output-file', z.tuple([z.string()]))<string | null>(),
  selectWorkflowFile: def('select-workflow-file', z.tuple([z.enum(['open', 'save'])]))<string | null>(),
  selectFolder: def('select-folder', none)<string | null>(),
  openOutputFolder: def('open-output-folder', z.tuple([z.string().min(1)]))<void>(),
  openLogsFolder: def('open-logs-folder', none)<{ success: boolean }>(),
  openConfigFolder: def('open-config-folder', none)<{ success: boolean }>(),
  openVSPluginsFolder: def('open-vs-plugins-folder', none)<{ success: boolean }>(),
  openVSScriptsFolder: def('open-vs-scripts-folder', none)<{ success: boolean }>(),
  openExternal: def('open-external', z.tuple([webUrl]))<{ success: boolean }>(),

  // Colour lookup tables (lutHandlers.ts). The text crosses unparsed, so the
  // renderer's tested parser is the only one and its errors reach the UI.
  selectLutFile: def('select-lut-file', z.tuple([z.enum(['open', 'save']), z.string().optional()]))<string | null>(),
  writeLutFile: def('write-lut-file', z.tuple([z.string().min(1), z.string()]))<Outcome<{ path: string }>>(),
  readLutFile: def('read-lut-file', z.tuple([z.string().min(1)]))<Outcome<{ text: string; name: string }>>(),
  installLut: def('install-lut', z.tuple([z.string(), z.string()]))<Outcome<{ path: string; name: string }>>(),

  // Discord Rich Presence (discordRichPresenceHandlers.ts)
  getDiscordRichPresenceSettings: def('get-discord-rich-presence-settings', none)<z.infer<typeof discordSettings>>(),
  setDiscordRichPresenceSettings: def('set-discord-rich-presence-settings', z.tuple([discordSettings]))<{ success: boolean; error?: string }>(),
  setDiscordRichPresenceActivity: def('set-discord-rich-presence-activity', z.tuple([discordActivity]))<{ success: boolean }>(),
  clearDiscordRichPresence: def('clear-discord-rich-presence', none)<{ success: boolean }>(),

  // Lining up a Load Video's file with the main video (alignHandlers.ts);
  // progress arrives as 'align-progress' events.
  alignSideChain: def('align-side-chain', z.tuple([z.object({ id: z.string().min(1), mainPath: z.string().min(1), refPath: z.string().min(1) })]))<
    | { success: true; alignment: SideChainAlignment }
    | { success: false; error: string; cancelled?: boolean }
  >(),
  cancelAlign: def('cancel-align', z.tuple([z.string()]))<{ success: boolean }>(),

  // The online filter repository (filterRepositoryHandlers.ts). These throw
  // on failure; the message is what the renderer shows.
  listFilterRepository: def('filter-repository-list', z.tuple([z.boolean()]))<RepositoryEntry[]>(),
  lookupRepositoryFilter: def('filter-repository-lookup', z.tuple([z.string().min(1).max(200)]))<RepositoryEntry>(),
  installRepositoryFilter: def('filter-repository-install', z.tuple([z.string().min(1).max(300)]))<{ message: string }>(),
  uninstallRepositoryFilter: def('filter-repository-uninstall', z.tuple([z.string().min(1).max(300)]))<{ message: string }>(),

  // AviSynth plugins, Windows only (avsPluginHandlers.ts)
  listAvsPlugins: def('avs-plugins-list', none)<AvsPluginsState>(),
  pickAvsPluginDll: def('avs-plugins-pick-dll', none)<string | null>(),
  importAvsPlugin: def('avs-plugins-import', z.tuple([z.string().min(1).max(1024)]))<AvsImportResult>(),
  scanAvsPlugin: def('avs-plugins-scan', z.tuple([z.string().min(1).max(260)]))<AvsImportResult>(),
  removeAvsPlugin: def('avs-plugins-remove', z.tuple([z.string().min(1).max(260)]))<{ message: string }>(),
  openAvsPluginsFolder: def('avs-plugins-open-folder', none)<string>(),

  // The saved queue (queueHandlers.ts)
  getQueue: def('get-queue', none)<StoredRecord[]>(),
  saveQueue: def('save-queue', z.tuple([z.array(record)]))<{ success: boolean; error?: string }>(),
  saveQueueSync: defSync('save-queue-sync', z.tuple([z.array(record)]))<SyncResult>(),
  clearQueue: def('clear-queue', none)<{ success: boolean; error?: string }>(),

  // Filter templates (templateHandlers.ts)
  getFilterTemplates: def('get-filter-templates', none)<StoredRecord[]>(),
  saveFilterTemplate: def('save-filter-template', z.tuple([filterTemplate]))<{ success: boolean; error?: string }>(),
  deleteFilterTemplate: def('delete-filter-template', z.tuple([z.string().min(1)]))<{ success: boolean; error?: string }>(),
  importTemplateFile: def('import-template-file', z.tuple([z.string().min(1)]))<{ success: boolean; template?: StoredRecord; error?: string; warnings?: string[] }>(),

  // Workflow files (workflowHandlers.ts)
  exportWorkflow: def('export-workflow', z.tuple([workflowToExport, z.string().min(1)]))<{ success: boolean; error?: string }>(),
  importWorkflow: def('import-workflow', z.tuple([z.string().min(1)]))<{ success: boolean; workflow?: StoredRecord; error?: string }>(),

  // Profiles: named sets of chain, encoding and processing settings (settingsProfileHandlers.ts)
  getSettingsProfiles: def('settings-profiles-get', none)<ProfilesSnapshot>(),
  saveSettingsProfile: def('settings-profiles-save', z.tuple([profileToSave]))<Outcome<ProfilesSnapshot & { profile: SettingsProfile }>>(),
  renameSettingsProfile: def('settings-profiles-rename', z.tuple([profileId, z.string().max(200)]))<Outcome<ProfilesSnapshot & { profile: SettingsProfile }>>(),
  deleteSettingsProfile: def('settings-profiles-delete', z.tuple([profileId]))<Outcome<ProfilesSnapshot>>(),
  /** Asks where to save, then writes the profile as given (model paths already portable). */
  exportSettingsProfile: def('settings-profiles-export', z.tuple([record]))<{ success: true; path: string } | { success: false; error: string; cancelled?: boolean }>(),
  /** Asks for a .vkprofile file and adds its profile, renamed if the name is taken. */
  importSettingsProfile: def('settings-profiles-import', none)<
    | ({ success: true; profile: SettingsProfile } & ProfilesSnapshot)
    | { success: false; error: string; cancelled?: boolean }
  >(),

  // Reading a source video (videoInfoHandlers.ts); indexing progress arrives
  // as 'video-index-progress' events.
  getVideoInfo: def('get-video-info', z.tuple([z.string().min(1)]))<SourceVideoInfo>(),

  // Validating and running a workflow (upscaleHandlers.ts); progress arrives
  // as 'upscale-progress' and 'video-index-progress' events.
  getOutputResolution: def('get-output-resolution', z.tuple([
    workflowArgs.videoPath, workflowArgs.modelPath, workflowArgs.defaultBackend, workflowArgs.upscalingEnabled,
    workflowArgs.filters, workflowArgs.upscalePosition, workflowArgs.numStreams, z.number().optional(), timelinePlan,
  ]))<{
    resolution: string | null;
    fps: number | null;
    pixelFormat?: string | null;
    codec?: string;
    scanType?: string;
    error?: string;
  }>(),
  cancelValidation: def('cancel-validation', none)<{ success: boolean; cancelled?: boolean }>(),
  startUpscale: def('start-upscale', z.tuple([
    workflowArgs.videoPath, workflowArgs.modelPath, z.string(), workflowArgs.defaultBackend, workflowArgs.upscalingEnabled,
    workflowArgs.filters, workflowArgs.upscalePosition, workflowArgs.numStreams, workflowArgs.segment, z.boolean().optional(), timelinePlan,
  ]))<{ success: boolean; outputPath?: string; error?: string }>(),
  cancelUpscale: def('cancel-upscale', none)<{ success: boolean }>(),
  /**
   * A short profile run of the workflow (profileHandlers.ts): where its time
   * goes, stage by stage. It takes the processing slot, so it is refused while
   * a render runs. Progress arrives as 'profile-progress' events.
   */
  startProfile: def('start-profile', z.tuple([z.object({
    videoPath: workflowArgs.videoPath,
    defaultBackend: workflowArgs.defaultBackend,
    filters: workflowArgs.filters,
    numStreams: workflowArgs.numStreams,
    segment: workflowArgs.segment,
    timeline: timelinePlan,
    /** The scrubber's frame: the source's, or the timeline's. */
    playhead: frameIndex,
    /** Frames of what the script reads: the source's, or the timeline's. */
    sourceFrames: frameIndex,
    frames: z.union([z.literal(60), z.literal(150), z.literal(300)]),
    /** Through the user's video encoder into the null muxer, instead of to nowhere. */
    includeEncoder: z.boolean(),
    /** Also time each TensorRT model alone, after the run. */
    modelCeiling: z.boolean(),
  })]))<Outcome<{ report: ProfileReport; text: string; savedTo: string | null }>>(),
  cancelProfile: def('cancel-profile', none)<{ success: boolean }>(),
  /** Saves a profile report's JSON where the user picks. */
  saveProfileReport: def('save-profile-report', z.tuple([z.string().min(2).max(16 * 1024 * 1024)]))<{ success: boolean; path?: string; cancelled?: boolean; error?: string }>(),
  killUpscale: def('kill-upscale', none)<{ success: boolean }>(),
  compareVideos: def('compare-videos', z.tuple([z.string().min(1), z.string().min(1)]))<{ success: boolean; error?: string }>(),

  // Previewing a workflow (previewHandlers.ts): vs-view, the in-app chain
  // preview (frames for playback arrive on the 'preview-port' MessagePort),
  // and single frames of a source.
  setPreviewEnabled: def('set-preview-enabled', z.tuple([z.boolean()]))<{ success: boolean }>(),
  launchVsePreviewer: def('launch-vse-previewer', z.tuple([
    workflowArgs.videoPath, workflowArgs.modelPath, workflowArgs.defaultBackend, workflowArgs.upscalingEnabled,
    workflowArgs.filters, workflowArgs.numStreams, workflowArgs.segment, timelinePlan,
  ]))<{ success: boolean; error?: string }>(),
  previewOpen: def('preview-open', z.tuple([
    workflowArgs.videoPath, workflowArgs.modelPath, workflowArgs.defaultBackend, workflowArgs.upscalingEnabled,
    workflowArgs.filters, workflowArgs.numStreams, workflowArgs.segment, timelinePlan,
  ]))<{
    success: boolean;
    error?: string;
    cancelled?: boolean;
    outputs?: PreviewOutput[];
    /** Names the playback port this open handed over. */
    token?: string;
    /** Bridged API 3 plugins the script used. */
    api3Plugins?: Api3PluginUse[];
  }>(),
  /**
   * Opens a session in the background on what previewOpen would open with
   * these arguments, for previewOpen to take over; nothing is shown from it.
   * Asked again with the same chain, it only decodes the new start frame.
   */
  previewWarm: def('preview-warm', z.tuple([
    workflowArgs.videoPath, workflowArgs.modelPath, workflowArgs.defaultBackend, workflowArgs.upscalingEnabled,
    workflowArgs.filters, workflowArgs.numStreams, workflowArgs.segment, timelinePlan,
    /** The source frame Play would start from, decoded ahead so Play starts at once; null for none. */
    frameIndex.nullable(),
  ]))<{ success: boolean; error?: string; cancelled?: boolean }>(),
  /** Ends the session opened ahead, if any. */
  previewUnwarm: def('preview-unwarm', none)<{ success: boolean }>(),
  /** Stops an open in flight, including a preflight sitting in an engine build. */
  previewCancel: def('preview-cancel', none)<{ success: boolean; cancelled: boolean }>(),
  previewClose: def('preview-close', none)<{ success: boolean }>(),
  previewSelect: def('preview-select', z.tuple([frameIndex]))<{ success: boolean; error?: string }>(),
  previewFrame: def('preview-frame', z.tuple([frameIndex, frameIndex]))<PreviewFrameResult>(),
  /** Starts pushing frames down the playback port. */
  previewPlay: def('preview-play', z.tuple([z.object({
    /** Caller-assigned id, echoed on every frame so stale ones can be dropped. */
    stream: frameIndex,
    output: frameIndex,
    /** First frame, in the output's own numbering. */
    from: frameIndex,
    width: frameIndex,
    /** Frames the server may send before it waits for more credit. */
    credits: z.number().int().positive().max(64),
    prefetch: z.number().int().positive().max(16).optional(),
  })]))<{ success: boolean; error?: string; stream?: number; prefetch?: number; from?: number }>(),
  previewStop: def('preview-stop', z.tuple([frameIndex]))<{ success: boolean; error?: string; n?: number | null }>(),
  /** A JPEG data URL, or null when ffmpeg could not make one. */
  getVideoThumbnail: def('get-video-thumbnail', z.tuple([z.string().min(1)]))<string | null>(),
  /**
   * Frame `n` of a file as a data URL: lossless PNG at full size, or with
   * draftWidth a JPEG no wider than that (shown while the scrubber is dragged).
   * A request on a lane stops the one before it on the same lane, which then
   * resolves null.
   */
  getVideoFrameAt: def('get-video-frame-at', z.tuple([z.string().min(1), z.number().nonnegative(), z.number().positive(),
    z.object({
      draftWidth: z.number().int().min(16).max(7680).optional(),
      lane: z.string().min(1).max(32).optional(),
    }).optional()]))<string | null>(),
  /** Starts making the small pictures shown while the scrubber is dragged (scrubCache.ts). */
  scrubPrepare: def('scrub-prepare', z.tuple([z.string().min(1), frameIndex]))<{ success: boolean }>(),
  /** The cached picture nearest to a source frame, as JPEG bytes, if it has been made. */
  scrubPicture: def('scrub-picture', z.tuple([z.string().min(1), frameIndex]))<{ data: Uint8Array; n: number } | null>(),
  /**
   * The sound the preview plays with the picture: a video: URL of a small
   * Opus copy of the first audio track, and where it starts on the picture's
   * clock. Null when the video has no audio or it could not be copied.
   */
  previewAudio: def('preview-audio', z.tuple([z.string().min(1)]))<{ url: string; offset: number } | null>(),
  /** Normalized 0..1 peak amplitudes across a source's audio track for timeline waveforms. */
  getAudioWaveform: def('get-audio-waveform', z.tuple([z.string().min(1), z.number().int().nonnegative().optional()]))<number[] | null>(),

  // Setup, the plugin packages and the GPU (dependencyHandlers.ts); progress
  // arrives as 'setup-progress' and 'plugin-dependency-progress' events.
  checkDependencies: def('check-dependencies', none)<boolean>(),
  getInferenceBackendInfo: def('get-inference-backend-info', none)<{ hasCudaSupport: boolean; backend: BackendId }>(),
  getGpuStats: def('get-gpu-stats', none)<GpuStats | null>(),
  /** Why NVENC encoding cannot work on this NVIDIA driver, or null. */
  getNvencDriverProblem: def('get-nvenc-driver-problem', none)<string | null>(),
  checkEncodingSupport: def('check-encoding-support', z.tuple([z.object({
    encoder: z.enum(['h264_nvenc', 'hevc_nvenc', 'av1_nvenc']),
    pixelFormat: z.string().refine(value => value === 'match_input' || value in NVENC_FORMATS, 'not a format NVENC is tested with'),
  })]))<EncodingSupport>(),
  setupDependencies: def('setup-dependencies', none)<InstallResult & { phase?: 'core' | 'plugins' }>(),
  retrySetupPlugins: def('retry-setup-plugins', none)<InstallResult>(),
  /**
   * `partial` (the default) installs what is missing and keeps every filter
   * and script the user changed; `complete` reinstalls the plugin packages
   * from scratch and puts every shipped filter and script back to stock.
   */
  installPluginDependencies: def('install-plugin-dependencies', z.tuple([z.enum(['partial', 'complete']).optional()]))<InstallResult>(),
  uninstallPluginDependencies: def('uninstall-plugin-dependencies', none)<InstallResult>(),
  checkPluginDependencies: def('check-plugin-dependencies', none)<{ installed: boolean; packages: string[] }>(),
  cancelPluginDependencyInstall: def('cancel-plugin-dependency-install', none)<{ success: boolean }>(),

  // The models folder (modelHandlers.ts); build and import progress arrive
  // as 'model-init-progress' and 'model-import-progress' events.
  getAvailableModels: def('get-available-models', none)<ModelFile[]>(),
  getUninitializedModels: def('get-uninitialized-models', none)<UninitializedModel[]>(),
  initializeModel: def('initialize-model', z.tuple([initializeModelParams]))<ModelBuildResult>(),
  importCustomModel: def('import-custom-model', z.tuple([importModelParams]))<ModelBuildResult>(),
  cancelModelImport: def('cancel-model-import', none)<{ success: boolean }>(),
  forceStopModelImport: def('force-stop-model-import', none)<{ success: boolean }>(),
  validateOnnxModel: def('validate-onnx-model', z.tuple([z.string().min(1)]))<ValidateOnnxModelResult>(),
  getModelMetadata: def('get-model-metadata', z.tuple([z.string().min(1)]))<ModelMetadata | null>(),
  updateModelMetadata: def('update-model-metadata', z.tuple([z.string().min(1), z.object({
    useFp32: z.boolean(),
    useBf16: z.boolean(),
    modelType,
    temporalFrames: z.number().int().nonnegative(),
    displayTag: z.string(),
    description: z.string(),
    category: modelCategory,
    createdAt: z.string(),
  }).partial()]))<{ success: boolean; error?: string }>(),
  /** Engines that should be rebuilt on this machine, by path, with the reasons (engineCatalog.ts). */
  checkEngines: def('check-engines', none)<Record<string, EngineStaleReason[]>>(),
  deleteModel: def('delete-model', z.tuple([z.string().min(1), z.string().min(1)]))<{ success: boolean; error?: string }>(),
  renameModel: def('rename-model', z.tuple([z.string().min(1), z.string().min(1), z.string().min(1)]))<{ success: boolean; newPath?: string; newId?: string; error?: string }>(),
  getModelCategories: def('get-model-categories', none)<string[]>(),
  updateModelCategory: def('update-model-category', z.tuple([z.string().min(1), modelCategory.optional()]))<{ success: boolean; error?: string }>(),

  // Settings and app state (configHandlers.ts)
  getPipelineSettings: def('get-pipeline-settings', none)<PipelineSettings>(),
  setPipelineSettings: def('set-pipeline-settings', z.tuple([pipelineSettingsSchema]))<void>(),
  getColorimetrySettings: def('get-colorimetry-settings', none)<ColorimetrySettings>(),
  setColorimetrySettings: def('set-colorimetry-settings', z.tuple([colorimetrySettings]))<Done>(),
  getEncodingSettings: def('get-encoding-settings', none)<EncodingSettings>(),
  /** Checked by configManager.setEncodingSettings; success is false when it was not valid. */
  setEncodingSettings: def('set-encoding-settings', z.tuple([z.unknown()]))<Done>(),
  getDefaultFfmpegArgs: def('get-default-ffmpeg-args', none)<{ args: string }>(),
  getOutputFormat: def('get-output-format', none)<{ format: string }>(),
  setOutputFormat: def('set-output-format', z.tuple([z.string().min(1)]))<Done>(),
  getProcessingFormat: def('get-processing-format', none)<{ format: string }>(),
  setProcessingFormat: def('set-processing-format', z.tuple([z.string().min(1)]))<Done>(),
  getVideoCompareArgs: def('get-video-compare-args', none)<{ args: string }>(),
  setVideoCompareArgs: def('set-video-compare-args', z.tuple([z.string()]))<Done>(),
  getDefaultVideoCompareArgs: def('get-default-video-compare-args', none)<{ args: string }>(),
  getDefaultOutputFolder: def('get-default-output-folder', none)<{ folder: string | null }>(),
  setDefaultOutputFolder: def('set-default-output-folder', z.tuple([z.string().nullable()]))<Done>(),
  getDescriptiveNamingEnabled: def('get-descriptive-naming-enabled', none)<{ enabled: boolean }>(),
  setDescriptiveNamingEnabled: def('set-descriptive-naming-enabled', z.tuple([z.boolean()]))<Done>(),
  getShowQueue: def('get-show-queue', none)<{ show: boolean }>(),
  setShowQueue: def('set-show-queue', z.tuple([z.boolean()]))<Done>(),
  getEncodingSettingsExpanded: def('get-encoding-settings-expanded', none)<{ expanded: boolean }>(),
  setEncodingSettingsExpanded: def('set-encoding-settings-expanded', z.tuple([z.boolean()]))<Done>(),
  getFilterConfigurations: def('get-filter-configurations', none)<StoredRecord[]>(),
  setFilterConfigurations: def('set-filter-configurations', z.tuple([z.array(rendererObject)]))<Done>(),
  /** Which ROCm MIGraphX runs against (Linux), with what it resolves to. */
  getRocmSetting: def('get-rocm-setting', none)<RocmSettingResult>(),
  setRocmSetting: def('set-rocm-setting', z.tuple([z.object({
    mode: z.enum(['auto', 'environment', 'custom']),
    customRoot: z.string().optional(),
  })]))<RocmSettingResult>(),
  getGpus: def('get-gpus', none)<GpuListResult>(),
  /** An index into the last getGpus list, or null for the default GPU. */
  setGpu: def('set-gpu', z.tuple([z.number().int().nonnegative().nullable()]))<Done>(),
  getVersion: def('get-version', none)<{ version: string }>(),
  readLogTail: def('read-log-tail', z.tuple([z.number().int().positive().max(100000).optional()]))<{ lines: string[]; hasNewContent: boolean; error?: string }>(),
  resetLogCache: def('reset-log-cache', none)<Done>(),
  reloadBackend: def('reload-backend', none)<DoneOr>(),
  fileExists: def('file-exists', z.tuple([z.string()]))<boolean>(),

  // TensorRT engines and the vs-mlrt they were built with (configHandlers.ts);
  // update progress arrives as 'vsmlrt-update-progress' events.
  checkVsMlrtVersion: def('check-vsmlrt-version', none)<VsMlrtVersionInfo>(),
  clearEngineFiles: def('clear-engine-files', none)<{ success: boolean; deletedCount: number; deleted?: string[]; error?: string }>(),
  updateVsMlrtVersion: def('update-vsmlrt-version', none)<DoneOr<{ version: string }>>(),
  updateVsMlrtPlugin: def('update-vsmlrt-plugin', none)<DoneOr<{ version: string }>>(),

  // The model catalog (modelCatalogHandlers.ts)
  listCatalogModels: def('model-catalog-list', none)<ComponentSnapshot>(),
  installCatalogModel: def('model-catalog-install', z.tuple([z.object({
    id: z.string().min(1).max(80),
    version: z.string().min(1).max(60),
    experimental: z.boolean(),
    accepted: z.boolean(),
  }).strict()]))<{ message: string }>(),
} satisfies Record<string, IpcDef>;

export type IpcContract = typeof ipcContract;
export type ContractMethod = keyof IpcContract;

export type ContractArgs<K extends ContractMethod> = z.input<IpcContract[K]['args']>;
export type ContractParsedArgs<K extends ContractMethod> = z.output<IpcContract[K]['args']>;
export type ContractResult<K extends ContractMethod> = IpcContract[K] extends IpcDef<Args, infer R> ? R : never;

/** The window.electronAPI methods the contract declares. */
export type ContractApi = {
  [K in ContractMethod]: (...args: ContractArgs<K>) => IpcContract[K] extends { sync: true } ? ContractResult<K> : Promise<ContractResult<K>>;
};

/**
 * Methods whose payloads are records the renderer owns (StoredRecord above).
 * The channel and the checks in main still come from the table; the
 * renderer's ElectronAPI restates only their types, with its own interfaces.
 */
export type RendererTypedMethod =
  | 'getQueue' | 'saveQueue' | 'saveQueueSync'
  | 'getFilterTemplates' | 'saveFilterTemplate' | 'importTemplateFile'
  | 'exportWorkflow' | 'importWorkflow'
  | 'getSettingsProfiles' | 'saveSettingsProfile' | 'renameSettingsProfile' | 'deleteSettingsProfile'
  | 'exportSettingsProfile' | 'importSettingsProfile'
  | 'getFilterConfigurations';

// ---- Events ----------------------------------------------------------------
//
// What main sends the renderer unasked, each as an onX subscription on
// window.electronAPI: main sends with sendEvent (send.ts), the preload builds
// the subscription from this table, and the renderer's type gains it
// (EventApi). The payload type is the one place either side learns its shape.

export interface IpcEvent<P = unknown> {
  channel: string;
  /** Phantom: carries the payload type, never set. */
  readonly payload?: P;
}

function event<P>(channel: string): IpcEvent<P> {
  return { channel };
}

export const ipcEvents = {
  onSetupProgress: event<SetupProgress>('setup-progress'),
  onPluginDependencyProgress: event<PluginDependencyProgress>('plugin-dependency-progress'),
  onModelInitProgress: event<ModelBuildProgress>('model-init-progress'),
  onModelImportProgress: event<ModelBuildProgress>('model-import-progress'),
  onUpscaleProgress: event<UpscaleProgress>('upscale-progress'),
  onProfileProgress: event<ProfileProgress>('profile-progress'),
  onEngineBuildProgress: event<EngineBuildStatus>('engine-build-progress'),
  onVideoIndexProgress: event<VideoIndexProgress>('video-index-progress'),
  onAlignProgress: event<AlignProgress>('align-progress'),
  onUpdateDownloadProgress: event<UpdateProgress>('update-download-progress'),
  onVsMlrtUpdateProgress: event<VsMlrtProgress>('vsmlrt-update-progress'),
} satisfies Record<string, IpcEvent>;

export type IpcEvents = typeof ipcEvents;
export type EventName = keyof IpcEvents;
export type EventPayload<K extends EventName> = IpcEvents[K] extends IpcEvent<infer P> ? P : never;

/** The window.electronAPI subscriptions: each returns its unsubscribe. */
export type EventApi = {
  [K in EventName]: (callback: (payload: EventPayload<K>) => void) => () => void;
};
