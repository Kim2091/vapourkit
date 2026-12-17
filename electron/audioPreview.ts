// electron/audioPreview.ts
//
// The sound the preview plays along with the picture.
//
// The preview's frames come from VapourSynth, which has no audio, and the
// browser cannot play most of what videos carry (AC-3, DTS, TrueHD, or AAC in
// Matroska). So the first audio track is copied once, in the background, to a
// small Opus file the browser plays, kept by video in data/cache/audio. The
// renderer plays it through the video: scheme, which serves only files the
// main process authorised, and keeps it in step with the picture
// (src/hooks/usePreviewAudio.ts).

import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import { logger } from './logger';
import { authorizePath } from './pathSecurity';
import { videoKey } from './scrubCache';
import { videoUrlFor } from './videoProtocol';

export interface PreviewAudio {
  /** A video: URL of the Opus file. */
  url: string;
  /**
   * Where the audio starts on the picture's clock, in seconds: the audio
   * stream's start time less the video stream's. Positive when the sound
   * starts after the first frame.
   */
  offset: number;
}

/** ffmpeg arguments for the preview copy of the first audio track. */
export function previewAudioArgs(videoPath: string, out: string): string[] {
  return [
    '-v', 'error', '-nostdin', '-y',
    '-i', videoPath,
    '-map', '0:a:0', '-vn', '-sn', '-dn',
    // Stereo is enough to hear a preview, and every browser plays it.
    '-ac', '2', '-c:a', 'libopus', '-b:a', '128k',
    '-f', 'webm', out,
  ];
}

/** ffprobe arguments for the start times of the first video and audio streams. */
export function startTimeArgs(videoPath: string): string[] {
  return ['-v', 'error', '-show_entries', 'stream=codec_type,start_time', '-of', 'json', videoPath];
}

/** The audio's start on the picture's clock, from ffprobe's JSON; 0 when unknown. */
export function audioOffset(probeJson: string): number {
  try {
    const streams = (JSON.parse(probeJson).streams ?? []) as { codec_type?: string; start_time?: string }[];
    const start = (type: string) => Number(streams.find(stream => stream.codec_type === type)?.start_time);
    const offset = start('audio') - start('video');
    return Number.isFinite(offset) ? offset : 0;
  } catch {
    return 0;
  }
}

function run(command: string, args: string[], onSpawn?: (proc: ChildProcess) => void): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const proc = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    onSpawn?.(proc);
    let stdout = '';
    let stderr = '';
    proc.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    proc.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000); });
    proc.on('close', code => resolve({ code, stdout, stderr }));
    proc.on('error', error => resolve({ code: -1, stdout, stderr: error.message }));
  });
}

export class PreviewAudioCache {
  private running: { key: string; proc: ChildProcess | null; result: Promise<PreviewAudio | null> } | null = null;

  constructor(
    private readonly folder: () => string,
    private readonly ffmpegPath: () => string | null,
    private readonly ffprobePath: () => string | null,
  ) {}

  /**
   * The preview audio of `videoPath`, made now if it was not made before.
   * Null when the video has no audio or it could not be copied. One video
   * at a time: asking for another stops the copy in progress.
   */
  async prepare(videoPath: string): Promise<PreviewAudio | null> {
    const key = await videoKey(videoPath);
    if (this.running?.key === key) return this.running.result;
    this.stop();
    const entry: { key: string; proc: ChildProcess | null; result: Promise<PreviewAudio | null> } = { key, proc: null, result: Promise.resolve(null) };
    entry.result = this.make(videoPath, key, proc => { entry.proc = proc; });
    this.running = entry;
    return entry.result;
  }

  stop(): void {
    this.running?.proc?.kill('SIGKILL');
    this.running = null;
  }

  private async make(videoPath: string, key: string, onSpawn: (proc: ChildProcess) => void): Promise<PreviewAudio | null> {
    const ffmpeg = this.ffmpegPath();
    const ffprobe = this.ffprobePath();
    if (!ffmpeg || !ffprobe) return null;
    const folder = this.folder();
    await fs.ensureDir(folder);
    const file = path.join(folder, `${key}.webm`);
    const probe = await run(ffprobe, startTimeArgs(videoPath));
    if (!/"codec_type":\s*"audio"/.test(probe.stdout)) return null;
    const offset = audioOffset(probe.stdout);

    if (!await fs.pathExists(file)) {
      await this.trim(folder);
      const part = `${file}.part`;
      const result = await run(ffmpeg, previewAudioArgs(videoPath, part), proc => {
        onSpawn(proc);
        try { if (proc.pid) os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed here */ }
      });
      if (result.code !== 0) {
        await fs.remove(part).catch(() => {});
        if (result.code !== null) logger.info(`Preview audio could not be made (ffmpeg ${result.code}): ${result.stderr.trim().split('\n').pop() ?? ''}`);
        return null;
      }
      await fs.move(part, file, { overwrite: true });
      logger.info(`Preview audio ready for ${path.basename(videoPath)}`);
    } else {
      const now = new Date();
      await fs.utimes(file, now, now).catch(() => {});
    }
    authorizePath('video-playback', file);
    return { url: videoUrlFor(file, key), offset };
  }

  /** Keeps the folder under 1 GB, least recently used first. */
  private async trim(folder: string): Promise<void> {
    const names = await fs.readdir(folder).catch(() => [] as string[]);
    const files = (await Promise.all(names.filter(name => name.endsWith('.webm')).map(async name => {
      const file = path.join(folder, name);
      const stat = await fs.stat(file).catch(() => null);
      return stat ? { file, size: stat.size, used: stat.mtimeMs } : null;
    }))).filter((file): file is { file: string; size: number; used: number } => file !== null);
    let total = files.reduce((sum, file) => sum + file.size, 0);
    for (const file of files.sort((a, b) => a.used - b.used)) {
      if (total <= 0.75 * 1024 ** 3) break;
      await fs.remove(file.file).catch(() => {});
      total -= file.size;
    }
  }
}
