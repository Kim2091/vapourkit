// electron/vsMlrtManager.ts
import { sendEvent } from './ipc/send';
import { BrowserWindow } from 'electron';
import { VS_MLRT_VERSION, PYPI_EXTRA_INDEX_ARGS, PATHS } from './constants';
import { pipInstall, throwIfFailed, withPipLock } from './pip';
import { logger } from './logger';
import { applyPluginCompatibilityFixes } from './legacyCleanup';
import { configManager } from './configManager';
import { getProvider, type BackendId } from './providers/registry';
import { lockForEnvironment } from './pythonEnv/version';

export type VsMlrtComponent = 'tensorrt';

/**
 * Whether to show the vs-mlrt update dialog at startup: when built engines
 * may come from another vs-mlrt version. That is when the recorded version
 * differs, or when none is recorded in settings that have been kept since
 * before Vapourkit recorded it. Settings this session started from defaults
 * (a first start, or a settings file that could not be read) record no
 * version either, but that says nothing about the engines: those are not
 * asked about, and the current version is recorded.
 */
export function vsMlrtNeedsNotification(check: {
  storedVersion: string | undefined;
  hasVersionMismatch: boolean;
  engineCount: number;
  settingsReset: boolean;
}): boolean {
  if (check.engineCount === 0) return false;
  if (check.hasVersionMismatch) return true;
  return check.storedVersion === undefined && !check.settingsReset;
}

/** Shared with the renderer's update dialog (ipc/types.ts). */
export type { VsMlrtProgress as VsMlrtDownloadProgress } from './ipc/types';
import type { VsMlrtProgress as VsMlrtDownloadProgress } from './ipc/types';

export type VsMlrtProgressCallback = (progress: VsMlrtDownloadProgress) => void;

// Component names → inference backend ids; package specs come from the
// backend's provider module.
const COMPONENT_BACKEND: Record<VsMlrtComponent, BackendId> = {
  'tensorrt': 'tensorrt',
};

/**
 * pip's arguments for the update dialog's install, beside the requirements.
 *
 * Most of the provider's requirements name no version, so `--upgrade` would
 * move them to whatever is newest on PyPI, off the lock that launch
 * reconciles the environment to (lockReconcile.ts), right before every
 * engine is rebuilt on them. Instead the lock goes in as a constraints file,
 * as the plugin install passes it (pythonLock.ts applyLock): each package
 * lands on, or is moved back to, its locked release. Without a lock (a
 * Python nobody generated one for) nothing beyond the requirements moves.
 */
export function vsMlrtInstallArgs(lockFile: string | null): string[] {
  return [...PYPI_EXTRA_INDEX_ARGS, ...(lockFile ? ['-c', lockFile] : [])];
}

/**
 * Installs the vs-mlrt inference plugins from PyPI.
 *
 * The wheels install into site-packages/vapoursynth/plugins/{ort,trt} where
 * VapourSynth autoloads them; TensorRT itself comes from NVIDIA's PyPI index as
 * a dependency of vapoursynth-mlrt-trt.
 */
export class VsMlrtManager {
  /**
   * Get the PyPI requirements for a specific vs-mlrt component
   */
  static getPipRequirements(component: VsMlrtComponent): string[] {
    return getProvider(COMPONENT_BACKEND[component]).pipPackages();
  }

  /**
   * Get the component name for display purposes
   */
  static getComponentName(component: VsMlrtComponent): string {
    switch (component) {
      case 'tensorrt':
        return `vs-mlrt TensorRT v${VS_MLRT_VERSION}`;
    }
  }

  /**
   * Install or update a vs-mlrt component via pip
   */
  static async downloadAndInstall(
    component: VsMlrtComponent,
    progressCallback?: VsMlrtProgressCallback
  ): Promise<void> {
    const componentName = VsMlrtManager.getComponentName(component);
    const requirements = VsMlrtManager.getPipRequirements(component);

    logger.info(`=== Installing ${componentName} from PyPI ===`);
    progressCallback?.({ progress: 5, message: `Preparing to install ${componentName}...` });

    let lastProgress = 5;
    const report = (progress: number, message: string) => {
      lastProgress = Math.max(lastProgress, progress);
      progressCallback?.({ progress: Math.min(lastProgress, 99), message });
    };
    const processLine = (trimmed: string) => {
      const collectingMatch = trimmed.match(/Collecting\s+([^\s(]+)/);
      if (collectingMatch) {
        report(15, `Collecting ${collectingMatch[1]}...`);
        return;
      }
      const downloadingMatch = trimmed.match(/Downloading\s+([^\s(]+)/);
      if (downloadingMatch) {
        report(40, `Downloading ${downloadingMatch[1]}...`);
        return;
      }
      if (trimmed.includes('Installing collected packages')) {
        report(90, 'Installing packages...');
        return;
      }
      if (trimmed.includes('Successfully installed')) {
        report(98, `${componentName} installed`);
      }
    };

    const vendor = configManager.getPluginsGpuVendor() ?? configManager.getGpuVendor() ?? 'nvidia';
    const { lockFile } = lockForEnvironment(vendor, PATHS.SITE_PACKAGES);
    logger.info(lockFile ? `Installing to the lock ${lockFile}` : 'No lock for this environment; installing unconstrained');

    const step = `Installing ${componentName}`;
    // The compatibility fixes rewrite the plugins folder, so they run inside
    // the same hold of the environment as the install.
    await withPipLock(async () => {
      throwIfFailed(await pipInstall(requirements, {
        step,
        extraArgs: vsMlrtInstallArgs(lockFile),
        onLine: processLine,
      }), step);

      // Re-resolve the ort/ort-cuda duplicate a reinstall may have recreated.
      // Prefer the vendor the installed set targets; the 'nvidia' fallback
      // covers configs predating vendor tracking.
      await applyPluginCompatibilityFixes(vendor);
    }, { label: 'vs-mlrt update' });

    progressCallback?.({ progress: 100, message: `${componentName} installed successfully!` });
    logger.info(`=== ${componentName} installation completed ===`);
  }

  /** A progress callback that reports to the renderer's vs-mlrt update dialog. */
  static createWindowProgressCallback(window: BrowserWindow | null): VsMlrtProgressCallback {
    return progress => sendEvent(window, 'onVsMlrtUpdateProgress', progress);
  }
}
