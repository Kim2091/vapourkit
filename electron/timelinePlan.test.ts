import { describe, expect, it } from 'vitest';
import {
  checkTimelinePlan,
  parseTimelineEdl,
  timelineAudioEncoding,
  timelineEdlPathFor,
  timelineFirstSource,
  timelineScriptCode,
  type TimelineEdl,
  type TimelinePlan,
} from './timelinePlan';

const plan: TimelinePlan = {
  width: 1920,
  height: 1080,
  fps: 23.98,
  items: [
    { path: '/videos/a.mkv', in: 10, out: 110, length: 100 },
    { path: null, in: 0, out: 0, length: 24 },
    { path: '/videos/b "cut".mp4', in: 0, out: 50, length: 40 },
  ],
};

describe('the script lines for a timeline', () => {
  it('hands the runtime every stretch in order, gaps as None', () => {
    const code = timelineScriptCode(plan, 'linux', '/tmp/s.timeline.json');
    expect(code).toContain('from vk_runtime import vk_timeline\n');
    expect(code).toContain('clip = vk_timeline(clip, globals(), [\n');
    expect(code).toContain('    ("/videos/a.mkv", 10, 110, 100),\n    (None, 0, 0, 24),\n');
    expect(code).toContain('], 1920, 1080, 23.98, edl="/tmp/s.timeline.json")\n');
  });

  it('writes a path as a Python literal, so a quote in a file name cannot end it', () => {
    expect(timelineScriptCode(plan, 'linux', null)).toContain('("/videos/b \\"cut\\".mp4", 0, 50, 40),');
    const windows = timelineScriptCode({ ...plan, items: [{ path: 'C:\\clips\\a.mkv', in: 0, out: 5, length: 5 }] }, 'win32', 'C:\\Temp\\s.timeline.json');
    expect(windows).toContain('("C:/clips/a.mkv", 0, 5, 5),');
    expect(windows).toContain('edl="C:/Temp/s.timeline.json"');
  });

  it('rebinds what the rest of the template reads from the one source', () => {
    const code = timelineScriptCode(plan, 'linux', null);
    // The steps' "source" is the edit, and the output keeps a constant rate
    // rather than the first file's frame timing.
    expect(code).toContain('original_clip = clip\n');
    expect(code).toContain('vk_source_fps = clip.fps\n');
    expect(code).toContain('source_timecodes = ""\n');
    expect(code).not.toContain('edl=');
  });

  it('refuses a timeline with nothing to show, and an empty clip', () => {
    expect(() => checkTimelinePlan({ ...plan, items: [{ path: null, in: 0, out: 0, length: 5 }] })).toThrow(/no clips/);
    expect(() => timelineScriptCode({ ...plan, items: [{ path: '/a.mkv', in: 5, out: 5, length: 1 }] }, 'linux', null)).toThrow(/Clip 1 .* empty/);
  });

  it('names the first clip\'s source, which the template opens', () => {
    expect(timelineFirstSource(plan)).toBe('/videos/a.mkv');
    expect(timelineFirstSource({ ...plan, items: [plan.items[1], plan.items[2]] })).toBe('/videos/b "cut".mp4');
    expect(timelineFirstSource({ ...plan, items: [plan.items[1]] })).toBeNull();
  });

  it('keeps what the script cut beside the script', () => {
    expect(timelineEdlPathFor('/tmp/VSR_upscale_1_abc.vpy')).toBe('/tmp/VSR_upscale_1_abc.timeline.json');
  });
});

describe('what the script cut, read back', () => {
  it('reads clips and gaps', () => {
    const edl = parseTimelineEdl(JSON.stringify({
      fps: [24000, 1001],
      frames: 164,
      items: [{ path: '/a.mkv', start: 0.417, duration: 4.17 }, { path: null, duration: 1.001 }],
    }));
    expect(edl).toEqual({
      fps: [24000, 1001],
      frames: 164,
      items: [{ path: '/a.mkv', start: 0.417, duration: 4.17 }, { path: null, start: 0, duration: 1.001 }],
    });
  });

  it('is null for anything else, so a run stops instead of cutting audio by guesswork', () => {
    expect(parseTimelineEdl('')).toBeNull();
    expect(parseTimelineEdl('[]')).toBeNull();
    expect(parseTimelineEdl(JSON.stringify({ fps: [24, 1], items: [] }))).toBeNull();
    expect(parseTimelineEdl(JSON.stringify({ fps: [24, 0], items: [{ path: null, duration: 1 }] }))).toBeNull();
    expect(parseTimelineEdl(JSON.stringify({ fps: [24, 1], items: [{ path: '/a.mkv', duration: 1 }] }))).toBeNull();
    expect(parseTimelineEdl(JSON.stringify({ fps: [24, 1], items: [{ path: null, duration: 0 }] }))).toBeNull();
  });
});

describe('the audio encoding of a timeline', () => {
  it('re-encodes where one video would have copied', () => {
    expect(timelineAudioEncoding('/out.mkv')).toEqual({ codec: 'aac', bitrateKbps: 192, channels: 2, sampleRate: 48000 });
    expect(timelineAudioEncoding('/out.mp4', { audioCodec: 'copy' })?.codec).toBe('aac');
  });

  it('follows the simple audio settings', () => {
    expect(timelineAudioEncoding('/out.mkv', { audioCodec: 'ac3', audioBitrateKbps: 448, audioChannels: 6 }))
      .toEqual({ codec: 'ac3', bitrateKbps: 448, channels: 6, sampleRate: 48000 });
    expect(timelineAudioEncoding('/out.mkv', { audioCodec: 'flac' })).toEqual({ codec: 'flac', channels: 2, sampleRate: 48000 });
    expect(timelineAudioEncoding('/out.mkv', { audioCodec: 'none' })).toBeNull();
  });

  it('uses Opus in WebM, which takes nothing else here', () => {
    expect(timelineAudioEncoding('/out.WEBM', { audioCodec: 'ac3' })).toEqual({ codec: 'libopus', bitrateKbps: 160, channels: 2, sampleRate: 48000 });
  });
});

