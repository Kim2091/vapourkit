// A profile run against the real vspipe when the portable install is there
// (it is not on CI), and what needs no vspipe everywhere.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./logger', () => ({ logger: new Proxy({}, { get: () => vi.fn() }) }));

import { profileWindow, vspipeProfileArgs } from './ffmpegPipeArgs';
import { profileGraphPathFor, runProfile } from './profileRun';

const vsRoot = path.resolve(__dirname, '..', 'data', 'vapoursynth-portable');
// Where the portable install keeps vspipe on Windows, and on Linux (the venv's bin).
const vspipe = [
  path.join(vsRoot, 'Lib', 'site-packages', 'vapoursynth', 'vspipe.exe'),
  path.join(vsRoot, 'bin', 'vspipe'),
].find(candidate => fs.existsSync(candidate)) ?? '';
const installed = vspipe !== '';

const SCRIPT = `import vapoursynth as vs
core = vs.core
clip = core.std.BlankClip(width=320, height=180, format=vs.YUV420P8, length=120)
clip = core.std.SetFrameProps(clip, _vk_stage="0")
clip = core.std.BoxBlur(clip, hradius=2)
clip = core.std.SetFrameProps(clip, _vk_stage="1")
# vk-profile-stages: [{"key":0,"step":null,"part":"source","label":"Source","where":""},{"key":1,"step":"blur","part":"filter","label":"Box Blur","where":""}]
clip = core.resize.Bilinear(clip, format=vs.YUV444P8)
clip.set_output()
`;

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-profile-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('profileWindow', () => {
  it('starts where the user is and runs for the length asked', () => {
    expect(profileWindow({ offset: 100, length: 150, outputFrames: 1000, inputFrames: 1000 })).toEqual({ start: 100, end: 249 });
  });

  it('moves the start with a chain that changes the frame count', () => {
    // Interpolated to twice the frames: source frame 100 is output frame 200.
    expect(profileWindow({ offset: 100, length: 150, outputFrames: 2000, inputFrames: 1000 })).toEqual({ start: 200, end: 349 });
    // Decimated to four fifths.
    expect(profileWindow({ offset: 100, length: 60, outputFrames: 800, inputFrames: 1000 })).toEqual({ start: 80, end: 139 });
  });

  it('counts from the start of a segment the script already trimmed to', () => {
    // Segment 500..800: the script's output has 300 frames and its frame 0 is source frame 500.
    expect(profileWindow({ offset: 0, length: 150, outputFrames: 300, inputFrames: 300 })).toEqual({ start: 0, end: 149 });
    expect(profileWindow({ offset: 40, length: 150, outputFrames: 300, inputFrames: 300 })).toEqual({ start: 40, end: 189 });
  });

  it('stays inside the output, which vspipe fails outside of', () => {
    expect(profileWindow({ offset: 950, length: 150, outputFrames: 1000, inputFrames: 1000 })).toEqual({ start: 850, end: 999 });
    expect(profileWindow({ offset: 5000, length: 150, outputFrames: 1000, inputFrames: 1000 })).toEqual({ start: 850, end: 999 });
    expect(profileWindow({ offset: 10, length: 150, outputFrames: 40, inputFrames: 40 })).toEqual({ start: 0, end: 39 });
    expect(profileWindow({ offset: -3, length: 0, outputFrames: 1, inputFrames: 0 })).toEqual({ start: 0, end: 0 });
  });
});

describe('vspipeProfileArgs', () => {
  it('renders the window to nowhere and asks for the timing graph', () => {
    expect(vspipeProfileArgs('/tmp/s.vpy', '/tmp/s.vpy.profile.dot', { start: 10, end: 159 }))
      .toEqual(['-p', '--outputindex', '0', '--start', '10', '--end', '159', '--filter-time-graph', '/tmp/s.vpy.profile.dot', '/tmp/s.vpy', '--']);
  });
});

describe('runProfile', () => {
  it('refuses a script with no profile stages, before starting anything', async () => {
    const scriptPath = path.join(dir, 'plain.vpy');
    fs.writeFileSync(scriptPath, 'import vapoursynth as vs\n');
    await expect(runProfile({ vspipePath: path.join(dir, 'no-such-vspipe'), scriptPath, window: { start: 0, end: 9 } })).rejects.toThrow(/not made for a profile run/);
  });

  it('fails when vspipe cannot be started, and leaves no graph file', async () => {
    const scriptPath = path.join(dir, 'p.vpy');
    fs.writeFileSync(scriptPath, SCRIPT);
    fs.writeFileSync(profileGraphPathFor(scriptPath), 'stale');
    await expect(runProfile({ vspipePath: path.join(dir, 'no-such-vspipe'), scriptPath, window: { start: 0, end: 9 } })).rejects.toThrow();
    expect(fs.existsSync(profileGraphPathFor(scriptPath))).toBe(false);
  });

  it.skipIf(!installed)('profiles a window of a script and removes the graph file', async () => {
    const scriptPath = path.join(dir, 'p.vpy');
    fs.writeFileSync(scriptPath, SCRIPT);
    const progress: Array<[number, number]> = [];
    const { report, text } = await runProfile({
      vspipePath: vspipe, scriptPath, window: { start: 20, end: 99 }, threads: 8,
      onProgress: (done, total) => progress.push([done, total]),
    });
    expect(report.frames).toBe(80);
    expect(report.wallSeconds).toBeGreaterThan(0);
    expect(report.stages.map(stage => stage.label)).toEqual(['Source', 'Box Blur', 'Output conversion']);
    expect(report.stages[1].nodes.some(nodes => nodes.name === 'BoxBlur')).toBe(true);
    // vspipe's own trim for the window is after the last marker.
    expect(report.stages[2].nodes.map(nodes => nodes.name).sort()).toEqual(['Bilinear', 'Trim']);
    expect(report.notReached).toEqual([]);
    expect(report.threads).toBe(8);
    expect(text).toContain('80 frames in');
    // Progress counts the window's frames, not the clip's.
    expect(progress.every(([, total]) => total === 80)).toBe(true);
    expect(fs.existsSync(profileGraphPathFor(scriptPath))).toBe(false);
  });

  it.skipIf(!installed)('reports vspipe\'s error for a script that fails, and removes the graph file', async () => {
    const scriptPath = path.join(dir, 'bad.vpy');
    fs.writeFileSync(scriptPath, SCRIPT.replace('hradius=2', 'no_such_argument=2'));
    await expect(runProfile({ vspipePath: vspipe, scriptPath, window: { start: 0, end: 9 } })).rejects.toThrow(/vspipe exited with code/);
    expect(fs.existsSync(profileGraphPathFor(scriptPath))).toBe(false);
  });

  it.skipIf(!installed)('has no report for a run that was stopped', async () => {
    const scriptPath = path.join(dir, 'p.vpy');
    fs.writeFileSync(scriptPath, SCRIPT);
    const stop = new AbortController();
    stop.abort();
    await expect(runProfile({ vspipePath: vspipe, scriptPath, window: { start: 0, end: 99 }, signal: stop.signal })).rejects.toThrow(/stopped/);
    expect(fs.existsSync(profileGraphPathFor(scriptPath))).toBe(false);
  });
});
