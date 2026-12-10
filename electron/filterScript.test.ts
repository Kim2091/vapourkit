import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { filterScriptOption, filterScriptPathFor, resetFilterScriptOption, type FFmpegRunner } from './filterScript';

describe('the filter graph file', () => {
  let dir: string;
  let script: string;
  beforeEach(() => {
    resetFilterScriptOption();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-graph '));
    script = path.join(dir, 'VSR_1.vpy');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** An ffmpeg that knows only these options, and records what it was asked. */
  const ffmpegKnowing = (options: string[], calls: string[][]): FFmpegRunner => async (_ffmpeg, args, cwd) => {
    calls.push(args);
    // The probe graph is named bare, in the script's folder.
    expect(cwd).toBe(dir);
    expect(fs.existsSync(path.join(cwd, args[4]))).toBe(true);
    if (!options.includes(args[3])) throw new Error(`Unrecognized option '${args[3].slice(1)}'`);
  };

  it('is written beside the script, where cleanupScript finds it', () => {
    expect(filterScriptPathFor(script)).toBe(path.join(dir, 'VSR_1.vpy.graph.txt'));
  });

  it('is read with -/filter_complex on ffmpeg 7 and later', async () => {
    const calls: string[][] = [];
    expect(await filterScriptOption('ffmpeg-new', script, ffmpegKnowing(['-/filter_complex'], calls))).toBe('-/filter_complex');
    expect(calls).toHaveLength(1);
    // Asked once per ffmpeg.
    expect(await filterScriptOption('ffmpeg-new', script, ffmpegKnowing([], calls))).toBe('-/filter_complex');
    expect(calls).toHaveLength(1);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('is read with -filter_complex_script on an older distribution ffmpeg', async () => {
    const calls: string[][] = [];
    expect(await filterScriptOption('ffmpeg-6', script, ffmpegKnowing(['-filter_complex_script'], calls))).toBe('-filter_complex_script');
    expect(calls.map(args => args[3])).toEqual(['-/filter_complex', '-filter_complex_script']);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('falls back to the newer option, unremembered, when ffmpeg runs neither', async () => {
    const calls: string[][] = [];
    expect(await filterScriptOption('ffmpeg-broken', script, ffmpegKnowing([], calls))).toBe('-/filter_complex');
    expect(await filterScriptOption('ffmpeg-broken', script, ffmpegKnowing(['-filter_complex_script'], calls))).toBe('-filter_complex_script');
  });
});
