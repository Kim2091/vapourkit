// A profile run against the real vspipe when the portable install is there
// (it is not on CI), and what needs no vspipe everywhere.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./logger', () => ({ logger: new Proxy({}, { get: () => vi.fn() }) }));

import { profileEncoderArgs, profileOffset, profileVideoArgs, profileWindow, vspipeProfileArgs } from './ffmpegPipeArgs';
import type { ProfileMonitor, ProfileRunTimes } from './profileRun';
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

describe('profileOffset', () => {
  it('counts from the source\'s start with no segment', () => {
    expect(profileOffset({ playhead: 240, sourceFrames: 1000 })).toEqual({ offset: 240, inputFrames: 1000 });
  });

  it('counts from a segment\'s start, and starts there when the playhead is outside it', () => {
    const segment = { enabled: true, startFrame: 500, endFrame: 800 };
    expect(profileOffset({ playhead: 540, sourceFrames: 1000, segment })).toEqual({ offset: 40, inputFrames: 300 });
    expect(profileOffset({ playhead: 100, sourceFrames: 1000, segment })).toEqual({ offset: 0, inputFrames: 300 });
    expect(profileOffset({ playhead: 900, sourceFrames: 1000, segment: { ...segment, endFrame: -1 } })).toEqual({ offset: 400, inputFrames: 500 });
    expect(profileOffset({ playhead: 540, sourceFrames: 1000, segment: { ...segment, enabled: false } })).toEqual({ offset: 540, inputFrames: 1000 });
  });

  it('counts a timeline in its own frames, ignoring the segment', () => {
    expect(profileOffset({ playhead: 70, sourceFrames: 1000, timelineFrames: 300, segment: { enabled: true, startFrame: 500, endFrame: 800 } })).toEqual({ offset: 70, inputFrames: 300 });
  });
});

describe('vspipeProfileArgs', () => {
  it('renders the window to nowhere and asks for the timing graph', () => {
    expect(vspipeProfileArgs('/tmp/s.vpy', '/tmp/s.vpy.profile.dot', { start: 10, end: 159 }))
      .toEqual(['-p', '--outputindex', '0', '--start', '10', '--end', '159', '--filter-time-graph', '/tmp/s.vpy.profile.dot', '/tmp/s.vpy', '--']);
  });

  it('writes Matroska to stdout for an encoder run', () => {
    expect(vspipeProfileArgs('/tmp/s.vpy', '/tmp/s.dot', { start: 0, end: 59 }, true))
      .toEqual(['-c', 'mkv', '-p', '--outputindex', '0', '--start', '0', '--end', '59', '--filter-time-graph', '/tmp/s.dot', '/tmp/s.vpy', '-']);
  });
});

describe('profileVideoArgs', () => {
  it('keeps the video encode and drops audio, subtitles, the container and the file, in either mode', () => {
    expect(profileVideoArgs([
      '-c:v', 'hevc_nvenc', '-preset', 'p5', '-cq', '20', '-pix_fmt', 'p010le', '-vf', 'scale=1280:-2',
      '-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-c:a:1', 'libopus', '-b:a:1', '96k', '-filter:a:0', 'volume=2',
      '-movflags', '+faststart', '-map', '0:v', '-map_metadata', '1', '-metadata:s:a:0', 'language=eng', '-disposition:s:0', 'default',
      '-c:s', 'copy', '-an', '-sn', '-y', '-f', 'mp4', '-fps_mode:v:0', 'cfr', '-q:v', '3', '-b:v', '8M',
    ])).toEqual(['-c:v', 'hevc_nvenc', '-preset', 'p5', '-cq', '20', '-pix_fmt', 'p010le', '-vf', 'scale=1280:-2', '-q:v', '3', '-b:v', '8M']);
  });
});

describe('profileEncoderArgs', () => {
  it('reads the pipe, encodes the video and writes nothing', () => {
    const args = profileEncoderArgs({ resolution: '640x360', fps: 24, fpsString: '24/1', frames: 100, pixelFormat: 'YUV420P10' } as never, ['-c:v', 'libx264', '-crf', '18', '-c:a', 'aac']);
    expect(args.slice(0, 4)).toEqual(['-hide_banner', '-nostats', '-loglevel', 'warning']);
    expect(args).toContain('pipe:0');
    expect(args.join(' ')).toContain('-map 0:v:0 -c:v libx264 -crf 18 -fps_mode:v:0 passthrough -an -sn -f null -');
    expect(args).not.toContain('aac');
  });
});

describe('runProfile', () => {
  it('refuses a script with no profile stages, before starting anything', async () => {
    const scriptPath = path.join(dir, 'plain.vpy');
    fs.writeFileSync(scriptPath, 'import vapoursynth as vs\n');
    await expect(runProfile({ vspipePath: path.join(dir, 'no-such-vspipe'), scriptPath, window: { start: 0, end: 9 } })).rejects.toThrow(/not made for a profile run/);
  });

  it('abandons the monitor when the run fails before vspipe starts', async () => {
    const events: string[] = [];
    const monitor: ProfileMonitor = {
      started: () => events.push('started'), firstFrame: () => {}, lastFrame: () => {},
      finish: () => { throw new Error('not expected'); }, abandon: () => events.push('abandoned'),
    };
    const plain = path.join(dir, 'plain.vpy');
    fs.writeFileSync(plain, 'import vapoursynth as vs\n');
    const missing = path.join(dir, 'missing.vpy');
    for (const scriptPath of [plain, missing]) {
      await expect(runProfile({ vspipePath: path.join(dir, 'no-such-vspipe'), scriptPath, window: { start: 0, end: 9 }, monitor })).rejects.toThrow();
    }
    expect(events).toEqual(['abandoned', 'abandoned']);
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

  it.skipIf(!installed)('runs the window through ffmpeg when asked, through the Matroska pipe', async () => {
    const scriptPath = path.join(dir, 'p.vpy');
    fs.writeFileSync(scriptPath, SCRIPT);
    const { report, text } = await runProfile({
      vspipePath: vspipe, scriptPath, window: { start: 0, end: 59 }, threads: 8,
      encoder: { ffmpegPath: 'ffmpeg', args: profileEncoderArgs({ resolution: '320x180', fps: 24, fpsString: '24/1', frames: 120, pixelFormat: 'YUV444P8' } as never, ['-c:v', 'libx264', '-preset', 'ultrafast']) },
    });
    expect(report.frames).toBe(60);
    expect(report.encoder).toBe(true);
    expect(text).toContain('60 frames in');
    expect(fs.existsSync(profileGraphPathFor(scriptPath))).toBe(false);
  });

  it.skipIf(!installed)('reports ffmpeg\'s error when the encoder fails', async () => {
    const scriptPath = path.join(dir, 'p.vpy');
    fs.writeFileSync(scriptPath, SCRIPT);
    await expect(runProfile({
      vspipePath: vspipe, scriptPath, window: { start: 0, end: 59 },
      encoder: { ffmpegPath: 'ffmpeg', args: ['-hide_banner', '-f', 'matroska', '-i', 'pipe:0', '-c:v', 'no_such_encoder', '-f', 'null', '-'] },
    })).rejects.toThrow(/ffmpeg exited with code/);
    expect(fs.existsSync(profileGraphPathFor(scriptPath))).toBe(false);
  });

  it.skipIf(!installed)('tells a monitor when the run starts, reaches its first frame and ends', async () => {
    const scriptPath = path.join(dir, 'p.vpy');
    fs.writeFileSync(scriptPath, SCRIPT);
    const events: string[] = [];
    let seen: ProfileRunTimes | undefined;
    const monitor: ProfileMonitor = {
      started: pids => events.push(`started ${typeof pids.vspipe} ${typeof pids.ffmpeg}`),
      firstFrame: () => events.push('first'),
      lastFrame: () => events.push('last'),
      finish: times => { seen = times; return { gpu: null, gpuNote: 'GPU utilisation is unavailable on this GPU (NVIDIA only)', processes: [{ name: 'vspipe', threads: null }], startupSeconds: 0.5 }; },
      abandon: () => events.push('abandoned'),
    };
    const { report } = await runProfile({ vspipePath: vspipe, scriptPath, window: { start: 0, end: 99 }, monitor });
    expect(events[0]).toBe('started number undefined');
    expect(events.filter(event => event === 'first')).toHaveLength(1);
    expect(events).toContain('last');
    expect(events).not.toContain('abandoned');
    expect(seen!.firstFrameAt).not.toBeNull();
    expect(seen!.endedAt).toBeGreaterThanOrEqual(seen!.firstFrameAt!);
    expect(report.measurements?.gpuNote).toContain('NVIDIA only');
  });

  it.skipIf(!installed)('abandons the monitor when the run fails', async () => {
    const scriptPath = path.join(dir, 'bad.vpy');
    fs.writeFileSync(scriptPath, SCRIPT.replace('hradius=2', 'no_such_argument=2'));
    const events: string[] = [];
    const monitor: ProfileMonitor = {
      started: () => events.push('started'), firstFrame: () => {}, lastFrame: () => {},
      finish: () => { throw new Error('not expected'); }, abandon: () => events.push('abandoned'),
    };
    await expect(runProfile({ vspipePath: vspipe, scriptPath, window: { start: 0, end: 9 }, monitor })).rejects.toThrow(/vspipe exited/);
    expect(events).toEqual(['started', 'abandoned']);
  });
});
