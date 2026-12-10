// electron/filterScript.ts
//
// A filter graph handed to ffmpeg as a file. A timeline's graph grows with
// every stretch of the edit; on the command line it passed Windows'
// 32,767-character limit (spawn ENAMETOOLONG) at about 90 clips with audio.
// The file sits beside the script and goes with it (cleanupScript), and
// ffmpeg, which runs in the script's folder, is handed its bare name.

import * as path from 'path';
import * as fs from 'fs-extra';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { FilterScriptOption } from './ffmpegPipeArgs';

/** Where a run's filter graph is written, beside its script. */
export function filterScriptPathFor(scriptPath: string): string {
  return path.join(path.dirname(scriptPath), `${path.basename(scriptPath)}.graph.txt`);
}

/** Runs ffmpeg with these arguments; resolves when it exits 0. */
export type FFmpegRunner = (ffmpeg: string, args: string[], cwd: string) => Promise<unknown>;

const runFFmpeg: FFmpegRunner = (ffmpeg, args, cwd) =>
  promisify(execFile)(ffmpeg, args, { cwd, timeout: 30_000, windowsHide: true });

const known = new Map<string, FilterScriptOption>();

/**
 * Which option reads a graph from a file on this ffmpeg, found by running a
 * one-line graph through each: `-/filter_complex` (7.0 on) first, then
 * `-filter_complex_script` (up to 7.x; 8.0 removed it). Linux runs the
 * distribution's ffmpeg, which can be either. An answer is kept per ffmpeg;
 * when neither works the newer is returned, uncached, and the run reports
 * ffmpeg's own error.
 */
export async function filterScriptOption(
  ffmpeg: string,
  scriptPath: string,
  run: FFmpegRunner = runFFmpeg,
): Promise<FilterScriptOption> {
  const cached = known.get(ffmpeg);
  if (cached) return cached;
  const dir = path.dirname(scriptPath);
  const probe = `${path.basename(scriptPath)}.graph-probe.txt`;
  await fs.writeFile(path.join(dir, probe), 'anullsrc=r=8000:cl=mono,atrim=end_sample=8[vkprobe]', 'utf-8');
  try {
    for (const option of ['-/filter_complex', '-filter_complex_script'] as const) {
      const ok = await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', option, probe, '-map', '[vkprobe]', '-f', 'null', '-'], dir)
        .then(() => true, () => false);
      if (ok) {
        known.set(ffmpeg, option);
        return option;
      }
    }
    return '-/filter_complex';
  } finally {
    await fs.remove(path.join(dir, probe)).catch(() => undefined);
  }
}

/** Forgets what filterScriptOption found (tests). */
export function resetFilterScriptOption(): void {
  known.clear();
}
