import * as path from 'path';
import * as fs from 'fs-extra';
import { spawnSync } from 'child_process';
import { PATHS } from './constants';
import { HOST } from './platform/host';
import { ffmpegFallsBackToPath } from './platform/tools';
import { downloadToFile } from './download';
import { logger } from './logger';
import { isCommandAvailable, runCommand } from './utils';
import { exe, hostPlatform, type Platform } from './platform/types';
import { FFMPEG_BUILD, ffmpegAssetFor, type FfmpegAsset } from './ffmpegBuild';

/** Written into data/ffmpeg by install(); names the build that is there. */
export const FFMPEG_MARKER = '.vapourkit-ffmpeg-build';

export type FfmpegUpdateResult = 'current' | 'updated' | 'staged' | 'unavailable';

/** The data folder's FFmpeg folders, for one data folder (tests pass their own). */
export function ffmpegDirs(ffmpegDir: string = PATHS.FFMPEG_DIR) {
  return {
    dir: ffmpegDir,
    /** A verified new build waiting to replace dir (Windows: dir was in use). */
    staged: `${ffmpegDir}.staged`,
    /** The replaced build, removed once the swap is done. */
    old: `${ffmpegDir}.old`,
  };
}

/** True when a renaming failure means "in use" (Windows) rather than "broken". */
function isBusyError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY';
}

/**
 * Puts a staged build in place of the current one: current → .old, staged →
 * current, then .old is removed. Renames only, so a failure leaves either
 * the old build or the new one, never half of each. Returns false when the
 * current build is in use (Windows refuses to rename a folder with a running
 * ffmpeg.exe in it); the staged build then waits for the next launch.
 */
export async function swapInStagedBuild(
  ffmpegDir: string = PATHS.FFMPEG_DIR,
  rename: (from: string, to: string) => Promise<void> = (from, to) => fs.rename(from, to),
): Promise<boolean> {
  const dirs = ffmpegDirs(ffmpegDir);
  if (!await fs.pathExists(dirs.staged)) return false;
  await fs.remove(dirs.old).catch(() => undefined);
  const hadCurrent = await fs.pathExists(dirs.dir);
  if (hadCurrent) {
    try {
      await rename(dirs.dir, dirs.old);
    } catch (error) {
      if (isBusyError(error)) {
        logger.dependency(`FFmpeg is in use; the new build is staged and replaces it at the next launch (${(error as Error).message})`);
        return false;
      }
      throw error;
    }
  }
  try {
    await rename(dirs.staged, dirs.dir);
  } catch (error) {
    if (hadCurrent) await rename(dirs.old, dirs.dir).catch(() => undefined);
    throw error;
  }
  await fs.remove(dirs.old).catch(removeError => {
    logger.warn(`Could not remove the replaced FFmpeg at ${dirs.old} (removed at the next update):`, removeError);
  });
  return true;
}

/**
 * Manages FFmpeg and ffprobe: a pinned build (ffmpegBuild.ts) downloaded into
 * data/ffmpeg on Windows and Linux. On Linux, until that build is in place
 * (offline, or an architecture with none pinned), the distribution's ffmpeg
 * on PATH stands in.
 */
export class FFmpegManager {
  private static get FFMPEG_DIR(): string { return PATHS.FFMPEG_DIR; }
  private static get FFMPEG_EXE(): string { return PATHS.FFMPEG; }
  private static get FFPROBE_EXE(): string { return PATHS.FFPROBE; }
  private static installInFlight: Promise<void> | null = null;
  private static updateInFlight: Promise<FfmpegUpdateResult> | null = null;

  /** What to tell someone whose FFmpeg is missing. */
  static getMissingMessage(platform: NodeJS.Platform = HOST): string {
    return ffmpegAssetFor(hostPlatform(platform))
      ? 'FFmpeg is missing. Repair it using Start Setup in Settings.'
      : FFmpegManager.getHostPrerequisiteMessage();
  }

  /** For a machine with no pinned build (Linux on ARM): the distribution's FFmpeg is needed. */
  static getHostPrerequisiteMessage(): string {
    return 'Vapourkit has no FFmpeg download for this machine. Install ffmpeg and ffprobe with your distribution package manager (for example: apt install ffmpeg, dnf install ffmpeg, or pacman -S ffmpeg), then restart Vapourkit.';
  }

  private static resolve(managed: string, command: 'ffmpeg' | 'ffprobe', platform: Platform = HOST): string | null {
    if (fs.existsSync(managed)) return managed;
    return ffmpegFallsBackToPath(platform) ? command : null;
  }

  /**
   * The ffmpeg to run: the installed build, else on Linux the one on PATH.
   * Null on Windows when none is installed.
   */
  static getFFmpegPath(): string | null {
    return FFmpegManager.resolve(FFmpegManager.FFMPEG_EXE, 'ffmpeg');
  }

  /** The ffprobe to run, found as getFFmpegPath finds ffmpeg. */
  static getFFprobePath(): string | null {
    return FFmpegManager.resolve(FFmpegManager.FFPROBE_EXE, 'ffprobe');
  }

  /** Whether some FFmpeg can run renders: the installed build, or on Linux the distribution's. */
  static async isInstalled(): Promise<boolean> {
    if (await fs.pathExists(FFmpegManager.FFMPEG_EXE) && await fs.pathExists(FFmpegManager.FFPROBE_EXE)) return true;
    if (!ffmpegFallsBackToPath(HOST)) return false;
    const [ffmpeg, ffprobe] = await Promise.all([
      isCommandAvailable('ffmpeg', ['-version']),
      isCommandAvailable('ffprobe', ['-version']),
    ]);
    return ffmpeg && ffprobe;
  }

  /**
   * Whether the pinned build is the one installed. False for the gyan.dev
   * build earlier versions installed on Windows, for the distribution's
   * FFmpeg on Linux, and for an earlier pin. Always true where no build is
   * pinned: there is nothing to update to.
   */
  static async isCurrent(ffmpegDir: string = FFmpegManager.FFMPEG_DIR): Promise<boolean> {
    if (!ffmpegAssetFor(HOST)) return true;
    const marker = await fs.readFile(path.join(ffmpegDir, FFMPEG_MARKER), 'utf8').catch(() => '');
    return marker.trim() === FFMPEG_BUILD.id
      && await fs.pathExists(path.join(ffmpegDir, 'bin', exe(HOST, 'ffmpeg')))
      && await fs.pathExists(path.join(ffmpegDir, 'bin', exe(HOST, 'ffprobe')));
  }

  /**
   * A staged build left by an update that found FFmpeg in use, put in place.
   * Run at launch before anything starts FFmpeg.
   */
  static async applyStagedUpdate(): Promise<boolean> {
    const { staged } = ffmpegDirs(FFmpegManager.FFMPEG_DIR);
    if (!await fs.pathExists(staged)) return false;
    if (!await FFmpegManager.isCurrent(staged)) {
      // Staged by another pin, or incomplete: not worth swapping in.
      await fs.remove(staged).catch(() => undefined);
      return false;
    }
    try {
      const swapped = await swapInStagedBuild(FFmpegManager.FFMPEG_DIR);
      if (swapped) logger.dependency(`FFmpeg updated to ${FFMPEG_BUILD.version} (staged at the last launch)`);
      return swapped;
    } catch (error) {
      logger.error('Could not put the staged FFmpeg build in place:', error);
      return false;
    }
  }

  /**
   * At launch: replaces an FFmpeg that is not the pinned build (an update
   * from a version that used gyan.dev's, or Linux's distribution FFmpeg).
   * Never throws: offline, or with the download failing, the FFmpeg already
   * there keeps working and the update is tried again at the next launch.
   */
  static ensureCurrent(onProgress?: (message: string, progress: number) => void): Promise<FfmpegUpdateResult> {
    FFmpegManager.updateInFlight ??= (async (): Promise<FfmpegUpdateResult> => {
      if (await FFmpegManager.isCurrent()) return 'current';
      try {
        await FFmpegManager.install(onProgress);
        return await FFmpegManager.isCurrent() ? 'updated' : 'staged';
      } catch (error) {
        logger.warn(`FFmpeg update to ${FFMPEG_BUILD.version} failed; keeping the FFmpeg already installed (retried at the next launch):`, error);
        return 'unavailable';
      }
    })().finally(() => { FFmpegManager.updateInFlight = null; });
    return FFmpegManager.updateInFlight;
  }

  /**
   * Downloads, checks and unpacks the pinned build, then puts it in place of
   * whatever is in data/ffmpeg. One at a time: setup and the launch update
   * share a run.
   */
  static install(onProgress?: (message: string, progress: number) => void): Promise<void> {
    FFmpegManager.installInFlight ??= FFmpegManager.runInstall(onProgress)
      .finally(() => { FFmpegManager.installInFlight = null; });
    return FFmpegManager.installInFlight;
  }

  private static async runInstall(onProgress?: (message: string, progress: number) => void): Promise<void> {
    const asset = ffmpegAssetFor(HOST);
    if (!asset) throw new Error(FFmpegManager.getHostPrerequisiteMessage());

    if (await FFmpegManager.isCurrent()) {
      logger.dependency('FFmpeg already installed');
      onProgress?.('FFmpeg already installed', 100);
      return;
    }

    logger.dependency(`Installing FFmpeg ${FFMPEG_BUILD.version} (${FFMPEG_BUILD.svtAv1}) from ${FFMPEG_BUILD.repository}`);
    const archivePath = path.join(PATHS.APP_DATA, 'temp', asset.name);
    const extractPath = path.join(PATHS.APP_DATA, 'temp', 'ffmpeg-extract');
    const dirs = ffmpegDirs(FFmpegManager.FFMPEG_DIR);

    try {
      await FFmpegManager.removeStaleExtractions();
      await FFmpegManager.download(asset, archivePath, onProgress);

      logger.dependency('Download completed and verified, extracting...');
      onProgress?.('Extracting FFmpeg...', 80);
      // Extracted into a folder of its own, emptied first, so nothing an
      // interrupted run left behind can be mistaken for the new build.
      await fs.remove(extractPath);
      const unpackPath = asset.flat ? path.join(extractPath, 'build', 'bin') : extractPath;
      await fs.ensureDir(unpackPath);
      await FFmpegManager.extract(asset, archivePath, unpackPath);

      // The archive holds one versioned folder (ffmpeg-<version>-<target>-gpl-shared-<branch>);
      // it is recognised by what it contains rather than by its name.
      let extracted: string | null = null;
      for (const entry of await fs.readdir(extractPath)) {
        const candidate = path.join(extractPath, entry);
        if (await fs.pathExists(path.join(candidate, 'bin', exe(HOST, 'ffmpeg')))) {
          extracted = candidate;
          break;
        }
      }
      if (!extracted) throw new Error('Could not find the ffmpeg folder in the extracted archive');

      onProgress?.('Checking FFmpeg...', 90);
      FFmpegManager.verifyRuns(path.join(extracted, 'bin', exe(HOST, 'ffmpeg')));
      await fs.writeFile(path.join(extracted, FFMPEG_MARKER), `${FFMPEG_BUILD.id}\n`);

      await fs.remove(dirs.staged);
      await fs.move(extracted, dirs.staged);
      if (await swapInStagedBuild(FFmpegManager.FFMPEG_DIR)) {
        onProgress?.('FFmpeg installed successfully', 100);
        logger.dependency(`FFmpeg installation completed: ${FFmpegManager.FFMPEG_EXE}`);
      } else {
        onProgress?.('FFmpeg is in use; the new build replaces it at the next launch', 100);
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.error('Failed to install FFmpeg:', errorMsg);
      throw new Error(`FFmpeg installation failed: ${errorMsg}`);
    } finally {
      await fs.remove(archivePath).catch(() => undefined);
      await fs.remove(extractPath).catch(() => undefined);
    }
  }

  /** The archive, from the first of its URLs that serves it with the right checksum. */
  private static async download(asset: FfmpegAsset, archivePath: string, onProgress?: (message: string, progress: number) => void): Promise<void> {
    let lastError: unknown = null;
    for (const url of asset.urls) {
      try {
        onProgress?.('Downloading FFmpeg...', 0);
        await downloadToFile(url, archivePath, {
          label: 'FFmpeg',
          expectedSha256: asset.sha256,
          minBytes: 10 * 1024 * 1024,
          onProgress: ({ received, total }) => {
            const percent = Math.round((received * 100) / (total ?? asset.bytes));
            onProgress?.(`Downloading FFmpeg... ${Math.min(100, percent)}%`, Math.min(100, percent) * 0.8);
          },
        });
        return;
      } catch (error) {
        lastError = error;
        logger.warn(`FFmpeg download from ${url} failed:`, error);
      }
    }
    throw lastError ?? new Error('No download address for FFmpeg');
  }

  private static async extract(asset: FfmpegAsset, archivePath: string, extractPath: string): Promise<void> {
    if (asset.kind === 'tar.xz') {
      // tar keeps the .so symlinks the shared build relies on; 7-Zip's entry
      // check refuses symlinks, and the checksum already vouches for the archive.
      await runCommand('tar', ['-xJf', archivePath, '-C', extractPath, '--no-same-owner'], extractPath, undefined, {
        step: 'Unpacking FFmpeg',
      });
      return;
    }
    const { extract7z } = await import('./archive');
    // The download settles only after its file handle is closed; what
    // remains is a scanner briefly holding the fresh archive, which shows
    // up as a sharing violation and clears within a second or two.
    await extract7z(archivePath, extractPath, {
      attempts: 3,
      retryDelayMs: 1500,
      onLockedRetry: (attempt, attempts) => {
        logger.dependency(`FFmpeg archive in use during extraction (attempt ${attempt}/${attempts}), retrying...`);
      },
    });
  }

  /** The unpacked ffmpeg starts (its libraries load on this system). Throws when not. */
  private static verifyRuns(ffmpegExe: string): void {
    const run = spawnSync(ffmpegExe, ['-hide_banner', '-version'], { encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (run.status !== 0) {
      throw new Error(`The downloaded ffmpeg does not run on this system: ${(run.stderr || run.error?.message || `exit code ${run.status}`).trim()}`);
    }
  }

  /**
   * Earlier versions extracted straight into data\, so an interrupted
   * install left a versioned ffmpeg-*_build folder there that nothing ever
   * removed (and that a later install could mistake for its own). Only
   * folders of that shape are touched; data\ffmpeg itself never matches.
   */
  private static async removeStaleExtractions(): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.readdir(PATHS.APP_DATA, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith('ffmpeg-') && entry.name.endsWith('_build')) {
        logger.dependency(`Removing leftover ffmpeg extraction ${entry.name}`);
        await fs.remove(path.join(PATHS.APP_DATA, entry.name)).catch(error => {
          logger.warn(`Could not remove leftover ${entry.name}:`, error);
        });
      }
    }
    // The gyan.dev archive earlier versions downloaded beside data\ffmpeg.
    await fs.remove(path.join(PATHS.APP_DATA, 'ffmpeg-git-full.7z')).catch(() => undefined);
  }

  /** Removes the installed FFmpeg (on Linux, the distribution's then stands in). */
  static async uninstall(): Promise<void> {
    logger.dependency('Uninstalling ffmpeg');
    const dirs = ffmpegDirs(FFmpegManager.FFMPEG_DIR);
    for (const dir of [dirs.dir, dirs.staged, dirs.old]) {
      if (await fs.pathExists(dir)) await fs.remove(dir);
    }
    logger.dependency('FFmpeg uninstalled');
  }
}
