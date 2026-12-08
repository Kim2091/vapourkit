import { describe, expect, it } from 'vitest';
import { audioTrimFor, exactRateFor, frameRateFixFor, frameSeekTime, parseTimecodesV2, parseVspipeRate, timecodesPathFor, videoTimescaleFor } from './sourceTiming';

// 24 fps for 4 frames, then 30 fps, as BestSource writes it (milliseconds, two decimals).
const VFR = '# timecode format v2\r\n0.00\r\n41.67\r\n83.33\r\n125.00\r\n166.67\r\n200.00\r\n233.33\r\n';

describe('timecodes', () => {
  it('sit beside the script', () => {
    expect(timecodesPathFor('C:\\Temp\\VSR_upscale_1_ab.vpy')).toBe('C:\\Temp\\VSR_upscale_1_ab.timecodes.txt');
  });

  it('parse to seconds', () => {
    const expected = [0, 0.04167, 0.08333, 0.125, 0.16667, 0.2, 0.23333];
    const times = parseTimecodesV2(VFR);
    expect(times).toHaveLength(expected.length);
    times.forEach((t, i) => expect(t).toBeCloseTo(expected[i], 9));
  });

  it('parse to nothing when a line is not a number', () => {
    expect(parseTimecodesV2('# timecode format v2\n0.00\nscript\n')).toEqual([]);
    expect(parseTimecodesV2('')).toEqual([]);
  });
});

describe('the audio trim', () => {
  const times = parseTimecodesV2(VFR);

  it('is none for a full run whose video starts with the file', () => {
    expect(audioTrimFor(times, 0)).toEqual({ start: null, duration: null, exact: true });
  });

  it('cuts the lead of audio before a video that starts later', () => {
    const late = times.map(t => t + 0.5);
    expect(audioTrimFor(late, 0)).toEqual({ start: 0.5, duration: null, exact: true });
    // ffmpeg counts -ss from the file's start, the earliest stream.
    expect(audioTrimFor(late, 0.2).start).toBeCloseTo(0.3, 9);
  });

  it('uses the source timestamps of a segment\'s first frame and of the frame after its last', () => {
    const trim = audioTrimFor(times, 0, { enabled: true, startFrame: 2, endFrame: 6 });
    expect(trim.exact).toBe(true);
    expect(trim.start).toBeCloseTo(0.08333, 9);
    expect(trim.duration).toBeCloseTo(0.23333 - 0.08333, 9);
  });

  it('runs a segment to the end of the file when it ends at the last frame', () => {
    const toEnd = audioTrimFor(times, 0, { enabled: true, startFrame: 4, endFrame: -1 });
    expect(toEnd.start).toBeCloseTo(0.16667, 9);
    expect(toEnd.duration).toBeNull();
    expect(audioTrimFor(times, 0, { enabled: true, startFrame: 4, endFrame: 7 }).duration).toBeNull();
  });

  it('falls back to frame / fps without timecodes', () => {
    expect(audioTrimFor([], 0, { enabled: true, startFrame: 48, endFrame: 96 }, 24)).toEqual({ start: 2, duration: 2, exact: false });
    expect(audioTrimFor([], 0, undefined, 24)).toEqual({ start: null, duration: null, exact: false });
  });
});

describe('the output video time base', () => {
  it('lands every frame of a constant rate exactly', () => {
    expect(videoTimescaleFor('24000/1001', false)).toBe(24000);
    expect(videoTimescaleFor('30000/1001', false)).toBe(30000);
    expect(videoTimescaleFor('30/1', false)).toBe(15360);
    expect(videoTimescaleFor('25/1', false)).toBe(12800);
  });

  it('is microseconds for a variable rate, or a rate with no small numerator', () => {
    expect(videoTimescaleFor('107000000/3966667', true)).toBe(1000000);
    expect(videoTimescaleFor('107000000/3966667', false)).toBe(1000000);
    expect(videoTimescaleFor(null, false)).toBe(1000000);
  });
});

describe('frameRateFixFor', () => {
  it('writes the real rate into x264 output, twice over for fields', () => {
    expect(frameRateFixFor(['-c:v', 'libx264', '-crf', '18'], '24/1')).toBe('h264_metadata=tick_rate=48/1');
    expect(frameRateFixFor(['-vcodec', 'libx264rgb'], '24000/1001')).toBe('h264_metadata=tick_rate=48000/1001');
    expect(frameRateFixFor(['-c:v:0', 'libx264'], '60/1')).toBe('h264_metadata=tick_rate=120/1');
  });

  it('follows the last encoder named', () => {
    expect(frameRateFixFor(['-c:v', 'libx264', '-c:v', 'libx265'], '24/1')).toBeNull();
    expect(frameRateFixFor(['-c:v', 'libx265', '-c:v', 'libx264'], '24/1')).toBe('h264_metadata=tick_rate=48/1');
  });

  it('leaves other encoders, unknown rates and filters the user set alone', () => {
    expect(frameRateFixFor(['-c:v', 'libx265'], '24/1')).toBeNull();
    expect(frameRateFixFor(['-c:v', 'h264_nvenc'], '24/1')).toBeNull();
    expect(frameRateFixFor([], '24/1')).toBeNull();
    expect(frameRateFixFor(['-c:v', 'libx264'], null)).toBeNull();
    expect(frameRateFixFor(['-c:v', 'libx264'], '0/1')).toBeNull();
    expect(frameRateFixFor(['-c:v', 'libx264', '-bsf:v', 'h264_mp4toannexb'], '24/1')).toBeNull();
  });
});

describe('seeking ffmpeg to a frame', () => {
  const ntsc = { num: 24000, den: 1001 };

  it('uses the exact rate behind a rounded one', () => {
    expect(exactRateFor(23.98)).toEqual(ntsc);
    expect(exactRateFor(29.97)).toEqual({ num: 30000, den: 1001 });
    expect(exactRateFor(25)).toEqual({ num: 25, den: 1 });
    expect(exactRateFor(12.5)).toEqual({ num: 12500, den: 1000 });
  });

  it('reads the rate vspipe gives a clip', () => {
    expect(parseVspipeRate('Frames: 10\nFPS: 24000/1001 (23.976 fps)\n')).toEqual(ntsc);
    expect(parseVspipeRate('Frames: 10\nFPS: 0/0 (variable)\n')).toBeNull();
    expect(parseVspipeRate('Frames: 10\n')).toBeNull();
  });

  it('aims half a frame early at a constant rate, so frame N an hour in is not frame N - 14', () => {
    const n = 86400; // about an hour of 24000/1001
    const t = frameSeekTime(n, [], null, ntsc);
    expect(t).toBeCloseTo(((n - 0.5) * 1001) / 24000, 9);
    // The old seek, n / 23.98, lands 14 frames early.
    expect(Math.round((n / 23.98) * 24000 / 1001)).toBe(n - 14);
    expect(Math.floor(t * 24000 / 1001)).toBe(n - 1);
    expect(Math.ceil(t * 24000 / 1001)).toBe(n);
  });

  it('starts at 0 for the first frame', () => {
    expect(frameSeekTime(0, [1.25, 1.3], 1.25, ntsc)).toBe(0);
    expect(frameSeekTime(0, [], null, ntsc)).toBe(0);
  });

  it('aims between a frame and the one before it, from the file\'s start, with the source\'s times', () => {
    const times = [1.25, 1.283, 1.317, 1.367, 1.4];
    expect(frameSeekTime(3, times, 1.25, ntsc)).toBeCloseTo((1.317 + 1.367) / 2 - 1.25, 9);
    // A video that starts after the file (audio first) is counted from the file's start.
    expect(frameSeekTime(1, times, 1.0, ntsc)).toBeCloseTo((1.25 + 1.283) / 2 - 1.0, 9);
    // Without the file's start, the first frame's time stands in for it.
    expect(frameSeekTime(1, times, null, ntsc)).toBeCloseTo((1.283 - 1.25) / 2, 9);
    // Past the end: the last frame.
    expect(frameSeekTime(99, times, 1.25, ntsc)).toBeCloseTo((1.367 + 1.4) / 2 - 1.25, 9);
  });
});
