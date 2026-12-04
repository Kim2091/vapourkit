// electron/bundledFiles.ts
//
// The files the app ships that live in the data folder: generated config
// (the script template, the preview server), the filter templates, the
// plugins built in this repo, and the user's starting config. Updated on a
// version change; seeded on a fresh setup. Split out of dependencyManager.ts.

import * as path from 'path';
import * as fs from 'fs-extra';
import * as crypto from 'crypto';
import { app } from 'electron';
import { logger } from './logger';
import * as os from 'os';
import { PATHS } from './constants';
import { syncInstalledScripts } from './scriptSync';
import { APP_OWNED_PLUGIN_ARCHIVES, retireDroppedPluginArchives, shouldExtractBundledPluginArchives } from './bundledPluginArchives';
import { describeInstallFailure, describeVanishedFiles } from './installFlow';
import { getBundledBasePath } from './utils';
import { configManager } from './configManager';
import { LINUX_PLUGIN_FILTER_CATALOG_REVISION } from './pluginFilterCatalog';
import { reconcileTemplates } from './templateInstaller';
import { readLedger, writeLedger, type UpdateReportDraft } from './installLedger';
import { extract7z } from './archive';
import type { SetupReporter } from './setupReporter';
import { HOST } from './platform/host';

/**
 * Called on version change to overwrite bundled files that must stay in sync with the app.
 * This handles upgrade-in-place scenarios where setupDependencies() is never called.
 */
export async function updateBundledFiles(reporter: SetupReporter, report: UpdateReportDraft): Promise<void> {
  const bundledBasePath = getBundledBasePath();

  await syncGeneratedConfigFiles(bundledBasePath);

  // Seed new filter templates, and update or retire the ones the user has
  // not edited; edited ones are left for the post-update notice
  await reconcileTemplates(bundledBasePath, report);

  await refreshAppOwnedPlugins(reporter, bundledBasePath, report);

  // vs-scripts is only there once the plugin phase has run; a fresh install
  // gets it there. Edited scripts are kept and reported, never overwritten.
  if (configManager.getPluginsGpuVendor()) {
    const scripts = await syncInstalledScripts('update');
    report.scriptsUpdated.push(...scripts.updated, ...scripts.removed);
    report.scriptsKept.push(...scripts.keptEdited);
  }
}

/**
 * Brings the plugins built in this repo up to the bundled build.
 *
 * The ledger records the digest of the archive each was extracted from, so
 * a matching archive whose files are all present costs one hash and no
 * extraction. Without an entry - an install from before the ledger - the
 * files are compared by content, since a DLL rebuilt at the same version is
 * exactly the case skip-existing extraction missed.
 *
 * Only on an install whose plugin phase already ran (the plugins folder
 * exists): a fresh one extracts them there. Non-fatal: a copy that fails, a
 * DLL held open say, logs and is retried on the next update.
 */
async function refreshAppOwnedPlugins(reporter: SetupReporter, bundledBasePath: string, report: UpdateReportDraft): Promise<void> {
  if (!shouldExtractBundledPluginArchives() || !await fs.pathExists(PATHS.PLUGINS)) return;

  const ledger = await readLedger();
  for (const archive of APP_OWNED_PLUGIN_ARCHIVES) {
    const archivePath = path.join(bundledBasePath, 'include', 'plugins', archive);
    if (!await fs.pathExists(archivePath)) continue;

    const digest = crypto.createHash('sha256').update(await fs.readFile(archivePath)).digest('hex');
    const entry = ledger.plugins[archive];
    if (entry?.digest === digest
      && (await Promise.all(entry.files.map(file => fs.pathExists(path.join(PATHS.PLUGINS, file))))).every(Boolean)) {
      continue;
    }

    const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-plugin-'));
    try {
      await extract7z(archivePath, staging);
      const files = await fs.readdir(staging);
      for (const file of files) {
        const source = path.join(staging, file);
        const dest = path.join(PATHS.PLUGINS, file);
        if (await fs.pathExists(dest) && (await fs.readFile(source)).equals(await fs.readFile(dest))) continue;
        await fs.copy(source, dest, { overwrite: true });
        report.pluginsUpdated.push(file);
        logger.dependency(`Updated bundled plugin ${file} from ${archive}`);
      }
      ledger.plugins[archive] = { digest, appVersion: app.getVersion(), files };

      // A copy antivirus removes on arrival (issue #11) would otherwise
      // be recorded as installed; the ledger's own file check then
      // re-copies it every launch without anyone learning why.
      const vanished: string[] = [];
      for (const file of files) {
        if (!await fs.pathExists(path.join(PATHS.PLUGINS, file))) vanished.push(file);
      }
      const warning = describeVanishedFiles(vanished, PATHS.PLUGINS);
      if (warning) {
        logger.warn(`Bundled plugin files from ${archive} missing right after copying: ${vanished.join(', ')}`);
        reporter.progress({ type: 'warning', component: 'Plugins', progress: 0, message: warning });
      }
    } catch (error) {
      logger.warn(`Could not refresh bundled plugin archive ${archive}:`, error);
      reporter.progress({
        type: 'warning',
        component: 'Plugins',
        progress: 0,
        message: `Updating the bundled plugins from ${archive} failed (${describeInstallFailure(error).summary}); the previous versions stay in use.`,
      });
    } finally {
      await fs.remove(staging).catch(() => undefined);
    }
  }

  for (const archive of await retireDroppedPluginArchives(ledger.plugins, PATHS.PLUGINS)) {
    logger.dependency(`Removed the plugins of ${archive}, which is no longer bundled`);
  }
  await writeLedger(ledger);
}

/**
 * Overwrites the config files that are app infrastructure rather than user
 * settings: the placeholder template the script generator fills in, and the
 * preview session's server. Both must match the app version — a template
 * missing a placeholder, or a server that disagrees with previewSession.ts
 * about the protocol, fails at runtime — so neither preserves local edits.
 */
export async function syncGeneratedConfigFiles(bundledBasePath: string): Promise<void> {
  for (const name of ['vapoursynth_template.vpy', 'preview_server.py', 'align_videos.py']) {
    const bundledPath = path.join(bundledBasePath, 'include', name);
    if (!await fs.pathExists(bundledPath)) continue;
    await fs.copy(bundledPath, path.join(PATHS.CONFIG, name), { overwrite: true });
    logger.dependency(`Updated ${name} from bundled source`);
  }
}

async function copyTemplateIfNeeded(userPath: string, bundledPath: string, logName: string): Promise<void> {
  if (!await fs.pathExists(userPath)) {
    if (await fs.pathExists(bundledPath)) {
      await fs.copy(bundledPath, userPath);
      logger.dependency(`Created user ${logName}`);
    }
  }
}

export async function initializeUserConfig(): Promise<void> {
  logger.dependency('Initializing user configuration files');
  
  await fs.ensureDir(PATHS.CONFIG);
  
  // Get bundled template paths
  const bundledBasePath = getBundledBasePath();
  logger.dependency(`Bundled templates base path: ${bundledBasePath}`);
  
  // Copy stock app-config.json with pre-configured model metadata
  await copyTemplateIfNeeded(
    path.join(PATHS.CONFIG, 'app-config.json'),
    path.join(bundledBasePath, 'include', 'stock-app-config.json'),
    'App configuration'
  );
  
  await syncGeneratedConfigFiles(bundledBasePath);

  // Copy filter templates from bundled location
  await reconcileTemplates(bundledBasePath);
  
  logger.dependency('User configuration initialized');

  // Store current app version so future upgrades can detect changes
  await configManager.setAppVersion(app.getVersion());
  if (HOST === 'linux') {
    await configManager.setLinuxPluginFilterCatalogRevision(LINUX_PLUGIN_FILTER_CATALOG_REVISION);
  }
}
