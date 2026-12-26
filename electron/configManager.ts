import { pipelineSettingsSchema, type PipelineSettings } from './pipelineSettings';
import { modelMetadataKey } from './modelIdentity';
// electron/configManager.ts
import * as fs from 'fs-extra';
import * as path from 'path';
import { PATHS } from './constants';
import { logger } from './logger';
import { getBundledBasePath } from './utils';
import { JsonFileWriter, readJsonOrSetAside } from './jsonFile';
import type { ModelType } from './scriptGenerator';
import type { GpuVendor } from './gpuDetection';
import type { DiscordRichPresenceSettings } from './discordRichPresence';
import { DEFAULT_ROCM_SETTING, setRocmSetting, type RocmSetting } from './rocmEnvironment';
import { setGpuChoice, type GpuChoice } from './gpuSelection';
import type { EngineLoadFailure } from './engineLoadFailures';
import {
  encodingFrom,
  migrateLegacyArgs,
  normalizeEncodingSettings,
  resolveEncodingArgs,
  type EncodingSettings,
} from './encodingSettings';

// Single source of truth for FFmpeg default arguments
export const DEFAULT_FFMPEG_ARGS = '-c:v libx264 -preset medium -crf 18 -vf setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709 -map_metadata 1';

// Single source of truth for video-compare default arguments
export const DEFAULT_VIDEO_COMPARE_ARGS = '-W';

interface Filter {
  id: string;
  enabled: boolean;
  preset: string;
  code: string;
  order: number;
}

interface AppConfig {
  pipeline?: PipelineSettings;
  colorimetry?: {
    overwriteMatrix: boolean;
    matrix709: boolean;
    defaultMatrix: '709' | '170m';
    defaultPrimaries: '709' | '601';
    defaultTransfer: '709' | '170m';
  };
  showQueue?: boolean;
  filterConfigurations?: Filter[];
  upscalePosition?: number;
  /** How renders encode. Kept out of DEFAULT_CONFIG so a config with only ffmpegArgs is migrated from it. */
  encoding?: EncodingSettings;
  /** What encoding resolves to, for versions that read only this. */
  ffmpegArgs?: string;
  processingFormat?: string;
  outputFormat?: string;
  videoCompareArgs?: string;
  defaultOutputFolder?: string;
  descriptiveNamingEnabled?: boolean;
  /** Launch leaves the Python packages the user changed as installed (pythonEnv/keptPackages.ts). */
  keepChangedPackages?: boolean;
  discordRichPresence?: DiscordRichPresenceSettings;
  encodingSettingsExpanded?: boolean;
  vsMlrtVersion?: string;
  /** The TensorRT version engines were last checked against at startup (engineRuntimeCheck.ts). */
  engineTensorRtVersion?: string;
  /** Engines that would not load, by engineFailureKey, with the file's size and time then (engineLoadFailures.ts). */
  enginesFailedToLoad?: Record<string, EngineLoadFailure>;
  /** GPU vendor detected on this machine, refreshed at every app mount. */
  gpuVendor?: GpuVendor;
  /**
   * GPU vendor the currently installed Python package set targets, written only
   * after a fully successful install. A difference from gpuVendor is exactly
   * the "needs reinstall" signal (GPU swap, driver install, ...).
   */
  pluginsGpuVendor?: GpuVendor;
  appVersion?: string;
  /** Revision of the Linux bundled filter policy last reconciled on this install. */
  linuxPluginFilterCatalogRevision?: number;
  /** Which ROCm the MIGraphX backend runs against on Linux (rocmEnvironment.ts). */
  rocm?: RocmSetting;
  /** The GPU inference runs on (gpuSelection.ts); absent means each backend's default. */
  gpu?: GpuChoice;
  models: {
    [modelName: string]: {
      useFp32: boolean;
      useBf16?: boolean;
      modelType: ModelType;
      temporalFrames?: number; // Number of frames for VSR models (default: 5)
      createdAt: string;
      displayTag?: string;
      description?: string;
      category?: string | string[];
    };
  };
}

export const CONFIG_FILE = path.join(PATHS.CONFIG, 'app-config.json');

const DEFAULT_CONFIG: AppConfig = {
  colorimetry: {
    overwriteMatrix: false,
    matrix709: false,
    defaultMatrix: '709',
    defaultPrimaries: '709',
    defaultTransfer: '709'
  },
  showQueue: false,
  filterConfigurations: [],
  upscalePosition: 0,
  ffmpegArgs: DEFAULT_FFMPEG_ARGS,
  processingFormat: 'vs.YUV420P8',
  outputFormat: 'mkv',
  videoCompareArgs: DEFAULT_VIDEO_COMPARE_ARGS,
  defaultOutputFolder: undefined,
  descriptiveNamingEnabled: true,
  discordRichPresence: {
    enabled: false,
  },
  encodingSettingsExpanded: false,
  vsMlrtVersion: undefined,
  gpuVendor: undefined,
  pluginsGpuVendor: undefined,
  models: {}
};

/** A fresh copy: the defaults object must never become the live config and be mutated. */
const defaultConfig = (): AppConfig => structuredClone(DEFAULT_CONFIG);

/**
 * How the last load of app-config.json went when it did not simply work:
 * started from defaults because the file could not be parsed (and was moved
 * to setAsideTo, when that worked) or could not be read at all.
 */
export interface ConfigLoadProblem {
  kind: 'corrupt' | 'unreadable';
  /** Where the old file was kept; null when it stayed in place. */
  setAsideTo: string | null;
  /** Saving is off this session, so the old file is not written over. */
  notSaving: boolean;
}

/** What to tell the user when their settings could not be loaded, as a warning dialog's parts. */
export function configLoadNotice(problem: ConfigLoadProblem, configFile: string): { title: string; message: string; detail: string } {
  const message = problem.kind === 'corrupt'
    ? 'Vapourkit could not read its settings file, so it started with default settings.'
    : 'Vapourkit could not open its settings file, so it started with default settings.';
  const detail = problem.setAsideTo
    ? `Your old settings were kept in ${problem.setAsideTo}. The file is not valid JSON; fix it in a text editor and copy it back to ${configFile} while Vapourkit is closed to get your settings back.`
    : problem.notSaving
      ? `The settings file ${configFile} was left as it is, and changes you make are not saved until Vapourkit is restarted, so it is not written over.`
      : `The settings file is ${configFile}.`;
  return { title: 'Settings reset', message, detail };
}

export class ConfigManager {
  private config: AppConfig = defaultConfig();
  private loadProblem: ConfigLoadProblem | null = null;
  /** The first load problem this session; later reloads (after setup) do not clear it. */
  private sessionLoadProblem: ConfigLoadProblem | null = null;
  /**
   * Some load this session started from defaults (no settings file, or one
   * that could not be read). Kept for the whole session: the first save
   * writes the defaults, so a later reload reads a file that is fine.
   */
  private startedFromDefaults = false;
  private readonly writer = new JsonFileWriter(() => CONFIG_FILE);
  /** Saves still in flight, so a reload reads what they wrote rather than racing them. */
  private pending = new Set<Promise<void>>();

  async load(): Promise<void> {
    await Promise.allSettled([...this.pending]);
    this.loadProblem = null;
    try {
      await fs.ensureDir(PATHS.CONFIG);
      const read = await readJsonOrSetAside<Record<string, unknown>>(CONFIG_FILE);
      switch (read.kind) {
        case 'ok':
          this.writer.unblock();
          this.config = await this.migrateConfigWithStock(read.value);
          logger.info('Config loaded successfully');
          break;
        case 'missing':
          this.writer.unblock();
          this.startedFromDefaults = true;
          logger.info('No config file found, using defaults (will be created during setup)');
          // Don't save here - let initializeUserConfig() copy the stock config with pre-packed models
          break;
        case 'corrupt':
          // Starting from defaults is only safe once the old file is kept
          // somewhere: the first save would otherwise replace every model's
          // metadata and setting the user had with the defaults.
          this.config = defaultConfig();
          this.loadProblem = { kind: 'corrupt', setAsideTo: read.setAsideTo, notSaving: !read.setAsideTo };
          this.startedFromDefaults = true;
          if (read.setAsideTo) {
            this.writer.unblock();
            logger.error(`Config file was not valid JSON; moved it to ${read.setAsideTo} and started from defaults:`, read.error);
          } else {
            this.writer.block('the config file could not be read or moved aside');
            logger.error('Config file was not valid JSON and could not be moved aside; not saving over it this session:', read.error);
          }
          break;
        case 'unreadable':
          this.config = defaultConfig();
          this.writer.block('the config file could not be read');
          this.loadProblem = { kind: 'unreadable', setAsideTo: null, notSaving: true };
          this.startedFromDefaults = true;
          logger.error('Config file could not be read; using defaults without saving over it this session:', read.error);
          break;
      }
    } catch (error) {
      logger.error('Error loading config:', error);
      this.config = defaultConfig();
      this.writer.block('loading the config failed');
      this.loadProblem = { kind: 'unreadable', setAsideTo: null, notSaving: true };
      this.startedFromDefaults = true;
    }
    this.sessionLoadProblem ??= this.loadProblem;
    this.config.encoding = encodingFrom(this.config.encoding, this.config.ffmpegArgs ?? DEFAULT_FFMPEG_ARGS) ?? undefined;
    setRocmSetting(this.config.rocm);
    setGpuChoice(this.config.gpu);
  }

  /** Why the last load started from defaults, or null when it did not. */
  getLoadProblem(): ConfigLoadProblem | null {
    return this.loadProblem;
  }

  /**
   * Why settings started from defaults this session (the "Settings reset"
   * notice), or null when they loaded. Unlike getLoadProblem, a later
   * reload that reads the newly saved file fine does not clear it.
   */
  getSessionLoadProblem(): ConfigLoadProblem | null {
    return this.sessionLoadProblem;
  }

  /**
   * Whether this session started from default settings: a first start, or a
   * settings file that could not be read. What the settings then do not
   * record (the vs-mlrt version engines were built with, say) is unknown,
   * not absent.
   */
  didStartFromDefaults(): boolean {
    return this.startedFromDefaults;
  }

  private async migrateConfigWithStock(userConfig: Record<string, unknown>): Promise<AppConfig> {
    const stockConfig = await this.loadBundledStockConfig();
    const defaultConfigRecord = defaultConfig() as unknown as Record<string, unknown>;

    if (!stockConfig) {
      return this.deepMerge(defaultConfigRecord, userConfig) as unknown as AppConfig;
    }

    const baseline = this.deepMerge(
      defaultConfigRecord,
      stockConfig
    );
    const merged = this.deepMerge(baseline, userConfig);

    const stockModels = this.asObject(stockConfig.models);
    const userModels = this.asObject(userConfig.models);
    merged.models = this.mergeModelMetadata(stockModels, userModels);

    if (!this.deepEqual(userConfig, merged)) {
      try {
        const backupPath = path.join(PATHS.CONFIG, `app-config.backup-${Date.now()}.json`);
        await fs.copy(CONFIG_FILE, backupPath);
        await this.writer.write(merged);
        logger.info(`Migrated app config using stock defaults (backup: ${backupPath})`);
      } catch (writeError) {
        // Log but don't throw — the in-memory merged config is still valid.
        // A write failure here must never cause load() to fall back to DEFAULT_CONFIG.
        logger.warn(`Could not persist migrated config to disk (will retry on next save): ${writeError}`);
      }
    }

    return merged as unknown as AppConfig;
  }

  private async loadBundledStockConfig(): Promise<Record<string, unknown> | null> {
    try {
      const bundledBasePath = getBundledBasePath();
      const stockConfigPath = path.join(bundledBasePath, 'include', 'stock-app-config.json');
      if (!await fs.pathExists(stockConfigPath)) {
        logger.warn(`Bundled stock config not found at: ${stockConfigPath}`);
        return null;
      }

      return await fs.readJson(stockConfigPath) as Record<string, unknown>;
    } catch (error) {
      logger.warn(`Unable to load bundled stock config: ${error}`);
      return null;
    }
  }

  private mergeModelMetadata(
    stockModels: Record<string, unknown>,
    userModels: Record<string, unknown>
  ): Record<string, unknown> {
    const mergedModels: Record<string, unknown> = {};

    for (const [modelName, stockMetadata] of Object.entries(stockModels)) {
      const userMetadata = userModels[modelName];
      if (this.isObject(stockMetadata) && this.isObject(userMetadata)) {
        mergedModels[modelName] = this.deepMerge(stockMetadata, userMetadata);
      } else if (userMetadata !== undefined) {
        mergedModels[modelName] = userMetadata;
      } else {
        mergedModels[modelName] = stockMetadata;
      }
    }

    for (const [modelName, userMetadata] of Object.entries(userModels)) {
      if (!(modelName in mergedModels)) {
        mergedModels[modelName] = userMetadata;
      }
    }

    return mergedModels;
  }

  private deepMerge(
    base: Record<string, unknown>,
    override: Record<string, unknown>
  ): Record<string, unknown> {
    const result: Record<string, unknown> = { ...base };

    for (const [key, value] of Object.entries(override)) {
      const existing = result[key];
      if (this.isObject(existing) && this.isObject(value)) {
        result[key] = this.deepMerge(existing, value);
      } else {
        result[key] = value;
      }
    }

    return result;
  }

  private deepEqual(left: unknown, right: unknown): boolean {
    if (left === right) return true;

    if (Array.isArray(left) && Array.isArray(right)) {
      if (left.length !== right.length) return false;
      for (let index = 0; index < left.length; index++) {
        if (!this.deepEqual(left[index], right[index])) return false;
      }
      return true;
    }

    if (this.isObject(left) && this.isObject(right)) {
      const leftKeys = Object.keys(left);
      const rightKeys = Object.keys(right);
      if (leftKeys.length !== rightKeys.length) return false;

      for (const key of leftKeys) {
        if (!(key in right)) return false;
        if (!this.deepEqual(left[key], right[key])) return false;
      }

      return true;
    }

    return false;
  }

  private isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private asObject(value: unknown): Record<string, unknown> {
    return this.isObject(value) ? value : {};
  }

  /**
   * Every setter saves the whole config, often several in a row, so the
   * writer takes this call's snapshot now and lets only the newest one stay.
   */
  async save(): Promise<void> {
    const write = this.writer.write(this.config)
      .then(() => logger.debug('Config saved successfully'))
      .catch(error => logger.error('Error saving config:', error));
    this.pending.add(write);
    try {
      await write;
    } finally {
      this.pending.delete(write);
    }
  }

  async setModelMetadata(modelName: string, useFp32: boolean, modelType: ModelType = 'image', displayTag?: string, description?: string, useBf16?: boolean, temporalFrames?: number): Promise<void> {
    this.config.models[modelName] = {
      useFp32,
      useBf16,
      modelType,
      temporalFrames,
      createdAt: new Date().toISOString(),
      displayTag,
      description
    };
    await this.save();
  }

  getModelMetadata(modelName: string): { useFp32: boolean; useBf16?: boolean; modelType: ModelType; temporalFrames?: number; displayTag?: string; description?: string; category?: string | string[]; createdAt?: string } | null {
    const metadata = this.config.models[modelName];
    if (!metadata) return null;
    
    // Ensure modelType exists (for backward compatibility with old configs)
    return {
      useFp32: metadata.useFp32,
      useBf16: metadata.useBf16,
      modelType: metadata.modelType || 'image',
      temporalFrames: metadata.temporalFrames,
      displayTag: metadata.displayTag,
      description: metadata.description,
      category: metadata.category,
      createdAt: metadata.createdAt
    };
  }

  async updateModelMetadata(modelName: string, updates: Partial<{ useFp32: boolean; useBf16?: boolean; modelType: ModelType; temporalFrames?: number; displayTag?: string; description?: string; category?: string | string[] }>): Promise<void> {
    const existing = this.config.models[modelName];
    if (!existing) {
      throw new Error(`Model metadata not found for: ${modelName}`);
    }
    
    this.config.models[modelName] = {
      ...existing,
      ...updates
    };
    await this.save();
  }

  async deleteModelMetadata(modelName: string): Promise<void> {
    delete this.config.models[modelName];
    await this.save();
  }

  getAllModelCategories(): string[] {
    const categories = new Set<string>();
    for (const model of Object.values(this.config.models)) {
      if (model.category) {
        if (Array.isArray(model.category)) {
          model.category.forEach(cat => categories.add(cat));
        } else {
          categories.add(model.category);
        }
      }
    }
    return [...categories].sort();
  }

  isModelFp32(modelPath: string): boolean {
    const filename = modelMetadataKey(modelPath, PATHS.MODELS);
    const metadata = this.getModelMetadata(filename);
    // Use metadata from config, default to false (fp16) if not found
    return metadata?.useFp32 ?? false;
  }

  getModelType(modelPath: string): ModelType {
    const filename = modelMetadataKey(modelPath, PATHS.MODELS);
    const metadata = this.getModelMetadata(filename);
    // Return stored model type, default to 'image' as it's the most common type
    return metadata?.modelType || 'image';
  }

  getTemporalFrames(modelPath: string): number {
    const filename = modelMetadataKey(modelPath, PATHS.MODELS);
    const metadata = this.getModelMetadata(filename);
    // Return temporal frames count, default to 5 for backward compatibility
    return metadata?.temporalFrames ?? 5;
  }

  getPipelineSettings(): PipelineSettings {
    const parsed = pipelineSettingsSchema.safeParse(this.config.pipeline ?? {});
    return parsed.success ? parsed.data : pipelineSettingsSchema.parse({});
  }

  async setPipelineSettings(settings: PipelineSettings): Promise<void> {
    this.config.pipeline = pipelineSettingsSchema.parse(settings);
    await this.save();
  }

  getColorimetrySettings(): { overwriteMatrix: boolean; matrix709: boolean; defaultMatrix: '709' | '170m'; defaultPrimaries: '709' | '601'; defaultTransfer: '709' | '170m' } {
    return this.config.colorimetry || DEFAULT_CONFIG.colorimetry!;
  }

  async setColorimetrySettings(settings: { overwriteMatrix: boolean; matrix709: boolean; defaultMatrix: '709' | '170m'; defaultPrimaries: '709' | '601'; defaultTransfer: '709' | '170m' }): Promise<void> {
    this.config.colorimetry = settings;
    await this.save();
  }

  getShowQueue(): boolean {
    return this.config.showQueue ?? false;
  }

  async setShowQueue(show: boolean): Promise<void> {
    this.config.showQueue = show;
    await this.save();
  }

  getFilterConfigurations(): Filter[] {
    return this.config.filterConfigurations || DEFAULT_CONFIG.filterConfigurations!;
  }

  async setFilterConfigurations(filters: Filter[]): Promise<void> {
    this.config.filterConfigurations = filters;
    await this.save();
  }

  getUpscalePosition(): number {
    return this.config.upscalePosition ?? DEFAULT_CONFIG.upscalePosition!;
  }

  async setUpscalePosition(position: number): Promise<void> {
    this.config.upscalePosition = position;
    await this.save();
  }

  getEncodingSettings(): EncodingSettings {
    return this.config.encoding ?? migrateLegacyArgs(this.config.ffmpegArgs ?? DEFAULT_FFMPEG_ARGS);
  }

  /** Save encoding settings, with the arguments they resolve to. False when they are not valid settings. */
  async setEncodingSettings(encoding: unknown): Promise<boolean> {
    const normalized = normalizeEncodingSettings(encoding);
    if (!normalized) return false;
    this.config.encoding = normalized;
    this.config.ffmpegArgs = resolveEncodingArgs(normalized);
    await this.save();
    return true;
  }

  /** The FFmpeg video arguments renders are encoded with. */
  getFfmpegArgs(): string {
    return resolveEncodingArgs(this.getEncodingSettings());
  }

  getProcessingFormat(): string {
    const format = this.config.processingFormat ?? 'vs.YUV420P8';
    // Never return match_input or any invalid Python expression — fallback safely
    if (format === 'match_input' || !/^vs\.[A-Za-z0-9_]+$/.test(format)) {
      return 'vs.YUV420P8';
    }
    return format;
  }

  async setProcessingFormat(format: string): Promise<void> {
    // Prevent saving match_input or arbitrary non-format expressions
    const normalized = format === 'match_input' ? 'vs.YUV420P8' : format;
    if (!/^vs\.[A-Za-z0-9_]+$/.test(normalized)) {
      throw new Error(`Invalid processing format: "${format}"`);
    }
    this.config.processingFormat = normalized;
    await this.save();
  }

  getDefaultFfmpegArgs(): string {
    return DEFAULT_FFMPEG_ARGS;
  }

  getOutputFormat(): string {
    return this.config.outputFormat ?? 'mkv';
  }

  async setOutputFormat(format: string): Promise<void> {
    this.config.outputFormat = format;
    await this.save();
  }

  getVideoCompareArgs(): string {
    return this.config.videoCompareArgs ?? DEFAULT_VIDEO_COMPARE_ARGS;
  }

  async setVideoCompareArgs(args: string): Promise<void> {
    this.config.videoCompareArgs = args;
    await this.save();
  }

  getDefaultVideoCompareArgs(): string {
    return DEFAULT_VIDEO_COMPARE_ARGS;
  }

  getDefaultOutputFolder(): string | null {
    return this.config.defaultOutputFolder ?? null;
  }

  async setDefaultOutputFolder(folder: string | null): Promise<void> {
    this.config.defaultOutputFolder = folder ?? undefined;
    await this.save();
  }

  getRocmSetting(): RocmSetting {
    return this.config.rocm ?? DEFAULT_ROCM_SETTING;
  }

  async setRocmSetting(setting: RocmSetting): Promise<void> {
    this.config.rocm = setting;
    setRocmSetting(setting);
    await this.save();
  }

  getGpuChoice(): GpuChoice | undefined {
    return this.config.gpu;
  }

  async setGpuChoice(choice: GpuChoice | undefined): Promise<void> {
    this.config.gpu = choice;
    setGpuChoice(choice);
    await this.save();
  }

  getDescriptiveNamingEnabled(): boolean {
    return this.config.descriptiveNamingEnabled ?? true;
  }

  async setDescriptiveNamingEnabled(enabled: boolean): Promise<void> {
    this.config.descriptiveNamingEnabled = enabled;
    await this.save();
  }

  getKeepChangedPackages(): boolean {
    return this.config.keepChangedPackages ?? false;
  }

  async setKeepChangedPackages(keep: boolean): Promise<void> {
    this.config.keepChangedPackages = keep;
    await this.save();
  }

  getDiscordRichPresenceSettings(): DiscordRichPresenceSettings {
    return this.config.discordRichPresence ?? DEFAULT_CONFIG.discordRichPresence!;
  }

  async setDiscordRichPresenceSettings(settings: DiscordRichPresenceSettings): Promise<void> {
    this.config.discordRichPresence = {
      enabled: settings.enabled,
    };
    await this.save();
  }

  getEncodingSettingsExpanded(): boolean {
    return this.config.encodingSettingsExpanded ?? false;
  }

  async setEncodingSettingsExpanded(expanded: boolean): Promise<void> {
    this.config.encodingSettingsExpanded = expanded;
    await this.save();
  }

  getEngineTensorRtVersion(): string | undefined {
    return this.config.engineTensorRtVersion;
  }

  async setEngineTensorRtVersion(version: string): Promise<void> {
    this.config.engineTensorRtVersion = version;
    await this.save();
  }

  getEnginesFailedToLoad(): Record<string, EngineLoadFailure> {
    return { ...(this.config.enginesFailedToLoad ?? {}) };
  }

  async setEnginesFailedToLoad(failures: Record<string, EngineLoadFailure>): Promise<void> {
    this.config.enginesFailedToLoad = Object.keys(failures).length > 0 ? failures : undefined;
    await this.save();
  }

  getVsMlrtVersion(): string | undefined {
    return this.config.vsMlrtVersion;
  }

  async setVsMlrtVersion(version: string): Promise<void> {
    this.config.vsMlrtVersion = version;
    await this.save();
  }

  getGpuVendor(): GpuVendor | undefined {
    return this.config.gpuVendor;
  }

  async setGpuVendor(vendor: GpuVendor): Promise<void> {
    this.config.gpuVendor = vendor;
    await this.save();
  }

  getPluginsGpuVendor(): GpuVendor | undefined {
    return this.config.pluginsGpuVendor;
  }

  async setPluginsGpuVendor(vendor: GpuVendor): Promise<void> {
    this.config.pluginsGpuVendor = vendor;
    await this.save();
  }

  getAppVersion(): string | undefined {
    return this.config.appVersion;
  }

  async setAppVersion(version: string): Promise<void> {
    this.config.appVersion = version;
    await this.save();
  }

  getLinuxPluginFilterCatalogRevision(): number | undefined {
    return this.config.linuxPluginFilterCatalogRevision;
  }

  async setLinuxPluginFilterCatalogRevision(revision: number): Promise<void> {
    this.config.linuxPluginFilterCatalogRevision = revision;
    await this.save();
  }
}

export const configManager = new ConfigManager();
