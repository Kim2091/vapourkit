// electron/scrubCache.ts
//
// Small pictures of a whole video, for the frames shown while the scrubber is
// dragged.
//
// A jump to a random frame decodes forward from the keyframe before it: 100
// to 400 ms for 1080p and 4K, more through a chain of models. A drag asks for
// a new frame on every mouse move, so it showed a handful of frames a second.
// This cache is made once per video, in the background, by one ffmpeg pass
// that writes small JPEGs (360 lines high) one after another into a file;
// reading one back is a file read of a few milliseconds. The exact frame is
// still decoded when the drag stops, so what stays on screen is never a
// cached picture.
//
// Every frame is kept for clips up to MAX_PICTURES frames; longer videos keep
// evenly spaced frames, which is still finer than a scrubber can point at
// (a 1500-pixel scrubber over an hour is 2.4 seconds per pixel).

import { spawn, type ChildProcess } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import { logger } from './logger';

/** Most pictures kept per video. */
export const MAX_PICTURES = 8000;
/** Height of a picture; smaller sources keep their own. */
export const PICTURE_HEIGHT = 360;
/** Total size of the cache folder before the oldest videos' pictures go. */
export const CACHE_LIMIT_BYTES = 1024 ** 3;

/** Which frames are kept: every `step`-th, from frame 0. */
export function pictureStep(frameCount: number): number {
  return frameCount > MAX_PICTURES ? Math.ceil(frameCount / MAX_PICTURES) : 1;
}

/** The ffmpeg arguments for the pictures of `videoPath`, written to stdout. */
export function scrubCacheArgs(videoPath: string, step: number): string[] {
  const filters = [
    ...(step > 1 ? [`select='not(mod(n\\,${step}))'`] : []),
    // JPEG is full range BT.601, which is how the browser decodes it.
    `scale=-2:'min(ih,${PICTURE_HEIGHT})':flags=bilinear:out_color_matrix=bt601:out_range=full`,
  ];
  return [
    '-v', 'error', '-nostdin',
    '-i', videoPath,
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', filters.join(','),
    '-fps_mode', 'passthrough',
    '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '5', '-pix_fmt', 'yuvj420p',
    'pipe:1',
  ];
}

/**
 * Cuts a stream of concatenated JPEGs into pictures.
 *
 * A JPEG ends at its EOI marker, FF D9. That pair cannot occur inside the
 * compressed data, where every FF byte is followed by 00 or a restart
 * marker, so scanning for it is enough.
 */
export class JpegSplitter {
  /** Bytes of the unfinished picture seen so far. */
  private pending = 0;
  /** The last chunk ended on an FF that may start the end marker. */
  private endedOnFF = false;

  /**
   * Feeds a chunk; returns each picture finished in it, as its length in
   * bytes. The caller writes the bytes themselves as they come.
   */
  push(chunk: Buffer): number[] {
    const done: number[] = [];
    let start = 0;
    if (this.endedOnFF && chunk.length > 0 && chunk[0] === 0xd9) {
      done.push(this.pending + 1);
      this.pending = 0;
      start = 1;
    }
    for (let i = start; i < chunk.length - 1; i++) {
      if (chunk[i] === 0xff && chunk[i + 1] === 0xd9) {
        done.push(this.pending + i + 2 - start);
        this.pending = 0;
        start = i + 2;
        i++;
      }
    }
    this.pending += chunk.length - start;
    this.endedOnFF = chunk.length > start && chunk[chunk.length - 1] === 0xff;
    return done;
  }
}

/** The picture kept nearest to frame `n`, or null when none is near enough yet. */
export function nearestPicture(n: number, step: number, count: number): number | null {
  if (count === 0 || n < 0) return null;
  const index = Math.round(n / step);
  if (index < count) return index;
  // Past what has been made so far: only the last one, and only if close.
  return n - (count - 1) * step <= step ? count - 1 : null;
}

interface Entry {
  key: string;
  videoPath: string;
  file: string;
  step: number;
  /** End offset of each picture written so far; picture i is [ends[i-1], ends[i]). */
  ends: number[];
  done: boolean;
  proc: ChildProcess | null;
}

/** Names a video by path, size and modification time, so an edited file is made again. */
export async function videoKey(videoPath: string): Promise<string> {
  const stat = await fs.stat(videoPath);
  return createHash('sha1').update(`${path.resolve(videoPath)}\n${stat.size}\n${stat.mtimeMs}`).digest('hex').slice(0, 20);
}

export class ScrubCache {
  private entry: Entry | null = null;

  constructor(
    private readonly folder: () => string,
    private readonly ffmpegPath: () => string | null,
    private readonly spawner: typeof spawn = spawn,
  ) {}

  /**
   * Starts making the pictures of `videoPath`, or reuses those made before.
   * Only one video at a time: asking for another stops the one being made.
   */
  async prepare(videoPath: string, frameCount: number): Promise<void> {
    const key = await videoKey(videoPath);
    if (this.entry?.key === key) return;
    this.stop();
    const folder = this.folder();
    await fs.ensureDir(folder);
    const step = pictureStep(frameCount);
    const file = path.join(folder, `${key}.mjpeg`);
    const index = `${file}.json`;
    const entry: Entry = { key, videoPath, file, step, ends: [], done: false, proc: null };
    this.entry = entry;

    // Made before and finished: its index says where each picture is.
    const saved = await fs.readJson(index).catch(() => null) as { step?: number; ends?: number[] } | null;
    if (saved?.step === step && Array.isArray(saved.ends) && await fs.pathExists(file)) {
      entry.ends = saved.ends;
      entry.done = true;
      const now = new Date();
      await fs.utimes(file, now, now).catch(() => {});
      return;
    }

    await this.trim(folder, file);
    const ffmpeg = this.ffmpegPath();
    if (!ffmpeg) return;
    const out = fs.createWriteStream(file);
    const splitter = new JpegSplitter();
    let written = 0;
    const proc = this.spawner(ffmpeg, scrubCacheArgs(videoPath, step), { stdio: ['ignore', 'pipe', 'pipe'] });
    entry.proc = proc;
    // Below the app and the preview: the pictures only matter once a drag starts.
    try { if (proc.pid) os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed here */ }
    let stderr = '';
    proc.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000); });
    proc.stdout?.on('data', (chunk: Buffer) => {
      out.write(chunk);
      for (const length of splitter.push(chunk)) {
        const previous = entry.ends.length ? entry.ends[entry.ends.length - 1] : 0;
        entry.ends.push(previous + length);
      }
      written += chunk.length;
    });
    proc.on('close', code => {
      out.end(() => {
        entry.proc = null;
        if (code === 0 && this.entry === entry) {
          entry.done = true;
          fs.writeJson(index, { step, ends: entry.ends }).catch(() => {});
          logger.info(`Scrub pictures ready: ${entry.ends.length} for ${path.basename(videoPath)} (${(written / 1e6).toFixed(0)} MB)`);
        } else if (code !== 0 && code !== null) {
          logger.info(`Scrub pictures stopped (ffmpeg ${code}): ${stderr.trim().split('\n').pop() ?? ''}`);
        }
      });
    });
    proc.on('error', error => logger.info(`Scrub pictures could not start: ${error.message}`));
  }

  /** The JPEG nearest to frame `n` of `videoPath`, if one has been made. */
  async picture(videoPath: string, n: number): Promise<{ data: Buffer; n: number } | null> {
    const entry = this.entry;
    if (!entry || path.resolve(entry.videoPath) !== path.resolve(videoPath)) return null;
    const index = nearestPicture(n, entry.step, entry.ends.length);
    if (index === null) return null;
    const start = index ? entry.ends[index - 1] : 0;
    const end = entry.ends[index];
    const handle = await fs.open(entry.file, 'r');
    try {
      const data = Buffer.alloc(end - start);
      await fs.read(handle, data, 0, data.length, start);
      return { data, n: index * entry.step };
    } finally {
      await fs.close(handle);
    }
  }

  /** Stops making pictures; what was made stays readable until the next video. */
  stop(): void {
    this.entry?.proc?.kill('SIGKILL');
    if (this.entry && !this.entry.done) {
      const { file } = this.entry;
      this.entry = null;
      // Unfinished pictures are not kept: the next open makes them again.
      setTimeout(() => { fs.remove(file).catch(() => {}); }, 500);
      return;
    }
    this.entry = null;
  }

  /** Removes the least recently used pictures until the folder fits the limit. */
  private async trim(folder: string, keep: string): Promise<void> {
    const names = await fs.readdir(folder).catch(() => [] as string[]);
    const files = (await Promise.all(names.filter(name => name.endsWith('.mjpeg')).map(async name => {
      const file = path.join(folder, name);
      const stat = await fs.stat(file).catch(() => null);
      return stat ? { file, size: stat.size, used: stat.mtimeMs } : null;
    }))).filter((file): file is { file: string; size: number; used: number } => file !== null && file.file !== keep);
    let total = files.reduce((sum, file) => sum + file.size, 0);
    for (const file of files.sort((a, b) => a.used - b.used)) {
      if (total <= CACHE_LIMIT_BYTES * 0.75) break;
      await fs.remove(file.file).catch(() => {});
      await fs.remove(`${file.file}.json`).catch(() => {});
      total -= file.size;
    }
  }
}
