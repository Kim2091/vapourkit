// The stage picture for frame N (ffmpeg, seeked by frameSeekTimeFor) must be
// the frame VapourSynth's BestSource, and so every render, takes as frame N.
//
// Needs real ffmpeg on PATH and a Vapourkit data folder with BestSource:
//   VK_MEDIA_TESTS=1 VK_TEST_DATA_DIR=/path/to/data npx vitest run -c vitest.config.electron.ts electron/frameSeek.integration.test.ts
// The data folder is only read; the clips, their indexes and timecodes go to a temp folder.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createPaths } from './platform/paths';

const DATA_DIR = process.env.VK_TEST_DATA_DIR ?? '';
const enabled = process.env.VK_MEDIA_TESTS === '1' && DATA_DIR !== '';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '', getPath: () => '' } }));
vi.mock('./logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(), upscale: vi.fn() },
}));
vi.mock('./constants', () => ({
  PATHS: createPaths(process.platform === 'win32' ? 'win32' : 'linux', process.env.VK_TEST_DATA_DIR ?? '/nonexistent', {
    linuxSitePackages: vs => {
      const lib = join(vs, 'lib');
      const python = (() => { try { return readdirSync(lib).find(name => /^python3\.\d+$/.test(name)); } catch { return undefined; } })();
      return join(lib, python ?? 'python3', 'site-packages');
    },
  }),
}));
vi.mock('./utils', () => ({ setupVSEnvironment: () => ({ ...process.env }) }));
vi.mock('./ffmpegManager', () => ({ FFmpegManager: { getFFmpegPath: () => 'ffmpeg', getFFprobePath: () => 'ffprobe' } }));

import { PATHS } from './constants';
import { frameSeekTimeFor, getVideoFrameCount } from './videoUtils';

// Each frame carries its own number as 18 bits, a black or white 8x16 block per bit.
const WIDTH = 144;
const HEIGHT = 16;
const PATTERN = `format=yuv420p,geq=lum='if(gt(bitand(N\\,pow(2\\,floor(X/8)))\\,0)\\,235\\,16)':cb=128:cr=128`;

function decode(luma: Buffer): number {
  let n = 0;
  for (let bit = 0; bit < WIDTH / 8; bit++) {
    if (luma[8 * WIDTH + 8 * bit + 4] > 128) n |= 1 << bit;
  }
  return n;
}

function make(file: string, args: string[]): void {
  const made = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args, file], { encoding: 'utf8', timeout: 110_000 });
  expect(made.status, made.stderr).toBe(0);
}

/** Frame `n` as BestSource decodes it. */
function vapoursynthFrame(script: string, n: number): number {
  const out = spawnSync(PATHS.VSPIPE, ['-s', String(n), '-e', String(n), script, '-'], { maxBuffer: 1 << 20, timeout: 60_000 });
  expect(out.status, out.stderr?.toString()).toBe(0);
  return decode(out.stdout.subarray(0, WIDTH * HEIGHT));
}

/** The first frame ffmpeg decodes after an input seek, as the stage gets it. */
function ffmpegFrame(file: string, seconds: number): number {
  const out = spawnSync('ffmpeg', ['-v', 'error', '-ss', seconds.toFixed(6), '-i', file, '-map', '0:v:0',
    '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { maxBuffer: 1 << 20, timeout: 60_000 });
  expect(out.status, out.stderr?.toString()).toBe(0);
  return decode(out.stdout);
}

describe.skipIf(!enabled)('the stage picture for a frame number', () => {
  let dir = '';
  const clips: Record<string, { file: string; script: string; frames: number; shownFps: number }> = {};

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vk-frame-seek-'));
    const add = (name: string, shownFps: number, args: string[]) => {
      const file = join(dir, name);
      make(file, args);
      const script = join(dir, name + '.vpy');
      writeFileSync(script, `import vapoursynth as vs\nvs.core.bs.VideoSource(source=${JSON.stringify(file)}, cachemode=3).set_output()\n`);
      clips[name] = { file, script, frames: 0, shownFps: shownFps };
    };
    // 20 minutes of 24000/1001 with B-frames: the old seek (frame / 23.98) is 4 frames out by the end.
    add('cfr.mkv', 23.98, ['-f', 'lavfi', '-i', `color=black:s=${WIDTH}x${HEIGHT}:r=24000/1001:d=1200`, '-vf', PATTERN,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-bf', '3', '-g', '240']);
    add('cfr.mp4', 23.98, ['-i', join(dir, 'cfr.mkv'), '-c', 'copy']);
    // A variable rate (33, 50 and 46 ms frames, irregularly) whose video starts 1.25 s into the file.
    add('vfr.mkv', 25.37, ['-f', 'lavfi', '-i', `color=black:s=${WIDTH}x${HEIGHT}:r=60:d=200`, '-vf',
      `${PATTERN},setpts='(N/30+floor(N/3)/60+floor(N/11)*0.013)/TB'`, '-fps_mode', 'vfr',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-bf', '3', '-g', '120', '-output_ts_offset', '1.25']);
  }, 120_000);

  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it.each(['cfr.mkv', 'cfr.mp4', 'vfr.mkv'])('is the frame VapourSynth returns for that number (%s)', async name => {
    const clip = clips[name];
    const frames = await getVideoFrameCount(clip.file);
    expect(frames).toBeGreaterThan(1000);
    const n = frames!;
    const picks = [0, 1, 2, 3, 47, 241, 1001, Math.floor(n / 3), Math.floor(n / 2), n - 241, n - 24, n - 3, n - 2, n - 1];
    for (const frame of picks) {
      const truth = vapoursynthFrame(clip.script, frame);
      expect(truth).toBe(frame);
      const shown = ffmpegFrame(clip.file, await frameSeekTimeFor(clip.file, frame, clip.shownFps));
      expect(shown, `${name} frame ${frame}`).toBe(truth);
    }
    // The seek before this fix, for contrast: off by frames near the end.
    expect(ffmpegFrame(clip.file, (n - 1) / clip.shownFps)).not.toBe(n - 1);
  }, 300_000);
});
