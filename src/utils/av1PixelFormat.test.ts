import { describe, expect, it } from 'vitest';
import { av1PixelFormatStep, ESSENTIAL_AV1_FORMAT, isEssentialAv1 } from './av1PixelFormat';

const cpuAv1 = { codec: 'av1', encoder: 'software' } as const;
const nvAv1 = { codec: 'av1', encoder: 'nvidia' } as const;
const x264 = { codec: 'h264', encoder: 'software' } as const;
const prores = { codec: 'prores', encoder: 'software' } as const;

describe('the pixel format with CPU AV1', () => {
  it('is CPU AV1 only for the software AV1 encoder', () => {
    expect(isEssentialAv1(cpuAv1)).toBe(true);
    expect(isEssentialAv1(nvAv1)).toBe(false);
    expect(isEssentialAv1(x264)).toBe(false);
  });

  it('switches to 10-bit 4:2:0 and remembers the choice before', () => {
    expect(av1PixelFormatStep({ from: x264, to: cpuAv1, processingFormat: 'vs.YUV420P8', remembered: null }))
      .toEqual({ set: ESSENTIAL_AV1_FORMAT, remembered: 'vs.YUV420P8' });
  });

  it('changes nothing when it already is 10-bit 4:2:0', () => {
    expect(av1PixelFormatStep({ from: x264, to: cpuAv1, processingFormat: ESSENTIAL_AV1_FORMAT, remembered: null }))
      .toEqual({ remembered: null });
  });

  it('brings the choice back when CPU AV1 is left', () => {
    expect(av1PixelFormatStep({ from: cpuAv1, to: nvAv1, processingFormat: ESSENTIAL_AV1_FORMAT, remembered: 'vs.RGB24' }))
      .toEqual({ set: 'vs.RGB24', remembered: null });
    expect(av1PixelFormatStep({ from: cpuAv1, to: x264, processingFormat: ESSENTIAL_AV1_FORMAT, remembered: 'vs.YUV444P8' }))
      .toEqual({ set: 'vs.YUV444P8', remembered: null });
  });

  it('leaves ProRes, and a format changed elsewhere, to themselves', () => {
    expect(av1PixelFormatStep({ from: cpuAv1, to: prores, processingFormat: ESSENTIAL_AV1_FORMAT, remembered: 'vs.YUV420P8' }))
      .toEqual({ remembered: null });
    expect(av1PixelFormatStep({ from: cpuAv1, to: x264, processingFormat: 'vs.YUV444P10', remembered: 'vs.YUV420P8' }))
      .toEqual({ remembered: null });
  });

  it('keeps what it remembers while CPU AV1 stays chosen', () => {
    expect(av1PixelFormatStep({ from: cpuAv1, to: cpuAv1, processingFormat: ESSENTIAL_AV1_FORMAT, remembered: 'vs.YUV420P8' }))
      .toEqual({ remembered: 'vs.YUV420P8' });
  });
});
