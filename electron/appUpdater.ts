// electron/appUpdater.ts
//
// Downloading and installing an update the checker (updateChecker.ts) found,
// in the way this copy's update mode allows (updateMode.ts). Nothing happens
// without the user asking: the download starts from the update dialog, and
// the install waits for them to choose a restart.
//
// An install never starts while a render, an engine build or a change to the
// Python environment is running; the user is told what to wait for instead.

import { sendEvent } from './ipc/send';
import { app, shell, type BrowserWindow, type WebContents } from 'electron';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import axios from 'axios';
import { logger } from './logger';
import { currentUpdateMode, type UpdateMode } from './updateMode';
import { getLastFoundRelease, type GitHubReleaseAsset } from './updateChecker';
import { isRenderActive } from './videoHandlers';
import { isModelOperationActive } from './modelHandlers';
import { pipLockHolder } from './pip';
import { extract7z } from './archive';
import {
  SWAP_SCRIPT,
  cleanSwapLeftovers,
  isOldScriptSwap,
  pendingSwapFor,
  rescueFromOldSwap,
  stagedRoot,
  startSwap,
  swapPaths,
  swapScriptArgs,
  takeSwapResult,
  writeSwapPlan,
  type PendingSwap,
  type SwapPaths,
  type SwapPlan,
} from './portableSwap';
import { stripBom } from './textFile';
import { recordFilesBesideApp } from './installLedger';
import { addStartupNotice } from './startupNotices';
import { showMessageBoxClosingWithWindow } from './windowDialog';
import type { FilesBesideApp } from './ipc/types';

export type { UpdateProgress, UpdateResult } from './ipc/types';
import type { UpdateProgress, UpdateResult } from './ipc/types';

let mode: UpdateMode | null = null;
let downloadedPortable: string | null = null;
/** The extracted update, ready to swap in; null when it could not be staged. */
let stagedPortable: { root: string; version: string } | null = null;
let downloading: Promise<UpdateResult> | null = null;

export function getUpdateMode(): UpdateMode {
  mode ??= currentUpdateMode(app);
  return mode;
}

/** What is running that an install would interrupt, or null. */
export function installBlocker(): string | null {
  if (isRenderActive()) return 'a video is being processed';
  if (isModelOperationActive()) return 'a model engine is being built';
  const pip = pipLockHolder();
  if (pip) return `${pip} is changing the Python environment`;
  return null;
}

/** Loads electron-updater only when it is used, configured for this app. */
async function autoUpdater() {
  const { autoUpdater } = await import('electron-updater');
  autoUpdater.autoDownload = false;
  // A downloaded update is applied when the user next quits, even if they
  // never press "Restart now".
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.logger = {
    info: (message: unknown) => logger.info(`[UPDATER] ${String(message)}`),
    warn: (message: unknown) => logger.warn(`[UPDATER] ${String(message)}`),
    error: (message: unknown) => logger.error(`[UPDATER] ${String(message)}`),
    debug: (message: unknown) => logger.debug(`[UPDATER] ${String(message)}`),
  };
  return autoUpdater;
}

async function downloadAuto(report: (progress: UpdateProgress) => void): Promise<UpdateResult> {
  const updater = await autoUpdater();
  const onProgress = (p: { percent: number; transferred: number; total: number }) =>
    report({ percent: p.percent, transferred: p.transferred, total: p.total });
  updater.on('download-progress', onProgress);
  try {
    const check = await updater.checkForUpdates();
    if (!check?.isUpdateAvailable) {
      return { success: false, error: 'No newer version is published for this platform yet.' };
    }
    await updater.downloadUpdate();
    return { success: true };
  } finally {
    updater.off('download-progress', onProgress);
  }
}

/** The SHA-256 a release's SHA256SUMS.txt gives for `fileName`, or null. */
export function checksumFor(sums: string, fileName: string): string | null {
  for (const line of sums.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (match && match[2] === fileName) return match[1].toLowerCase();
  }
  return null;
}

async function downloadPortable(report: (progress: UpdateProgress) => void): Promise<UpdateResult> {
  const release = getLastFoundRelease();
  if (!release) return { success: false, error: 'Check for updates first.' };
  const find = (name: string): GitHubReleaseAsset | undefined => release.assets.find(a => a.name === name);
  const archive = find(`Vapourkit-${release.version}-PORTABLE.7z`);
  const sums = find('SHA256SUMS.txt');
  if (!archive || !sums) {
    return { success: false, error: 'This release has no portable archive with checksums; download it from the releases page.' };
  }

  const sumsText = (await axios.get<string>(sums.browser_download_url, { responseType: 'text', timeout: 30_000 })).data;
  const expected = checksumFor(sumsText, archive.name);
  if (!expected) return { success: false, error: `SHA256SUMS.txt does not list ${archive.name}.` };

  const target = path.join(app.getPath('downloads'), archive.name);
  const partial = `${target}.part`;
  const hash = createHash('sha256');
  const response = await axios.get<NodeJS.ReadableStream>(archive.browser_download_url, { responseType: 'stream', timeout: 60_000 });
  const total = Number(response.headers['content-length']) || archive.size;
  let transferred = 0;
  let lastReport = 0;
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(partial);
    response.data.on('data', (chunk: Buffer) => {
      hash.update(chunk);
      transferred += chunk.length;
      const now = Date.now();
      if (now - lastReport > 250) {
        lastReport = now;
        report({ percent: total ? (transferred / total) * 100 : 0, transferred, total });
      }
    });
    response.data.on('error', reject);
    out.on('error', reject);
    out.on('finish', () => resolve());
    response.data.pipe(out);
  });

  const actual = hash.digest('hex');
  if (actual !== expected) {
    await fs.promises.rm(partial, { force: true });
    return { success: false, error: `The download is corrupt (SHA-256 ${actual}, expected ${expected}). Try again.` };
  }
  await fs.promises.rename(partial, target);
  report({ percent: 100, transferred: total, total });
  downloadedPortable = target;
  logger.info(`Portable update downloaded and verified: ${target}`);
  stagedPortable = await stagePortable(target, release.version);
  return { success: true, path: target, staged: stagedPortable !== null };
}

const installDir = (): string => path.dirname(process.execPath);
const exeName = (): string => path.basename(process.execPath);

/**
 * Extracts the verified archive beside the install for the swap
 * (portableSwap.ts). Null when it cannot be: a folder this user cannot write,
 * an archive without the app in it. The update then falls back to showing
 * the archive, for extracting by hand.
 */
async function stagePortable(archive: string, version: string): Promise<{ root: string; version: string } | null> {
  const paths = swapPaths(installDir());
  try {
    await fs.promises.rm(paths.staging, { recursive: true, force: true });
    await fs.promises.mkdir(paths.staging, { recursive: true });
    await extract7z(archive, paths.staging);
    const root = stagedRoot(paths.staging, exeName());
    if (!root) throw new Error(`the archive has no ${exeName()}`);
    logger.info(`Portable update staged at ${root}`);
    return { root, version };
  } catch (error) {
    logger.warn('Could not stage the portable update; it will have to be extracted by hand:', error);
    await fs.promises.rm(paths.staging, { recursive: true, force: true }).catch(() => undefined);
    return null;
  }
}

/** Writes the swap script, starts it and quits so it can replace this copy. */
async function swapPortable(staged: { root: string; version: string }): Promise<UpdateResult> {
  const paths = swapPaths(installDir());
  const pending: PendingSwap = { version: staged.version, from: app.getVersion() };
  // Only the app's own files are swapped; the user's beside the exe stay.
  try {
    const plan = writeSwapPlan(paths, staged.root, exeName());
    logger.info(`Swap plan: moving out ${plan.moveOut.join(', ')}${plan.keepAside.length ? `; keeping ${plan.keepAside.map(k => `${k.name} as ${k.as}`).join(', ')}` : ''}`);
  } catch (error) {
    logger.warn('Could not plan the portable swap:', error);
    return { success: false, error: `The update could not be prepared: ${error instanceof Error ? error.message : String(error)}` };
  }
  await fs.promises.writeFile(paths.script, SWAP_SCRIPT, 'utf8');
  await fs.promises.writeFile(paths.pending, JSON.stringify(pending), 'utf8');
  await fs.promises.rm(paths.result, { force: true });
  startSwap(paths, swapScriptArgs(paths, { stagedRoot: staged.root, exe: exeName(), waitPid: process.pid }));
  logger.info(`Quitting to swap in ${staged.version}`);
  setImmediate(() => app.quit());
  return { success: true };
}

/**
 * The warning for files an old swap's rescue could not put back beside the
 * exe, or null when every one went back (the update notice lists those).
 */
export function filesNotPutBackNotice(files: FilesBesideApp): { title: string; message: string; detail: string } | null {
  if (files.backupKeptIn) {
    return {
      title: 'Some of your files were moved',
      message: 'Updating moved your own files beside Vapourkit.exe out of the way, and not all of them could be put back.',
      detail: `Nothing was deleted. Everything that was in the Vapourkit folder before the update, your files included, is in:\n${files.backupKeptIn}`
        + `${files.kept.length ? `\n\nThese are in ${files.keptIn}:\n${files.kept.join('\n')}` : ''}`,
    };
  }
  if (files.kept.length > 0) {
    return {
      title: 'Some of your files were moved',
      message: 'Updating moved your own files beside Vapourkit.exe out of the way, and not all of them could be put back.',
      detail: `Nothing was deleted. These are in ${files.keptIn}:\n${files.kept.join('\n')}`,
    };
  }
  return null;
}

/** What the swap's plan renames of the user's once it is confirmed (planSwap's keepAside). */
export function plannedRenames(paths: Pick<SwapPaths, 'plan'>): { name: string; as: string }[] {
  try {
    const plan = JSON.parse(stripBom(fs.readFileSync(paths.plan, 'utf8'))) as Partial<SwapPlan>;
    return (plan.keepAside ?? []).filter(entry => entry && typeof entry.name === 'string' && typeof entry.as === 'string');
  } catch {
    return [];
  }
}

/** For the update notice; it opens once setup is complete, whether or not it was before the update. */
function recordBesideApp(files: FilesBesideApp, pending: PendingSwap): void {
  try {
    recordFilesBesideApp(files, pending.from, pending.version);
  } catch (error) {
    logger.warn('Could not record the moved files for the update notice:', error);
  }
}

/**
 * At startup, for the portable build: confirms a swap that started this
 * version once its window has loaded, or tells the user about one that was
 * rolled back. A swap run by 2.2.0-RC1 or RC2's script would delete the
 * user's files beside the exe once confirmed, so those are moved back out of
 * its backup first (rescueFromOldSwap).
 */
export function settlePortableSwap(window: BrowserWindow): void {
  if (!app.isPackaged || getUpdateMode() !== 'portable') return;
  const dir = installDir();
  const paths = swapPaths(dir);
  const pending = pendingSwapFor(paths, app.getVersion());
  if (pending) {
    if (isOldScriptSwap(dir)) {
      logger.info(`The update from ${pending.from} was swapped in by its older script, which removes everything it moved aside; putting your files back first`);
      const rescue = rescueFromOldSwap(dir, exeName(), message => logger.info(`[UPDATE] ${message}`));
      if (!rescue.safeToConfirm) {
        // Unconfirmed, the old script puts the previous version back, with
        // every file it moved, and starts it; that version says the update
        // was not installed.
        logger.error('Not confirming the update: some of your files could not be kept safe from the old update script');
        return;
      }
      if (rescue.report) {
        recordBesideApp(rescue.report, pending);
        const notice = filesNotPutBackNotice(rescue.report);
        if (notice) addStartupNotice(notice);
      }
    } else {
      // This build's own script: once confirmed, it puts back, renamed,
      // whatever of the user's the new build took the name of.
      const renamed = plannedRenames(paths);
      if (renamed.length > 0) {
        recordBesideApp({ folder: dir, restored: [], renamed, kept: [], keptIn: null, backupKeptIn: null }, pending);
      }
    }
    window.webContents.once('did-finish-load', () => {
      fs.promises.writeFile(paths.confirmed, 'ok', 'utf8')
        .then(() => logger.info(`Updated from ${pending.from} to ${pending.version}; confirmed the swap`))
        .catch(error => logger.error('Could not confirm the update; it will be rolled back:', error));
    });
    return;
  }
  cleanSwapLeftovers(dir, message => logger.info(message));
  const result = takeSwapResult(paths);
  if (!result) return;
  if (result.outcome === 'updated') {
    logger.info(`The update to ${result.version ?? 'the new version'} finished`);
    return;
  }
  logger.warn(`The update to ${result.version ?? 'the new version'} was ${result.outcome}: ${result.detail}`);
  window.webContents.once('did-finish-load', () => {
    void showMessageBoxClosingWithWindow(window, {
      type: 'warning',
      title: 'Update not installed',
      message: `Vapourkit could not update to ${result.version ?? 'the new version'}, so this version was kept.`,
      detail: `${result.detail ? `${result.detail[0].toUpperCase()}${result.detail.slice(1)}.` : ''}\n\nThe steps are logged in ${paths.log}.`,
    });
  });
}

/** Downloads the update the last check found; progress goes to `sender`. */
export function downloadUpdate(sender: WebContents | null): Promise<UpdateResult> {
  if (downloading) return downloading;
  const report = (progress: UpdateProgress) => {
    sendEvent(sender, 'onUpdateDownloadProgress', progress);
  };
  const current = getUpdateMode();
  const run = current === 'auto'
    ? downloadAuto(report)
    : current === 'portable'
      ? downloadPortable(report)
      : Promise.resolve<UpdateResult>({ success: false, error: 'This copy of Vapourkit is updated from its releases page or package manager.' });
  downloading = run
    .catch((error: unknown): UpdateResult => {
      logger.error('Update download failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    })
    .finally(() => { downloading = null; });
  return downloading;
}

/**
 * Applies a downloaded update: restarts into the installer (auto), or quits
 * so the swap script replaces this folder (portable; when the update could
 * not be staged, shows the verified archive instead).
 */
export async function installUpdate(): Promise<UpdateResult> {
  const current = getUpdateMode();
  if (current !== 'auto' && current !== 'portable') {
    return { success: false, error: 'Updates are not installed from inside this copy.' };
  }
  if (current === 'portable' && !downloadedPortable) return { success: false, error: 'Download the update first.' };
  if (current === 'portable' && !stagedPortable) {
    // Could not be staged: the user extracts it by hand.
    shell.showItemInFolder(downloadedPortable!);
    return { success: true, path: downloadedPortable! };
  }

  const blocker = installBlocker();
  if (blocker) return { success: false, busy: true, error: `Wait until ${blocker} finishes, then restart to update.` };
  if (current === 'portable') return swapPortable(stagedPortable!);
  const updater = await autoUpdater();
  logger.info('Restarting to install the update');
  // Silent: the installer is the assisted (non-one-click) kind, and run
  // visibly it would walk the user through its wizard again. Silently it
  // reuses the install folder, and installer.nsh keeps data\ because
  // electron-updater passes --updated. forceRunAfter relaunches Vapourkit.
  setImmediate(() => updater.quitAndInstall(true, true));
  return { success: true };
}
