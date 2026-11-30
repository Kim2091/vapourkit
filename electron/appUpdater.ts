// electron/appUpdater.ts
//
// Downloading and installing an update the checker (updateChecker.ts) found,
// in the way this copy's update mode allows (updateMode.ts). Nothing happens
// without the user asking: the download starts from the update dialog, and
// the install waits for them to choose a restart.
//
// An install never starts while a render, an engine build or a change to the
// Python environment is running; the user is told what to wait for instead.

import { app, shell, type WebContents } from 'electron';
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

export interface UpdateProgress {
  percent: number;
  transferred: number;
  total: number;
}

export type UpdateResult =
  | { success: true; path?: string }
  | { success: false; error: string; busy?: boolean };

let mode: UpdateMode | null = null;
let downloadedPortable: string | null = null;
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
  return { success: true, path: target };
}

/** Downloads the update the last check found; progress goes to `sender`. */
export function downloadUpdate(sender: WebContents | null): Promise<UpdateResult> {
  if (downloading) return downloading;
  const report = (progress: UpdateProgress) => {
    if (sender && !sender.isDestroyed()) sender.send('update-download-progress', progress);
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
 * Applies a downloaded update: restarts into the installer (auto), or shows
 * the verified archive (portable).
 */
export async function installUpdate(): Promise<UpdateResult> {
  const current = getUpdateMode();
  if (current === 'portable') {
    if (!downloadedPortable) return { success: false, error: 'Download the update first.' };
    shell.showItemInFolder(downloadedPortable);
    return { success: true, path: downloadedPortable };
  }
  if (current !== 'auto') return { success: false, error: 'Updates are not installed from inside this copy.' };

  const blocker = installBlocker();
  if (blocker) return { success: false, busy: true, error: `Wait until ${blocker} finishes, then restart to update.` };
  const updater = await autoUpdater();
  logger.info('Restarting to install the update');
  // Silent: the installer is the assisted (non-one-click) kind, and run
  // visibly it would walk the user through its wizard again. Silently it
  // reuses the install folder, and installer.nsh keeps data\ because
  // electron-updater passes --updated. forceRunAfter relaunches Vapourkit.
  setImmediate(() => updater.quitAndInstall(true, true));
  return { success: true };
}
