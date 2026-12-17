import { describe, expect, it, vi } from 'vitest';

vi.mock('./logger', () => ({ logger: new Proxy({}, { get: () => vi.fn() }) }));

import { audioOffset, previewAudioArgs } from './audioPreview';

describe('previewAudioArgs', () => {
  it('copies the first audio track to stereo Opus in WebM', () => {
    const args = previewAudioArgs('/v.mkv', '/out.webm.part');
    expect(args).toEqual(expect.arrayContaining(['0:a:0', '-vn', 'libopus', '2']));
    expect(args.slice(-3)).toEqual(['-f', 'webm', '/out.webm.part']);
  });
});

describe('audioOffset', () => {
  it('is the audio start less the video start', () => {
    const json = JSON.stringify({ streams: [
      { codec_type: 'video', start_time: '0.042000' },
      { codec_type: 'audio', start_time: '0.000000' },
    ] });
    expect(audioOffset(json)).toBeCloseTo(-0.042);
  });

  it('is 0 when a start time is missing or the JSON is broken', () => {
    expect(audioOffset(JSON.stringify({ streams: [{ codec_type: 'audio', start_time: '1' }] }))).toBe(0);
    expect(audioOffset('not json')).toBe(0);
  });
});
