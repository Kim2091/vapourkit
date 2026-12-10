import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => 'C:/vapourkit',
    getPath: () => 'C:/vapourkit',
  },
}));

vi.mock('./logger', () => ({
  logger: { dependency: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { FFMPEG_MARKER, FFmpegManager, ffmpegDirs, swapInStagedBuild } from './ffmpegManager';
import { FFMPEG_BUILD, ffmpegAssetFor } from './ffmpegBuild';
import { HOST } from './platform/host';
import { exe } from './platform/types';

describe('the pinned FFmpeg build', () => {
  it('pins one dated release with a checksum for Windows and Linux x64', () => {
    for (const asset of [ffmpegAssetFor('win32', 'x64'), ffmpegAssetFor('linux', 'x64')]) {
      expect(asset).not.toBeNull();
      expect(asset!.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(asset!.name).toContain(FFMPEG_BUILD.version);
      expect(asset!.name).toContain('gpl-shared');
      expect(asset!.urls.length).toBeGreaterThan(0);
      for (const url of asset!.urls) {
        expect(url).toContain(`/releases/download/${FFMPEG_BUILD.release}/`);
        expect(url).not.toMatch(/\/latest\/|-latest-/);
      }
    }
    expect(FFMPEG_BUILD.release).toMatch(/^autobuild-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}$/);
  });

  it('gives Windows the zip and Linux the tarball', () => {
    expect(ffmpegAssetFor('win32', 'x64')!.kind).toBe('zip');
    expect(ffmpegAssetFor('win32', 'x64')!.name).toMatch(/-win64-gpl-shared-[\d.]+\.zip$/);
    expect(ffmpegAssetFor('linux', 'x64')!.kind).toBe('tar.xz');
    expect(ffmpegAssetFor('linux', 'x64')!.name).toMatch(/-linux64-gpl-shared-[\d.]+\.tar\.xz$/);
  });

  it('runs the x64 Windows build on Windows on ARM, and has none for Linux on ARM', () => {
    expect(ffmpegAssetFor('win32', 'arm64')).toEqual(ffmpegAssetFor('win32', 'x64'));
    expect(ffmpegAssetFor('linux', 'arm64')).toBeNull();
  });
});

describe('FFmpeg messages', () => {
  it('sends a machine with a pinned build to Start Setup', () => {
    expect(FFmpegManager.getMissingMessage('win32')).toBe('FFmpeg is missing. Repair it using Start Setup in Settings.');
    if (process.arch === 'x64') {
      expect(FFmpegManager.getMissingMessage('linux')).toBe('FFmpeg is missing. Repair it using Start Setup in Settings.');
    }
  });

  it('explains the distribution prerequisite where no build is pinned', () => {
    const message = FFmpegManager.getHostPrerequisiteMessage();
    expect(message).toContain('no FFmpeg download for this machine');
    expect(message).toContain('apt install ffmpeg');
    expect(message).toContain('dnf install ffmpeg');
    expect(message).toContain('pacman -S ffmpeg');
  });
});

describe('installed FFmpeg', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-ffmpeg-'));
  });

  afterEach(async () => {
    await fs.remove(root);
  });

  async function fakeBuild(dir: string, marker: string | null): Promise<void> {
    await fs.ensureDir(path.join(dir, 'bin'));
    await fs.writeFile(path.join(dir, 'bin', exe(HOST, 'ffmpeg')), 'ffmpeg');
    await fs.writeFile(path.join(dir, 'bin', exe(HOST, 'ffprobe')), 'ffprobe');
    if (marker !== null) await fs.writeFile(path.join(dir, FFMPEG_MARKER), `${marker}\n`);
  }

  it('counts as current only with the pinned build marker and both executables', async () => {
    const dir = path.join(root, 'ffmpeg');
    expect(await FFmpegManager.isCurrent(dir)).toBe(false);

    // The gyan.dev build an earlier version installed: no marker.
    await fakeBuild(dir, null);
    expect(await FFmpegManager.isCurrent(dir)).toBe(false);

    await fs.writeFile(path.join(dir, FFMPEG_MARKER), 'nekotrix-svt-av1-essential/autobuild-2026-01-01-00-00/n8.0\n');
    expect(await FFmpegManager.isCurrent(dir)).toBe(false);

    await fs.writeFile(path.join(dir, FFMPEG_MARKER), `${FFMPEG_BUILD.id}\n`);
    expect(await FFmpegManager.isCurrent(dir)).toBe(true);

    await fs.remove(path.join(dir, 'bin', exe(HOST, 'ffprobe')));
    expect(await FFmpegManager.isCurrent(dir)).toBe(false);
  });

  it('swaps a staged build in place of the old one and removes the old one', async () => {
    const dirs = ffmpegDirs(path.join(root, 'ffmpeg'));
    await fakeBuild(dirs.dir, null);
    await fs.writeFile(path.join(dirs.dir, 'old.txt'), 'gyan');
    await fakeBuild(dirs.staged, FFMPEG_BUILD.id);

    expect(await swapInStagedBuild(dirs.dir)).toBe(true);
    expect(await FFmpegManager.isCurrent(dirs.dir)).toBe(true);
    expect(await fs.pathExists(path.join(dirs.dir, 'old.txt'))).toBe(false);
    expect(await fs.pathExists(dirs.staged)).toBe(false);
    expect(await fs.pathExists(dirs.old)).toBe(false);
  });

  it('installs a staged build where there was none', async () => {
    const dirs = ffmpegDirs(path.join(root, 'ffmpeg'));
    await fakeBuild(dirs.staged, FFMPEG_BUILD.id);
    expect(await swapInStagedBuild(dirs.dir)).toBe(true);
    expect(await FFmpegManager.isCurrent(dirs.dir)).toBe(true);
  });

  it('keeps the old build and the staged one when the old one is in use', async () => {
    const dirs = ffmpegDirs(path.join(root, 'ffmpeg'));
    await fakeBuild(dirs.dir, null);
    await fakeBuild(dirs.staged, FFMPEG_BUILD.id);
    const busy = Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' });
    const rename = vi.fn(async () => { throw busy; });

    expect(await swapInStagedBuild(dirs.dir, rename)).toBe(false);
    expect(await fs.pathExists(path.join(dirs.dir, 'bin', exe(HOST, 'ffmpeg')))).toBe(true);
    expect(await FFmpegManager.isCurrent(dirs.dir)).toBe(false);
    expect(await FFmpegManager.isCurrent(dirs.staged)).toBe(true);
  });

  it('puts the old build back when the staged one cannot be moved in', async () => {
    const dirs = ffmpegDirs(path.join(root, 'ffmpeg'));
    await fakeBuild(dirs.dir, null);
    await fakeBuild(dirs.staged, FFMPEG_BUILD.id);
    let calls = 0;
    const rename = async (from: string, to: string) => {
      calls++;
      if (calls === 2) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      await fs.rename(from, to);
    };

    await expect(swapInStagedBuild(dirs.dir, rename)).rejects.toThrow('EIO');
    expect(await fs.pathExists(path.join(dirs.dir, 'bin', exe(HOST, 'ffmpeg')))).toBe(true);
    expect(await fs.pathExists(dirs.old)).toBe(false);
  });

  it('does nothing without a staged build', async () => {
    const dirs = ffmpegDirs(path.join(root, 'ffmpeg'));
    await fakeBuild(dirs.dir, null);
    expect(await swapInStagedBuild(dirs.dir)).toBe(false);
    expect(await fs.pathExists(path.join(dirs.dir, 'bin', exe(HOST, 'ffmpeg')))).toBe(true);
  });
});
