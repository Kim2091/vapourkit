import { describe, expect, it } from 'vitest';
import {
  audioCodecName,
  cutAudioEncoding,
  outputContainerProblems,
  subtitleOutputCodec,
  timelineAudioEncoding,
  writtenAudioCodecs,
} from './outputTracks';
import type { ResolvedAudioLane } from './mediaTracks';

const lane = (over: Partial<ResolvedAudioLane>): ResolvedAudioLane => ({
  token: 'src:0', origin: 'source', ordinal: 0, enabled: true, inheritMutedByGlobal: false,
  configuredAction: 'inherit', effectiveAction: 'copy', autoEncodedForDsp: false,
  gainDb: 0, loudnessNorm: false, delayMs: 0, isDefault: false, ...over,
} as ResolvedAudioLane);

describe('subtitles by container', () => {
  it('copies into MKV, whatever the track', () => {
    expect(subtitleOutputCodec('C:/a.mkv', 'hdmv_pgs_subtitle')).toBe('copy');
    expect(subtitleOutputCodec('mkv', 'ass')).toBe('copy');
  });

  it('turns text into mov_text in MP4 and MOV, WebVTT in WebM, and leaves pictures out', () => {
    expect(subtitleOutputCodec('C:/a.mp4', 'subrip')).toBe('mov_text');
    expect(subtitleOutputCodec('/x/a.MOV', 'ass')).toBe('mov_text');
    expect(subtitleOutputCodec('a.webm', 'subrip')).toBe('webvtt');
    expect(subtitleOutputCodec('C:/a.mp4', 'hdmv_pgs_subtitle')).toBeNull();
    expect(subtitleOutputCodec('a.webm', 'dvd_subtitle')).toBeNull();
    // Unknown is taken as text.
    expect(subtitleOutputCodec('a.mp4', undefined)).toBe('mov_text');
  });
});

describe('audio on an edited timeline', () => {
  const aac = timelineAudioEncoding('/out.mkv', { audioCodec: 'copy' })!;
  const flac = timelineAudioEncoding('/out.mkv', { audioCodec: 'flac' })!;

  it('encodes a copied track with the run\'s audio default, AAC 192k unless set', () => {
    expect(cutAudioEncoding(lane({}), '/out.mkv', aac)).toEqual({ codec: 'aac', bitrateKbps: 192 });
    expect(cutAudioEncoding(lane({}), '/out.mkv', flac)).toEqual({ codec: 'flac' });
  });

  it('keeps a track\'s own codec, and Opus in WebM', () => {
    expect(cutAudioEncoding(lane({ effectiveAction: 'encode', codec: 'opus', bitrateKbps: 96 }), '/out.mkv', aac)).toEqual({ codec: 'libopus', bitrateKbps: 96 });
    expect(cutAudioEncoding(lane({ effectiveAction: 'encode', codec: 'flac', bitrateKbps: 96 }), '/out.mkv', aac)).toEqual({ codec: 'flac' });
    const webm = timelineAudioEncoding('/out.webm', {})!;
    expect(cutAudioEncoding(lane({}), '/out.webm', webm)).toEqual({ codec: 'libopus', bitrateKbps: 160 });
  });

  it('names codecs as people read them', () => {
    expect(['aac', 'libopus', 'flac', 'ac3', 'pcm_s16le'].map(audioCodecName)).toEqual(['AAC', 'Opus', 'FLAC', 'AC-3', 'PCM']);
  });
});

describe('outputs that always fail', () => {
  it('refuses AV1 in MOV, from any AV1 encoder', () => {
    for (const encoder of ['libsvtav1', 'av1_nvenc', 'libaom-av1']) {
      expect(outputContainerProblems({ output: 'C:/a.mov', videoEncoder: encoder, audioCodecs: [] })[0]).toMatch(/^MOV can't hold AV1 video/);
    }
    expect(outputContainerProblems({ output: 'C:/a.mp4', videoEncoder: 'libsvtav1', audioCodecs: [] })).toEqual([]);
    expect(outputContainerProblems({ output: 'mov', videoEncoder: 'libx264', audioCodecs: [] })).toEqual([]);
  });

  it('refuses FLAC and Opus audio in MOV, named once each', () => {
    const problems = outputContainerProblems({ output: 'mov', videoEncoder: 'prores_ks', audioCodecs: ['flac', 'aac', 'FLAC', 'libopus', undefined] });
    expect(problems).toEqual(['MOV can\'t hold FLAC or Opus audio. Choose MP4 or MKV as the format, or set those audio tracks to AAC in Audio & Subtitles.']);
    expect(outputContainerProblems({ output: 'mkv', videoEncoder: 'prores_ks', audioCodecs: ['flac'] })).toEqual([]);
  });

  it('reads what each kept track is written as: copied, encoded, or cut', () => {
    const lanes = [
      lane({ sourceTrack: { type: 'audio', index: 1, ordinal: 0, codec: 'flac', isDefault: true, forced: false } }),
      lane({ effectiveAction: 'encode', codec: 'opus' }),
      lane({ enabled: false, sourceTrack: { type: 'audio', index: 2, ordinal: 1, codec: 'dts', isDefault: false, forced: false } }),
    ];
    expect(writtenAudioCodecs(lanes, null)).toEqual(['flac', 'opus']);
    const fallback = timelineAudioEncoding('/out.mov', { audioCodec: 'copy' });
    expect(writtenAudioCodecs(lanes, { outputPath: '/out.mov', fallback })).toEqual(['aac', 'libopus']);
    expect(writtenAudioCodecs(lanes, { outputPath: '/out.mov', fallback: null })).toEqual([undefined, undefined]);
  });
});
