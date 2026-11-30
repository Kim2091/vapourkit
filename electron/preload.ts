// electron/preload.ts
import { contextBridge, ipcRenderer, webUtils } from 'electron';

contextBridge.exposeInMainWorld('electronAPI', {
  getPipelineSettings: () => ipcRenderer.invoke('get-pipeline-settings'),
  setPipelineSettings: (settings: import('./pipelineSettings').PipelineSettings) => ipcRenderer.invoke('set-pipeline-settings', settings),
  setPreviewEnabled: (enabled: boolean) => ipcRenderer.invoke('set-preview-enabled', enabled),
  // Dependency management
  platform: process.platform,
  checkEncodingSupport: (request: { encoder: string; pixelFormat: string }) => ipcRenderer.invoke('check-encoding-support', request),
  checkDependencies: () => ipcRenderer.invoke('check-dependencies'),
  getNvencDriverProblem: () => ipcRenderer.invoke('get-nvenc-driver-problem'),
  detectCudaSupport: () => ipcRenderer.invoke('detect-cuda-support'),
  getInferenceBackendInfo: () => ipcRenderer.invoke('get-inference-backend-info'),
  getGpuStats: () => ipcRenderer.invoke('get-gpu-stats'),
  setupDependencies: () => ipcRenderer.invoke('setup-dependencies'),
  onSetupProgress: (callback: (progress: any) => void) => {
    const listener = (event: any, progress: any) => callback(progress);
    ipcRenderer.on('setup-progress', listener);
    return () => ipcRenderer.removeListener('setup-progress', listener);
  },

  // Video operations
  selectVideoFile: () => ipcRenderer.invoke('select-video-file'),
  selectReferenceVideo: () => ipcRenderer.invoke('select-reference-video'),
  alignSideChain: (params: { id: string; mainPath: string; refPath: string }) => ipcRenderer.invoke('align-side-chain', params),
  cancelAlign: (id: string) => ipcRenderer.invoke('cancel-align', id),
  onAlignProgress: (callback: (progress: { id: string; progress: number; message: string }) => void) => {
    const listener = (_event: unknown, progress: { id: string; progress: number; message: string }) => callback(progress);
    ipcRenderer.on('align-progress', listener);
    return () => { ipcRenderer.removeListener('align-progress', listener); };
  },
  selectOnnxFile: () => ipcRenderer.invoke('select-onnx-file'),
  selectTemplateFile: () => ipcRenderer.invoke('select-template-file'),
  selectExternalTrack: (options?: { kind?: 'audio' | 'subtitle' | 'any' }) => ipcRenderer.invoke('select-external-track', options),
  getVideoInfo: (filePath: string) => ipcRenderer.invoke('get-video-info', filePath),
  onVideoIndexProgress: (callback: (progress: { percentage: number; complete: boolean }) => void) => {
    const listener = (event: any, progress: { percentage: number; complete: boolean }) => callback(progress);
    ipcRenderer.on('video-index-progress', listener);
    return () => ipcRenderer.removeListener('video-index-progress', listener);
  },
  readVideoFile: (filePath: string) => ipcRenderer.invoke('read-video-file', filePath),
  getVideoThumbnail: (filePath: string) => ipcRenderer.invoke('get-video-thumbnail', filePath),
  getVideoFrameAt: (filePath: string, frameNumber: number, fps: number) => ipcRenderer.invoke('get-video-frame-at', filePath, frameNumber, fps),
  getOutputResolution: (videoPath: string, modelPath: string | null, defaultBackend?: string, upscalingEnabled?: boolean, filters?: any, upscalePosition?: number, numStreams?: number, sourceFps?: number) =>
    ipcRenderer.invoke('get-output-resolution', videoPath, modelPath, defaultBackend, upscalingEnabled, filters, upscalePosition, numStreams, sourceFps),
  cancelValidation: () => ipcRenderer.invoke('cancel-validation'),

  // In-app chain preview — a warm VapourSynth session, one step at a time
  previewOpen: (
    videoPath: string,
    modelPath: string | null,
    defaultBackend?: string,
    upscalingEnabled?: boolean,
    filters?: any[],
    numStreams?: number,
    segment?: { enabled: boolean; startFrame: number; endFrame: number }
  ) => ipcRenderer.invoke('preview-open', videoPath, modelPath, defaultBackend, upscalingEnabled, filters, numStreams, segment),
  previewSelect: (index: number) => ipcRenderer.invoke('preview-select', index),
  previewFrame: (n: number, width: number) => ipcRenderer.invoke('preview-frame', n, width),
  previewCancel: () => ipcRenderer.invoke('preview-cancel'),
  previewClose: () => ipcRenderer.invoke('preview-close'),
  previewPlay: (options: {
    stream: number; output: number; from: number; width: number;
    credits: number; prefetch?: number;
  }) => ipcRenderer.invoke('preview-play', options),
  previewStop: (stream: number) => ipcRenderer.invoke('preview-stop', stream),
  getFilePathFromFile: (file: File) => webUtils.getPathForFile(file),
  
  // Model operations
  getAvailableModels: () => ipcRenderer.invoke('get-available-models'),
  getUninitializedModels: () => ipcRenderer.invoke('get-uninitialized-models'),
  initializeModel: (params: any) => ipcRenderer.invoke('initialize-model', params),
  onModelInitProgress: (callback: (progress: any) => void) => {
    const listener = (event: any, progress: any) => callback(progress);
    ipcRenderer.on('model-init-progress', listener);
    return () => ipcRenderer.removeListener('model-init-progress', listener);
  },
  importCustomModel: (params: any) => ipcRenderer.invoke('import-custom-model', params),
  onModelImportProgress: (callback: (progress: any) => void) => {
    const listener = (event: any, progress: any) => callback(progress);
    ipcRenderer.on('model-import-progress', listener);
    return () => ipcRenderer.removeListener('model-import-progress', listener);
  },
  getModelMetadata: (modelId: string) => ipcRenderer.invoke('get-model-metadata', modelId),
  updateModelMetadata: (modelId: string, metadata: any) => ipcRenderer.invoke('update-model-metadata', modelId, metadata),
  deleteModel: (modelPath: string, modelId: string) => ipcRenderer.invoke('delete-model', modelPath, modelId),
  renameModel: (modelPath: string, modelId: string, newName: string) => ipcRenderer.invoke('rename-model', modelPath, modelId, newName),
  cancelModelImport: () => ipcRenderer.invoke('cancel-model-import'),
  forceStopModelImport: () => ipcRenderer.invoke('force-stop-model-import'),
  validateOnnxModel: (onnxPath: string) => ipcRenderer.invoke('validate-onnx-model', onnxPath),
  
  // Model category operations
  getModelCategories: () => ipcRenderer.invoke('get-model-categories'),
  updateModelCategory: (modelId: string, category: string | string[] | undefined) => ipcRenderer.invoke('update-model-category', modelId, category),
  
  // Upscaling operations
  selectOutputFile: (defaultName: string) => ipcRenderer.invoke('select-output-file', defaultName),
  selectFolder: () => ipcRenderer.invoke('select-folder'),
  startUpscale: (videoPath: string, modelPath: string, outputPath: string, defaultBackend?: string, upscalingEnabled?: boolean, filters?: any, upscalePosition?: number, numStreams?: number, segment?: any, benchmarkMode?: boolean) =>
    ipcRenderer.invoke('start-upscale', videoPath, modelPath, outputPath, defaultBackend, upscalingEnabled, filters, upscalePosition, numStreams, segment, benchmarkMode),
  cancelUpscale: () => ipcRenderer.invoke('cancel-upscale'),
  killUpscale: () => ipcRenderer.invoke('kill-upscale'),
  onUpscaleProgress: (callback: (progress: any) => void) => {
    const listener = (event: any, progress: any) => callback(progress);
    ipcRenderer.on('upscale-progress', listener);
    return () => ipcRenderer.removeListener('upscale-progress', listener);
  },
  // Runtime TensorRT engine builds inside vspipe (see the [vk-build] protocol)
  onEngineBuildProgress: (callback: (status: any) => void) => {
    const listener = (event: any, status: any) => callback(status);
    ipcRenderer.on('engine-build-progress', listener);
    return () => ipcRenderer.removeListener('engine-build-progress', listener);
  },
  openOutputFolder: (filePath: string) => ipcRenderer.invoke('open-output-folder', filePath),
  compareVideos: (inputPath: string, outputPath: string) => ipcRenderer.invoke('compare-videos', inputPath, outputPath),
  launchVsePreviewer: (
    videoPath: string,
    modelPath: string | null,
    defaultBackend?: string,
    upscalingEnabled?: boolean,
    filters?: any[],
    numStreams?: number,
    segment?: { enabled: boolean; startFrame: number; endFrame: number }
  ) => ipcRenderer.invoke('launch-vse-previewer', videoPath, modelPath, defaultBackend, upscalingEnabled, filters, numStreams, segment),
  
  // Shell operations
  openExternal: (url: string) => ipcRenderer.invoke('open-external', url),
  
  // App information
  getVersion: () => ipcRenderer.invoke('get-version'),
  
  // Log file reading (efficient polling-based console)
  readLogTail: (maxLines?: number) => ipcRenderer.invoke('read-log-tail', maxLines),
  resetLogCache: () => ipcRenderer.invoke('reset-log-cache'),
  
  // Folder access
  openLogsFolder: () => ipcRenderer.invoke('open-logs-folder'),
  openConfigFolder: () => ipcRenderer.invoke('open-config-folder'),
  openVSPluginsFolder: () => ipcRenderer.invoke('open-vs-plugins-folder'),
  openVSScriptsFolder: () => ipcRenderer.invoke('open-vs-scripts-folder'),

  // Post-update notice: what the last update did, and the edited templates it asks about
  getUpdateReport: () => ipcRenderer.invoke('update-report-get'),
  markUpdateReportSeen: () => ipcRenderer.invoke('update-report-mark-seen'),
  clearUpdateReport: () => ipcRenderer.invoke('update-report-clear'),
  resolveTemplateDecision: (file: string, choice: 'replace' | 'keep' | 'remove') =>
    ipcRenderer.invoke('update-report-resolve', file, choice),
  openTemplateBackups: () => ipcRenderer.invoke('update-report-open-backups'),
  getMissingBundledTemplates: () => ipcRenderer.invoke('templates-missing-bundled'),
  restoreMissingBundledTemplates: () => ipcRenderer.invoke('templates-restore-bundled'),

  // Console logs
  onDevConsoleLog: (callback: (log: any) => void) => {
    const listener = (event: any, log: any) => callback(log);
    ipcRenderer.on('dev-console-log', listener);
    return () => ipcRenderer.removeListener('dev-console-log', listener);
  },
  
  // Colorimetry settings
  getColorimetrySettings: () => ipcRenderer.invoke('get-colorimetry-settings'),
  setColorimetrySettings: (settings: any) => ipcRenderer.invoke('set-colorimetry-settings', settings),
  
  // FFmpeg configuration
  getEncodingSettings: () => ipcRenderer.invoke('get-encoding-settings'),
  setEncodingSettings: (encoding: unknown) => ipcRenderer.invoke('set-encoding-settings', encoding),
  getDefaultFfmpegArgs: () => ipcRenderer.invoke('get-default-ffmpeg-args'),
  getVideoFilter: () => ipcRenderer.invoke('get-video-filter'),
  setVideoFilter: (filter: string) => ipcRenderer.invoke('set-video-filter', filter),
  
  // Output format
  getOutputFormat: () => ipcRenderer.invoke('get-output-format'),
  setOutputFormat: (format: string) => ipcRenderer.invoke('set-output-format', format),
  
  // Processing format
  getProcessingFormat: () => ipcRenderer.invoke('get-processing-format'),
  setProcessingFormat: (format: string) => ipcRenderer.invoke('set-processing-format', format),

  // Video compare configuration
  getVideoCompareArgs: () => ipcRenderer.invoke('get-video-compare-args'),
  setVideoCompareArgs: (args: string) => ipcRenderer.invoke('set-video-compare-args', args),
  getDefaultVideoCompareArgs: () => ipcRenderer.invoke('get-default-video-compare-args'),

  // Default output folder
  getDefaultOutputFolder: () => ipcRenderer.invoke('get-default-output-folder'),
  setDefaultOutputFolder: (folder: string | null) => ipcRenderer.invoke('set-default-output-folder', folder),

  // Descriptive naming
  getRocmSetting: () => ipcRenderer.invoke('get-rocm-setting'),
  setRocmSetting: (setting: { mode: string; customRoot?: string }) => ipcRenderer.invoke('set-rocm-setting', setting),
  getGpus: () => ipcRenderer.invoke('get-gpus'),
  setGpu: (index: number | null) => ipcRenderer.invoke('set-gpu', index),
  getDescriptiveNamingEnabled: () => ipcRenderer.invoke('get-descriptive-naming-enabled'),
  setDescriptiveNamingEnabled: (enabled: boolean) => ipcRenderer.invoke('set-descriptive-naming-enabled', enabled),

  // Discord Rich Presence
  getDiscordRichPresenceSettings: () => ipcRenderer.invoke('get-discord-rich-presence-settings'),
  setDiscordRichPresenceSettings: (settings: { enabled: boolean }) =>
    ipcRenderer.invoke('set-discord-rich-presence-settings', settings),
  setDiscordRichPresenceActivity: (activity: { details?: string; state?: string; startTimestamp?: number }) =>
    ipcRenderer.invoke('set-discord-rich-presence-activity', activity),
  clearDiscordRichPresence: () => ipcRenderer.invoke('clear-discord-rich-presence'),

  // Encoding settings panel state
  getEncodingSettingsExpanded: () => ipcRenderer.invoke('get-encoding-settings-expanded'),
  setEncodingSettingsExpanded: (expanded: boolean) => ipcRenderer.invoke('set-encoding-settings-expanded', expanded),

  // Panel sizes
  
  // Queue UI state
  getShowQueue: () => ipcRenderer.invoke('get-show-queue'),
  setShowQueue: (show: boolean) => ipcRenderer.invoke('set-show-queue', show),
  
  // Backend operations
  reloadBackend: () => ipcRenderer.invoke('reload-backend'),
  
  listFilterRepository: (refresh: boolean) => ipcRenderer.invoke('filter-repository-list', refresh),
  lookupRepositoryFilter: (name: string) => ipcRenderer.invoke('filter-repository-lookup', name),
  installRepositoryFilter: (id: string) => ipcRenderer.invoke('filter-repository-install', id),
  uninstallRepositoryFilter: (id: string) => ipcRenderer.invoke('filter-repository-uninstall', id),
  listAvsPlugins: () => ipcRenderer.invoke('avs-plugins-list'),
  pickAvsPluginDll: () => ipcRenderer.invoke('avs-plugins-pick-dll'),
  importAvsPlugin: (dllPath: string) => ipcRenderer.invoke('avs-plugins-import', dllPath),
  removeAvsPlugin: (filename: string) => ipcRenderer.invoke('avs-plugins-remove', filename),
  openAvsPluginsFolder: () => ipcRenderer.invoke('avs-plugins-open-folder'),
  // Filter template operations
  getFilterTemplates: () => ipcRenderer.invoke('get-filter-templates'),
  saveFilterTemplate: (template: any) => ipcRenderer.invoke('save-filter-template', template),
  deleteFilterTemplate: (name: string) => ipcRenderer.invoke('delete-filter-template', name),
  readTemplateFile: (filePath: string) => ipcRenderer.invoke('read-template-file', filePath),
  importTemplateFile: (filePath: string) => ipcRenderer.invoke('import-template-file', filePath),
  
  // File operations
  fileExists: (filePath: string) => ipcRenderer.invoke('file-exists', filePath),
  
  // Workflow operations
  selectWorkflowFile: (mode: 'open' | 'save') => ipcRenderer.invoke('select-workflow-file', mode),
  exportWorkflow: (workflow: any, filePath: string) => ipcRenderer.invoke('export-workflow', workflow, filePath),
  importWorkflow: (filePath: string) => ipcRenderer.invoke('import-workflow', filePath),
  selectLutFile: (mode: 'open' | 'save', defaultName?: string) =>
    ipcRenderer.invoke('select-lut-file', mode, defaultName),
  writeLutFile: (filePath: string, text: string) => ipcRenderer.invoke('write-lut-file', filePath, text),
  readLutFile: (filePath: string) => ipcRenderer.invoke('read-lut-file', filePath),
  installLut: (name: string, text: string) => ipcRenderer.invoke('install-lut', name, text),
  
  // Filter configurations
  getFilterConfigurations: () => ipcRenderer.invoke('get-filter-configurations'),
  setFilterConfigurations: (filters: any) => ipcRenderer.invoke('set-filter-configurations', filters),
  
  // Plugin dependency operations
  installPluginDependencies: (mode?: 'partial' | 'complete') => ipcRenderer.invoke('install-plugin-dependencies', mode),
  retrySetupPlugins: () => ipcRenderer.invoke('retry-setup-plugins'),
  uninstallPluginDependencies: () => ipcRenderer.invoke('uninstall-plugin-dependencies'),
  checkPluginDependencies: () => ipcRenderer.invoke('check-plugin-dependencies'),
  cancelPluginDependencyInstall: () => ipcRenderer.invoke('cancel-plugin-dependency-install'),
  onPluginDependencyProgress: (callback: (progress: any) => void) => {
    const listener = (event: any, progress: any) => callback(progress);
    ipcRenderer.on('plugin-dependency-progress', listener);
    return () => ipcRenderer.removeListener('plugin-dependency-progress', listener);
  },
  
  listCatalogModels: () => ipcRenderer.invoke('model-catalog-list'),
  installCatalogModel: (request: { id: string; version: string; experimental: boolean; accepted: boolean }) => ipcRenderer.invoke('model-catalog-install', request),
  // Update operations
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  openReleasesPage: () => ipcRenderer.invoke('open-releases-page'),
  openReleaseUrl: (url: string) => ipcRenderer.invoke('open-release-url', url),
  downloadUpdate: () => ipcRenderer.invoke('update-download'),
  installUpdate: () => ipcRenderer.invoke('update-install'),
  onUpdateDownloadProgress: (callback: (progress: { percent: number; transferred: number; total: number }) => void) => {
    const listener = (_event: unknown, progress: { percent: number; transferred: number; total: number }) => callback(progress);
    ipcRenderer.on('update-download-progress', listener);
    return () => { ipcRenderer.removeListener('update-download-progress', listener); };
  },
  
  // Queue operations
  getQueue: () => ipcRenderer.invoke('get-queue'),
  saveQueue: (queue: any[]) => ipcRenderer.invoke('save-queue', queue),
  saveQueueSync: (queue: any[]) => ipcRenderer.sendSync('save-queue-sync', queue),
  clearQueue: () => ipcRenderer.invoke('clear-queue'),
  
  // vs-mlrt version management
  checkVsMlrtVersion: () => ipcRenderer.invoke('check-vsmlrt-version'),
  clearEngineFiles: () => ipcRenderer.invoke('clear-engine-files'),
  updateVsMlrtVersion: () => ipcRenderer.invoke('update-vsmlrt-version'),
  updateVsMlrtPlugin: () => ipcRenderer.invoke('update-vsmlrt-plugin'),
  onVsMlrtUpdateProgress: (callback: (progress: any) => void) => {
    const listener = (event: any, progress: any) => callback(progress);
    ipcRenderer.on('vsmlrt-update-progress', listener);
    return () => ipcRenderer.removeListener('vsmlrt-update-progress', listener);
  },
});

// Preload is the one main-process file that runs in a renderer, and the
// electron tsconfig has no DOM lib — deliberately, so nothing else in main
// can reach for a browser global by accident. Declaring the one method used
// here keeps that guard in place.
declare const window: {
  postMessage(message: unknown, targetOrigin: string, transfer?: unknown[]): void;
};

// The playback port, handed to the page rather than to the bridge.
//
// contextBridge cannot carry a MessagePort, and routing frames through it as
// plain callbacks would copy every one into the main world. window.postMessage
// with a transfer list is the documented way across, and it is the only copy
// this path avoids — the main-to-renderer hop clones either way.
//
// Nothing is validated here on purpose: this is a relay. src/utils/previewPort
// checks the source, the channel and the token before it takes the port.
ipcRenderer.on('preview-port', (event, message: { token: string }) => {
  window.postMessage({ channel: 'vk-preview-port', token: message?.token }, '*', event.ports);
});
