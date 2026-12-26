import { BrowserWindow, app } from 'electron';
import { handleContract } from './ipc/handle';
import * as fs from 'fs-extra';
import * as path from 'path';
import { logger } from './logger';
import { configManager } from './configManager';
import { VS_MLRT_VERSION, PATHS } from './constants';
import { VsMlrtManager } from './vsMlrtManager';
import { packageVersions } from './pythonEnv/keptPackages';
import { engineRuntimeChange, engineRuntimeChangeText } from './engineRuntimeCheck';
import { currentEngineRuntime, installedTensorRtVersion } from './engineRuntime';
import { engineStaleReasons } from './engineCatalog';
import { getGpuChoice } from './gpuSelection';
import { describeRocm, type RocmSetting } from './rocmEnvironment';
import { choiceFor, findChosenGpu, noteChosenGpuPresence, probeGpus, type GpuInfo } from './gpuSelection';
import { fixAsarPath, setupVSEnvironment } from './utils';
import { deleteEngineFile, listEngineFiles, pairEnginesWithSources } from './modelPackage';

// Cache for log file reading - stores last file size for change detection
let lastLogSize = 0;

function listGpus(): Promise<GpuInfo[]> {
  const script = path.join(fixAsarPath(app.getAppPath()), 'include', 'vk_gpus.py');
  return probeGpus(PATHS.PYTHON, script, setupVSEnvironment(PATHS.PYTHON));
}

/**
 * Matches the stored GPU choice against a listing: refreshes its stored
 * numbers when found, and falls back to the default GPU when not.
 */
async function reconcileGpuChoice(gpus: GpuInfo[]): Promise<GpuInfo | undefined> {
  const choice = configManager.getGpuChoice();
  if (!choice) return undefined;
  const chosen = findChosenGpu(gpus, choice);
  if (chosen) {
    const fresh = choiceFor(gpus, chosen);
    if (JSON.stringify(fresh) !== JSON.stringify(choice)) await configManager.setGpuChoice(fresh);
  }
  noteChosenGpuPresence(Boolean(chosen));
  return chosen;
}

/**
 * Checks once at startup that a chosen GPU is still present, so a removed
 * GPU does not keep CUDA pinned to it until Settings is opened. Runs only
 * when a GPU is chosen; a failed listing keeps the choice as it is.
 */
export async function verifyChosenGpu(): Promise<void> {
  if (!configManager.getGpuChoice() || !await fs.pathExists(PATHS.PYTHON)) return;
  try {
    await reconcileGpuChoice(await listGpus());
  } catch (error) {
    logger.warn(`Could not check the chosen GPU: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Registers all configuration-related IPC handlers
 */
export function registerConfigHandlers(mainWindow: BrowserWindow | null) {
  handleContract('getPipelineSettings', () => configManager.getPipelineSettings());
  handleContract('setPipelineSettings', ([settings]) => configManager.setPipelineSettings(settings));
  handleContract('getColorimetrySettings', async () => {
    const settings = configManager.getColorimetrySettings();
    return settings;
  });

  handleContract('setColorimetrySettings', async ([settings]) => {
    logger.info(`Setting colorimetry: overwrite=${settings.overwriteMatrix}, matrix709=${settings.matrix709}, default=${settings.defaultMatrix}`);
    await configManager.setColorimetrySettings(settings);
    return { success: true };
  });

  handleContract('getShowQueue', async () => {
    const show = configManager.getShowQueue();
    return { show };
  });

  handleContract('setShowQueue', async ([show]) => {
    logger.debug(`Setting show queue: ${show}`);
    await configManager.setShowQueue(show);
    return { success: true };
  });

  handleContract('getFilterConfigurations', async () => {
    const filters = configManager.getFilterConfigurations();
    return filters;
  });

  handleContract('setFilterConfigurations', async ([filters]) => {
    logger.debug(`Setting filter configurations: ${filters.length} filters`);
    // The renderer's Filter objects, stored as they are.
    await configManager.setFilterConfigurations(filters as Parameters<typeof configManager.setFilterConfigurations>[0]);
    return { success: true };
  });

  handleContract('getEncodingSettings', async () => {
    return configManager.getEncodingSettings();
  });

  handleContract('setEncodingSettings', async ([encoding]) => {
    const success = await configManager.setEncodingSettings(encoding);
    if (success) logger.info(`Setting encoding: ${configManager.getFfmpegArgs()}`);
    else logger.warn('Ignored encoding settings that are not valid');
    return { success };
  });

  handleContract('getDefaultFfmpegArgs', async () => {
    const args = configManager.getDefaultFfmpegArgs();
    return { args };
  });

  handleContract('getOutputFormat', async () => {
    const format = configManager.getOutputFormat();
    return { format };
  });

  handleContract('setOutputFormat', async ([format]) => {
    logger.info(`Setting output format: ${format}`);
    await configManager.setOutputFormat(format);
    return { success: true };
  });

  handleContract('getProcessingFormat', async () => {
    const format = configManager.getProcessingFormat();
    return { format };
  });

  handleContract('setProcessingFormat', async ([format]) => {
    logger.info(`Setting processing format: ${format}`);
    await configManager.setProcessingFormat(format);
    return { success: true };
  });

  handleContract('getVideoCompareArgs', async () => {
    const args = configManager.getVideoCompareArgs();
    return { args };
  });

  handleContract('setVideoCompareArgs', async ([args]) => {
    logger.info(`Setting video compare args: ${args}`);
    await configManager.setVideoCompareArgs(args);
    return { success: true };
  });

  handleContract('getDefaultVideoCompareArgs', async () => {
    const args = configManager.getDefaultVideoCompareArgs();
    return { args };
  });

  handleContract('getDefaultOutputFolder', async () => {
    const folder = configManager.getDefaultOutputFolder();
    return { folder };
  });

  handleContract('setDefaultOutputFolder', async ([folder]) => {
    logger.info(`Setting default output folder: ${folder}`);
    await configManager.setDefaultOutputFolder(folder);
    return { success: true };
  });

  handleContract('getDescriptiveNamingEnabled', async () => {
    const enabled = configManager.getDescriptiveNamingEnabled();
    return { enabled };
  });

  handleContract('setDescriptiveNamingEnabled', async ([enabled]) => {
    logger.info(`Setting descriptive naming enabled: ${enabled}`);
    await configManager.setDescriptiveNamingEnabled(enabled);
    return { success: true };
  });

  handleContract('getPackageVersions', () => packageVersions());

  handleContract('setKeepChangedPackages', async ([keep]) => {
    logger.info(`Setting keep changed packages: ${keep}`);
    await configManager.setKeepChangedPackages(keep);
    return packageVersions();
  });

  // Which ROCm the MIGraphX backend runs against (Linux; rocmEnvironment.ts).
  // Both return the setting with what it resolves to, for the status line.
  handleContract('getRocmSetting', async () => {
    const setting = configManager.getRocmSetting();
    return { setting, status: describeRocm(setting) };
  });

  handleContract('setRocmSetting', async ([{ mode, customRoot }]) => {
    const clean: RocmSetting = { mode, ...(customRoot ? { customRoot } : {}) };
    logger.info(`Setting ROCm installation: ${mode}${customRoot ? ` (${customRoot})` : ''}`);
    await configManager.setRocmSetting(clean);
    return { setting: clean, status: describeRocm(clean) };
  });

  // Which GPU inference runs on (gpuSelection.ts). Listing also refreshes the
  // stored choice, whose LUID is new at every boot and whose CUDA and HIP
  // numbers follow hardware changes.
  let listedGpus: GpuInfo[] = [];

  handleContract('getGpus', async () => {
    const choice = configManager.getGpuChoice();
    if (!await fs.pathExists(PATHS.PYTHON)) {
      return { gpus: [], selected: null, choice: choice ?? null, error: 'GPUs are listed once the Python environment is installed.' };
    }
    try {
      listedGpus = await listGpus();
    } catch (error) {
      logger.warn(`Could not list GPUs: ${error instanceof Error ? error.message : String(error)}`);
      return { gpus: [], selected: null, choice: choice ?? null, error: 'The GPUs could not be listed. See the log for details.' };
    }
    const chosen = await reconcileGpuChoice(listedGpus);
    return { gpus: listedGpus, selected: chosen ? listedGpus.indexOf(chosen) : null, choice: choice ?? null, error: null };
  });

  handleContract('setGpu', async ([index]) => {
    const gpu = index !== null ? listedGpus[index] : undefined;
    const choice = gpu ? choiceFor(listedGpus, gpu) : undefined;
    logger.info(`Setting inference GPU: ${choice ? `${choice.name}${choice.pci ? ` (${choice.pci})` : ''}` : 'default'}`);
    await configManager.setGpuChoice(choice);
    return { success: true };
  });

  handleContract('getEncodingSettingsExpanded', async () => {
    const expanded = configManager.getEncodingSettingsExpanded();
    return { expanded };
  });

  handleContract('setEncodingSettingsExpanded', async ([expanded]) => {
    await configManager.setEncodingSettingsExpanded(expanded);
    return { success: true };
  });

  handleContract('getVersion', async () => {
    return { version: app.getVersion() };
  });

  // Read the last N lines from the log file (efficient tail reading)
  handleContract('readLogTail', async ([maxLines = 300]) => {
    try {
      const logPath = logger.getLogPath();
      
      // Check if file exists
      if (!await fs.pathExists(logPath)) {
        return { lines: [], hasNewContent: false };
      }
      
      const stats = await fs.stat(logPath);
      const currentSize = stats.size;
      
      // Check if file has changed since last read
      const hasNewContent = currentSize !== lastLogSize;
      
      if (!hasNewContent) {
        // File hasn't changed, return empty to signal no update needed
        return { lines: [], hasNewContent: false };
      }
      
      lastLogSize = currentSize;
      
      // Read the file efficiently - only read last portion if file is large
      const MAX_BYTES_TO_READ = 512 * 1024; // 512KB max
      let content: string;
      
      if (currentSize > MAX_BYTES_TO_READ) {
        // Read only the last portion of the file
        const fd = await fs.open(logPath, 'r');
        const buffer = Buffer.alloc(MAX_BYTES_TO_READ);
        const startPosition = currentSize - MAX_BYTES_TO_READ;
        await fs.read(fd, buffer, 0, MAX_BYTES_TO_READ, startPosition);
        await fs.close(fd);
        content = buffer.toString('utf-8');
        // Remove potentially incomplete first line
        const firstNewline = content.indexOf('\n');
        if (firstNewline > 0) {
          content = content.substring(firstNewline + 1);
        }
      } else {
        content = await fs.readFile(logPath, 'utf-8');
      }
      
      // Split into lines and take last N
      const allLines = content.split('\n').filter(line => line.trim().length > 0);
      const lines = allLines.slice(-maxLines);
      
      return { lines, hasNewContent: true };
    } catch (error) {
      // Don't log errors here to avoid infinite loops
      return { lines: [], hasNewContent: false, error: String(error) };
    }
  });

  // Reset log read cache (call when user wants to force refresh)
  handleContract('resetLogCache', async () => {
    lastLogSize = 0;
    return { success: true };
  });

  handleContract('reloadBackend', async () => {
    logger.info('Reloading backend (models and configs)');
    try {
      // Reload config manager
      await configManager.load();
      logger.info('Config reloaded');
      
      // Models will be refreshed by the frontend calling get-available-models
      logger.info('Backend reload complete');
      
      return { success: true };
    } catch (error) {
      logger.error('Error reloading backend:', error);
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      return { success: false, error: errorMsg };
    }
  });

  handleContract('fileExists', async ([filePath]) => {
    logger.debug(`Checking if file exists: ${filePath}`);
    try {
      const exists = filePath !== '' && await fs.pathExists(filePath);
      logger.debug(`File exists: ${exists}`);
      return exists;
    } catch (error) {
      logger.error('Error checking file existence:', error);
      return false;
    }
  });

  /** Each engine with what its build record says it was built with (null without a record). */
  const engineRuntimes = async (): Promise<Array<{ file: string; runtime: Record<string, unknown> | null }>> => {
    const engines = await listEngineFiles(PATHS.MODELS);
    const sources = await pairEnginesWithSources(PATHS.MODELS, engines);
    return engines.map(file => {
      const runtime = sources.get(file)?.manifest?.runtime;
      return { file, runtime: runtime && typeof runtime === 'object' && !Array.isArray(runtime) ? runtime as Record<string, unknown> : null };
    });
  };

  /** Remembers what the engines run on now, so the next start can tell what changed. */
  const recordEngineRuntime = async (tensorrt: string | undefined) => {
    if (configManager.getVsMlrtVersion() !== VS_MLRT_VERSION) await configManager.setVsMlrtVersion(VS_MLRT_VERSION);
    if (tensorrt && configManager.getEngineTensorRtVersion() !== tensorrt) await configManager.setEngineTensorRtVersion(tensorrt);
  };

  // Startup check: did TensorRT or vs-mlrt change under the built engines?
  handleContract('checkVsMlrtVersion', async () => {
    try {
      const storedVersion = configManager.getVsMlrtVersion();
      const currentVersion = VS_MLRT_VERSION;
      const hasVersionMismatch = storedVersion !== undefined && storedVersion !== currentVersion;
      const storedTensorRt = configManager.getEngineTensorRtVersion();
      const currentTensorRt = await installedTensorRtVersion(PATHS.SITE_PACKAGES);

      const engines = await engineRuntimes();
      const engineCount = engines.length;
      const change = engineRuntimeChange({
        storedVsMlrt: storedVersion,
        currentVsMlrt: currentVersion,
        storedTensorRt,
        currentTensorRt,
        engineCount,
        unrecordedEngineCount: engines.filter(engine => typeof engine.runtime?.tensorrt !== 'string').length,
        recordedTensorRts: engines.flatMap(engine => typeof engine.runtime?.tensorrt === 'string' ? [engine.runtime.tensorrt] : []),
        settingsReset: configManager.didStartFromDefaults(),
      });
      const needsNotification = change !== null;
      logger.info(`Engine runtime check: vs-mlrt ${storedVersion ?? 'not recorded'} -> ${currentVersion}, TensorRT ${storedTensorRt ?? 'not recorded'} -> ${currentTensorRt ?? 'unknown'}, engines=${engineCount}, change=${change ? JSON.stringify(change) : 'none'}`);

      // Nothing to ask about: what runs now is what the next start compares with.
      if (!change) await recordEngineRuntime(currentTensorRt);

      return {
        storedVersion,
        currentVersion,
        hasVersionMismatch,
        engineCount,
        needsNotification,
        ...(change ? { change, reason: engineRuntimeChangeText(change, engineCount) } : {}),
      };
    } catch (error) {
      logger.error('Error checking vs-mlrt version:', error);
      return {
        storedVersion: undefined,
        currentVersion: VS_MLRT_VERSION,
        hasVersionMismatch: false,
        engineCount: 0,
        needsNotification: false
      };
    }
  });

  // Delete engines: all of them, or only those that may not run here.
  handleContract('clearEngineFiles', async ([options]) => {
    try {
      const engines = await engineRuntimes();
      let targets = engines.map(engine => engine.file);
      if (options?.onlyOutdated) {
        const pluginPaths = engines.flatMap(engine => {
          const plugin = engine.runtime?.plugin as { path?: unknown } | undefined;
          return typeof plugin?.path === 'string' ? [plugin.path] : [];
        });
        const current = await currentEngineRuntime({ sitePackages: PATHS.SITE_PACKAGES, chosenCudaUuid: getGpuChoice()?.cudaUuid, pluginPaths });
        // An engine without a record, or without a TensorRT version in it, can't be shown to fit.
        targets = engines
          .filter(engine => typeof engine.runtime?.tensorrt !== 'string' || engineStaleReasons(engine.runtime, current).length > 0)
          .map(engine => engine.file);
      }
      const deleted: string[] = [];
      for (const file of targets) {
        await deleteEngineFile(path.join(PATHS.MODELS, file));
        deleted.push(path.join(PATHS.MODELS, file));
        logger.info(`Deleted engine file: ${file}`);
      }
      logger.info(`Cleared ${deleted.length} engine files${options?.onlyOutdated ? ' (only those that may not run here)' : ''}`);
      // The renderer remembers these, to say why a step's engine is gone.
      return { success: true, deletedCount: deleted.length, deleted };
    } catch (error) {
      logger.error('Error clearing engine files:', error);
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      return { success: false, error: errorMsg, deletedCount: 0 };
    }
  });

  // After the dialog, either way: remember what the engines run on now.
  handleContract('updateVsMlrtVersion', async () => {
    try {
      await recordEngineRuntime(await installedTensorRtVersion(PATHS.SITE_PACKAGES));
      logger.info(`Recorded the engine runtime: vs-mlrt ${VS_MLRT_VERSION}, TensorRT ${configManager.getEngineTensorRtVersion() ?? 'unknown'}`);
      return { success: true, version: VS_MLRT_VERSION };
    } catch (error) {
      logger.error('Error updating vs-mlrt version:', error);
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      return { success: false, error: errorMsg };
    }
  });

  // Automatically update vs-mlrt plugin when version changes
  handleContract('updateVsMlrtPlugin', async () => {
    try {
      logger.info('=== Starting automatic vs-mlrt plugin update ===');
      
      // TensorRT is NVIDIA-only; the vendor probe is the single detection
      // authority (persisted at app mount, probed here only on a cold start).
      const vendor = configManager.getGpuVendor() ?? await (await import('./gpuDetection')).detectGpuVendor();

      if (vendor !== 'nvidia') {
        logger.info('No CUDA detected, skipping vs-mlrt TensorRT plugin update');
        return { success: false, error: 'CUDA not detected. TensorRT plugin requires NVIDIA GPU.' };
      }

      // Use the unified VsMlrtManager to download and install TensorRT
      await VsMlrtManager.downloadAndInstall(
        'tensorrt',
        VsMlrtManager.createWindowProgressCallback(mainWindow)
      );

      // Update the stored version
      await configManager.setVsMlrtVersion(VS_MLRT_VERSION);
      logger.info('=== vs-mlrt plugin update completed successfully ===');

      return { success: true, version: VS_MLRT_VERSION };
    } catch (error) {
      logger.error('Error updating vs-mlrt plugin:', error);
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      return { success: false, error: errorMsg };
    }
  });
}
