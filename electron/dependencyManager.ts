import { sendEvent } from './ipc/send';
import * as path from 'path';
import * as fs from 'fs-extra';
import { app, BrowserWindow} from 'electron';
import { ModelExtractor } from './modelExtractor';
import { VsMlrtModelsManager } from './vsMlrtModelsManager';
import { MigxRuntimeManager } from './migxRuntimeManager';
import { ensureTrtexecShim } from './trtexecShim';
import { logger } from './logger';
import * as os from 'os';
import { withPipLock } from './pip';
import { PATHS } from './constants';
import { getBackendsForVendor } from './vendorPackages';
import { staleScriptSources, syncInstalledScripts } from './scriptSync';
import { downloadToFile } from './download';
import { CORE_SETUP_REQUIRED_BYTES, CORE_SETUP_REQUIRED_TEMP_BYTES, runInstallPreflight } from './installPreflight';
import { describeInstallFailure, InstallBlockedError, judgePreflight, SingleFlight } from './installFlow';
import { getBundledBasePath } from './utils';
import { FFmpegManager } from './ffmpegManager';
import { ffmpegAssetFor } from './ffmpegBuild';
import { configManager } from './configManager';
import { LINUX_PLUGIN_FILTER_CATALOG_REVISION, needsLinuxPluginFilterCatalogSync } from './pluginFilterCatalog';
import { emptyReportDraft, isEmptyDraft, mergeUpdateReport, readLedger } from './installLedger';
import { extract7z } from './archive';
import type { DownloadProgress, SetupReporter } from './setupReporter';
import { missingEmbeddedFiles, setupPythonRuntime } from './pythonEnv/provision';
import { repairEnvironment } from './pythonEnv/repair';
import { initializeUserConfig, syncGeneratedConfigFiles, updateBundledFiles } from './bundledFiles';
import { HOST, HOST_CAPABILITIES } from './platform/host';

export type { DownloadProgress } from './setupReporter';

interface ComponentConfig {
  name: string;
  url: string;
  archiveName: string;
  checkPath: string;
  extractTo: string;
}

export class DependencyManager {
  private mainWindow: BrowserWindow | null;
  private modelExtractor: ModelExtractor;

  constructor(mainWindow: BrowserWindow | null = null) {
    this.mainWindow = mainWindow;
    this.modelExtractor = new ModelExtractor();
    
    logger.dependency(`Initialized with appDataPath: ${PATHS.APP_DATA}`);
  }

  /** What setup and the launch repairs report through (setupReporter.ts). */
  private readonly reporter: SetupReporter = {
    progress: progress => this.sendProgress(progress),
    download: (url, outputPath, componentName) => this.downloadFile(url, outputPath, componentName),
    extract: (archivePath, outputPath, componentName) => this.extractArchive(archivePath, outputPath, componentName),
  };

  private sendProgress(progress: DownloadProgress) {
    sendEvent(this.mainWindow, 'onSetupProgress', progress);
  }











  private readonly checkFlight = new SingleFlight<'check', boolean>();

  /**
   * One check at a time; a caller arriving mid-check shares its result.
   *
   * The renderer can ask twice at once (React runs a mount effect twice in
   * development, and a remount does it anywhere), and two checks racing each
   * other both write the trtexec shim, the ledger and the update report - one
   * rename then finds the other's file already moved, and the whole
   * version-change update is abandoned for that launch.
   */
  checkDependencies(): Promise<boolean> {
    return this.checkFlight.run('check', () => this.runDependencyCheck(), () => false);
  }

  private async runDependencyCheck(): Promise<boolean> {
    logger.dependency('Checking dependencies');

    // vspipe.exe ships inside the VapourSynth wheel (site-packages/vapoursynth),
    // BestSource inside the vapoursynth-bestsource wheel. Old zip-based installs
    // fail these checks and get migrated by re-running setup.
    const vsExists = await fs.pathExists(PATHS.VSPIPE);
    const bsExists = await fs.pathExists(PATHS.BESTSOURCE_DLL);
    // An embedded runtime counts as a whole: python.exe alone survives an
    // interrupted extraction (see setupEmbeddedPython).
    const pythonExists = HOST_CAPABILITIES.pythonVenv
      ? await fs.pathExists(PATHS.PYTHON)
      : (await missingEmbeddedFiles()).length === 0;
    // video-compare has an official bundled Windows binary only. On Linux it
    // remains optional and is launched from PATH when the user installs it.
    const videoCompareExists = HOST_CAPABILITIES.bundledVideoCompare ? await fs.pathExists(PATHS.VIDEO_COMPARE_EXE) : true;
    // A new FFmpeg that found the old one in use last time goes in now,
    // before anything starts FFmpeg.
    await FFmpegManager.applyStagedUpdate();
    const ffmpegExists = await FFmpegManager.isInstalled();
    // NOTE: vs-mlrt (ort/trt) is installed by the plugin phase and intentionally
    // not part of the core health check, so "continue without plugins" installs
    // don't get forced back into setup on every launch.
    // NOTE: No longer checking if models are converted - they will be initialized on-demand

    logger.dependency(`VapourSynth (pip): ${vsExists}`);
    logger.dependency(`BestSource (pip): ${bsExists}`);
    logger.dependency(`Python: ${pythonExists}`);
    logger.dependency(`Video Compare: ${videoCompareExists}`);
    logger.dependency(`FFmpeg: ${ffmpegExists}`);

    const coreDepsPresent = vsExists && bsExists && pythonExists && videoCompareExists && ffmpegExists;

    // The VapourSynth core is pinned. Put back any newer one BEFORE the rest of
    // the launch healing runs, so nothing else starts against a core the
    // shipped filters were never checked on.
    // What this launch changes in an existing install, for the post-update notice.
    const report = emptyReportDraft();

    if (coreDepsPresent) {
      await withPipLock(() => repairEnvironment(this.reporter, report), { label: 'launch environment check' });
    }

    // If core deps are healthy, silently extract any missing bundled ONNX models rather than
    // failing the health check and forcing the user through the full setup flow.
    // Model extraction is just a fast local file copy (ASAR → data/models), never a download.
    if (coreDepsPresent && await this.modelExtractor.needsExtraction()) {
      logger.dependency('Core deps present but some bundled ONNX models are missing — extracting silently');
      try {
        await this.modelExtractor.extractModels();
        logger.dependency('Silent model extraction complete');
      } catch (extractError) {
        logger.error('Silent model extraction failed:', extractError);
        // Non-fatal: don't block app startup over a model copy failure
      }
    }

    // Heal missing vs-mlrt zoo models (RIFE/DPIR templates) in the background —
    // a ~75MB download, so deliberately NOT awaited: startup stays fast and the
    // templates start working once it completes. Existing installs predate this
    // download (the old zip-based vs-mlrt shipped the models, pip wheels don't).
    if (coreDepsPresent && await VsMlrtModelsManager.needsDownload()) {
      logger.dependency('vs-mlrt model zoo incomplete — downloading in the background');
      VsMlrtModelsManager.ensureModels()
        .then(() => logger.dependency('vs-mlrt model zoo download complete'))
        .catch((error) => logger.error('vs-mlrt model zoo download failed (will retry next launch):', error));
    }

    // An FFmpeg that is not the pinned build: the gyan.dev build earlier
    // versions installed on Windows, the distribution's on Linux, or an
    // earlier pin. Replaced in the background (about 90 MB); renders use the
    // old one until the new one is in place, and a failed download is
    // retried at the next launch.
    if (coreDepsPresent && !(await FFmpegManager.isCurrent())) {
      logger.dependency('FFmpeg is not the pinned build — updating in the background');
      FFmpegManager.ensureCurrent()
        .then(result => logger.dependency(`FFmpeg update: ${result}`))
        .catch(error => logger.error('FFmpeg update failed (will retry next launch):', error));
    }

    // Same for the Windows MIGraphX runtime (68 MB). No vendor gets MIGraphX on
    // Windows now (vendorPackages.ts), so this stays idle until it comes back.
    const pluginsVendor = configManager.getPluginsGpuVendor();
    if (coreDepsPresent && HOST === 'win32' && pluginsVendor
      && getBackendsForVendor(pluginsVendor).includes('migraphx') && await MigxRuntimeManager.needsInstall()) {
      logger.dependency('MIGraphX runtime missing or outdated — installing in the background');
      MigxRuntimeManager.ensureRuntime()
        .then(() => logger.dependency('MIGraphX runtime install complete'))
        .catch((error) => logger.error('MIGraphX runtime install failed (will retry next launch):', error));
    }

    // Keep the trtexec shim (and the engine builder it runs) in step with the
    // installed app — vsmlrt's runtime TensorRT engine builds go through it.
    // Non-fatal: without it only script-side TRT filters are affected.
    if (coreDepsPresent) {
      try {
        await ensureTrtexecShim();
      } catch (shimError) {
        logger.error('Failed to write the trtexec shim (runtime TensorRT engine builds may fail):', shimError);
      }
    }

    // Reconcile bundled files after an app version or Linux catalog revision change.
    if (coreDepsPresent) {
      const currentVersion = app.getVersion();
      const storedVersion = configManager.getAppVersion();
      const needsCatalogSync = needsLinuxPluginFilterCatalogSync(
        configManager.getLinuxPluginFilterCatalogRevision(),
      );
      // In development the version never changes, so an edit to
      // include/preview_server.py would never reach data/config/, which is
      // the copy previewSession.ts actually spawns. Every protocol change
      // would silently run against the old server.
      const devNeedsConfigSync = !app.isPackaged;
      if (storedVersion !== currentVersion || needsCatalogSync || devNeedsConfigSync) {
        const reason = storedVersion !== currentVersion
          ? `App version changed: ${storedVersion || 'none'} → ${currentVersion}`
          : needsCatalogSync
            ? `Linux filter catalog revision changed to ${LINUX_PLUGIN_FILTER_CATALOG_REVISION}`
            : 'Development build — re-syncing generated config files';
        logger.dependency(`${reason} — updating bundled files`);
        try {
          // A dev run only needs the generated config files; copying filter
          // templates on every launch would be wasted work.
          if (storedVersion === currentVersion && !needsCatalogSync) {
            await syncGeneratedConfigFiles(getBundledBasePath());
          } else {
            await updateBundledFiles(this.reporter, report);
          }
          if (storedVersion !== currentVersion) {
            // Every update gets a report, even one that changed nothing: that
            // data was kept is itself the thing to tell someone who used to
            // lose it on every update.
            // Settings that could not be read lose the stored version, which
            // says nothing about an update: only what this launch actually
            // changed is reported then.
            const versionLostToReset = storedVersion === undefined && configManager.getSessionLoadProblem() !== null;
            if (!versionLostToReset || !isEmptyDraft(report)) {
              await mergeUpdateReport(report, storedVersion ?? null, currentVersion);
            } else {
              logger.dependency('No stored app version because the settings were reset; nothing changed, so no update notice');
            }
            await configManager.setAppVersion(currentVersion);
          }
          if (needsCatalogSync) {
            await configManager.setLinuxPluginFilterCatalogRevision(LINUX_PLUGIN_FILTER_CATALOG_REVISION);
          }
          logger.dependency('Bundled files updated for new version');
        } catch (updateError) {
          logger.error('Failed to update bundled files on version change:', updateError);
          // Non-fatal: don't block startup
        }
      } else {
        // Same version, but a rebuild under it can still ship changed scripts
        // (a same-day nightly); only then is the install's copy synced.
        if (configManager.getPluginsGpuVendor()) {
          try {
            const stale = staleScriptSources((await readLedger()).scripts);
            if (stale.length > 0) {
              logger.dependency(`vs-scripts behind this build: ${stale.join(', ')} - syncing`);
              const scripts = await syncInstalledScripts('update');
              report.scriptsUpdated.push(...scripts.updated, ...scripts.removed);
              report.scriptsKept.push(...scripts.keptEdited);
            }
          } catch (error) {
            logger.warn('Could not sync vs-scripts with this build (retried next launch):', error);
          }
        }
        if (!isEmptyDraft(report)) {
          // Packages topped up on a launch after the update itself (the first
          // attempt was offline, say) still belong in the report.
          await mergeUpdateReport(report, currentVersion, currentVersion).catch(error =>
            logger.warn('Could not record the package install in the update report:', error));
        }
      }
    }

    const allPresent = coreDepsPresent;
    logger.dependency(`All dependencies present: ${allPresent}`);
    
    return allPresent;
  }
  
  async downloadFile(url: string, outputPath: string, componentName: string): Promise<void> {
    logger.dependency(`Downloading ${componentName} from ${url}`);
    logger.dependency(`Output path: ${outputPath}`);

    // downloadToFile settles only once the file is closed and renamed into
    // place, times out a stalled connection instead of hanging on it, and
    // retries; this used to settle on 'finish', with the descriptor still
    // open, which is how a zip reached 7-Zip as "0 bytes, in use".
    await downloadToFile(url, outputPath, {
      label: componentName,
      minBytes: 1024,
      onProgress: ({ received, total }) => {
        const percentCompleted = total ? Math.round((received * 100) / total) : 0;
        this.sendProgress({
          type: 'download',
          component: componentName,
          progress: percentCompleted,
          message: total
            ? `Downloading ${componentName}... ${percentCompleted}%`
            : `Downloading ${componentName}... ${(received / 1048576).toFixed(1)} MB`,
        });
      },
    });
    logger.dependency(`Download completed: ${componentName}`);
  }

  async extractArchive(archivePath: string, outputPath: string, componentName: string): Promise<void> {
    logger.dependency(`Extracting ${componentName} from ${archivePath} to ${outputPath}`);
    this.sendProgress({
      type: 'extract',
      component: componentName,
      progress: 0,
      message: `Extracting ${componentName}...`
    });

    try {
      await extract7z(archivePath, outputPath, {
        onLockedRetry: (attempt, attempts) => {
          logger.dependency(`File locked during extraction (attempt ${attempt}/${attempts}), retrying...`);
          this.sendProgress({
            type: 'extract',
            component: componentName,
            progress: Math.round((attempt / attempts) * 50),
            message: `${componentName} - file locked, retrying (${attempt}/${attempts})...`
          });
        },
      });
    } catch (error) {
      const errorMsg = `Error extracting ${componentName}: ${error instanceof Error ? error.message : String(error)}`;
      logger.error(errorMsg);
      this.sendProgress({
        type: 'error',
        component: componentName,
        progress: 0,
        message: errorMsg
      });
      throw error;
    }

    this.sendProgress({
      type: 'extract',
      component: componentName,
      progress: 100,
      message: `${componentName} extracted successfully`
    });
    logger.dependency(`Extraction completed: ${componentName}`);
  }

  private async downloadAndInstallComponent(config: ComponentConfig): Promise<void> {
    if (await fs.pathExists(config.checkPath)) {
      logger.dependency(`${config.name} already installed`);
      return;
    }

    logger.dependency(`${config.name} not found, downloading`);
    await fs.ensureDir(config.extractTo);
    
    const archivePath = path.join(PATHS.APP_DATA, config.archiveName);
    await this.downloadFile(config.url, archivePath, config.name);
    await this.extractArchive(archivePath, config.extractTo, config.name);
    await fs.remove(archivePath);
  }

  async setupDependencies(): Promise<void> {
    logger.separator();
    logger.dependency('Starting dependency setup process');
    
    try {
      // A machine with no FFmpeg build pinned for it (Linux on ARM) needs the
      // distribution's. Checked before the venv is created or changed, so the
      // user gets an actionable prerequisite error instead of an impossible install step.
      if (!ffmpegAssetFor(HOST) && !(await FFmpegManager.isInstalled())) {
        throw new Error(FFmpegManager.getHostPrerequisiteMessage());
      }

      await this.preflightCoreSetup();

      // Component configurations (everything else comes from PyPI)
      const components: ComponentConfig[] = HOST_CAPABILITIES.bundledVideoCompare ? [
        {
          name: 'Video Compare Tool',
          url: 'https://github.com/pixop/video-compare/releases/download/20250928/video-compare-20250928-win10-x86_64.zip',
          archiveName: 'video-compare.zip',
          checkPath: PATHS.VIDEO_COMPARE_EXE,
          extractTo: PATHS.VIDEO_COMPARE
        }
      ] : [];

      // Install standard components
      for (const component of components) {
        await this.downloadAndInstallComponent(component);
      }

      // Setup the Windows embedded Python or Linux venv + VapourSynth runtime.
      // vs-mlrt (ort/trt) now comes from PyPI during the plugin install phase.
      // Note: We intentionally do NOT update the stored vs-mlrt version here.
      // The version check in the frontend (App.tsx) will detect a mismatch and
      // show a notification modal if there are existing engine files that need
      // rebuilding; the version is only updated after the user acknowledges it.
      await withPipLock(() => setupPythonRuntime(this.reporter), { label: 'Python setup' });
      
      // Extract bundled ONNX models to AppData
      if (await this.modelExtractor.needsExtraction()) {
        logger.dependency('Extracting bundled ONNX models');
        await this.modelExtractor.extractModels((message, progress) => {
          this.sendProgress({
            type: 'model-extract',
            component: 'ONNX Models',
            progress,
            message
          });
        });
      } else {
        logger.dependency('ONNX models already extracted');
      }

      // The pinned FFmpeg build (ffmpegBuild.ts), on Windows and Linux. An
      // install that already runs on another FFmpeg (an earlier version's
      // download, or Linux's distribution package) keeps it when the download
      // fails, and the launch check tries again; one with none cannot render.
      if (!(await FFmpegManager.isCurrent())) {
        logger.dependency('Installing FFmpeg');
        const report = (message: string, progress: number) => this.sendProgress({
          type: 'download',
          component: 'FFmpeg',
          progress,
          message
        });
        try {
          await FFmpegManager.install(report);
        } catch (ffmpegError) {
          if (!(await FFmpegManager.isInstalled())) throw ffmpegError;
          const reason = ffmpegError instanceof Error ? ffmpegError.message : String(ffmpegError);
          logger.warn(`Keeping the FFmpeg already installed: ${reason}`);
          this.sendProgress({
            type: 'warning',
            component: 'FFmpeg',
            progress: 100,
            message: `Could not download the new FFmpeg build; the one already installed is used until it can be. ${reason}`,
          });
        }
      } else {
        logger.dependency('FFmpeg already installed');
      }

      // Plugin install runs after this method returns, orchestrated by the
      // setup-dependencies IPC handler. The final 'All Dependencies complete'
      // event is emitted from the handler once plugins finish.

      // Initialize user config files
      await initializeUserConfig();

      logger.dependency('All dependencies setup completed successfully');
      logger.separator();

    } catch (error) {
      const failure = describeInstallFailure(error, 'Setup');
      logger.error(`Dependency setup failed (${failure.kind}): ${failure.summary}`, error);

      this.sendProgress({
        type: 'error',
        component: 'Setup',
        progress: 0,
        message: `Setup failed: ${failure.summary}`,
        summary: failure.summary,
        evidence: failure.evidence || undefined,
        logPath: logger.getLogPath(),
      });
      throw error;
    }
  }

  /**
   * Refuses a core setup that cannot fit before anything is downloaded, and
   * shows what is only worth knowing. The plugin phase runs its own, larger
   * check before it starts (pluginInstaller.preflight).
   */
  private async preflightCoreSetup(): Promise<void> {
    let problems;
    try {
      problems = await runInstallPreflight({
        dataDir: PATHS.APP_DATA,
        tempDir: os.tmpdir(),
        requiredBytes: CORE_SETUP_REQUIRED_BYTES,
        requiredTempBytes: CORE_SETUP_REQUIRED_TEMP_BYTES,
      });
    } catch (error) {
      logger.warn('Setup preflight could not run; continuing:', error);
      return;
    }

    const verdict = judgePreflight(problems, { action: 'Setup' });
    for (const warning of verdict.warnings) {
      logger.warn(`Setup preflight warning: ${warning.message}`);
      this.sendProgress({ type: 'warning', component: 'Setup', progress: 0, message: warning.message });
    }
    if (verdict.refusal) {
      throw new InstallBlockedError(verdict.refusal, verdict.evidence);
    }
  }

  getVSPipePath(): string {
    return PATHS.VSPIPE;
  }

  getPluginsPath(): string {
    return PATHS.PLUGINS;
  }










  getPythonExecutablePath(): string {
    return PATHS.PYTHON;
  }
}
