import { describe, expect, it } from 'vitest';
import { FpsEstimator, JpegFrameSplitter } from './pipelineMonitor';

const jpeg = (fill: number, length = 8) => Buffer.from([0xff, 0xd8, ...Array(length).fill(fill), 0xff, 0xd9]);

describe('JpegFrameSplitter', () => {
  it('returns whole frames, across chunk boundaries', () => {
    const splitter = new JpegFrameSplitter();
    const a = jpeg(1);
    const b = jpeg(2);
    const stream = Buffer.concat([a, b]);
    expect(splitter.push(stream.subarray(0, 5)).frames).toEqual([]);
    expect(splitter.push(stream.subarray(5, 15)).frames).toEqual([a]);
    expect(splitter.push(stream.subarray(15)).frames).toEqual([b]);
    expect(splitter.bufferedBytes).toBe(0);
  });

  it('returns every frame a chunk completes, in order', () => {
    const frames = [jpeg(1), jpeg(2), jpeg(3)];
    expect(new JpegFrameSplitter().push(Buffer.concat(frames)).frames).toEqual(frames);
  });

  it('is not held up by a stray end marker ahead of a frame', () => {
    const splitter = new JpegFrameSplitter();
    const frame = jpeg(7);
    expect(splitter.push(Buffer.concat([Buffer.from([0x00, 0xff, 0xd9, 0x00]), frame])).frames).toEqual([frame]);
  });

  it('drops a buffer that grows past its limit', () => {
    const splitter = new JpegFrameSplitter(16);
    splitter.push(Buffer.from([0xff, 0xd8, ...Array(20).fill(0)]));
    expect(splitter.push(Buffer.from([0]))).toEqual({ frames: [], overflowed: true });
    expect(splitter.bufferedBytes).toBe(0);
    expect(splitter.push(jpeg(4)).frames).toEqual([jpeg(4)]);
  });
});

describe('FpsEstimator', () => {
  it('gives no ETA before the warm-up or without a total', () => {
    const estimator = new FpsEstimator(0.15, 30);
    expect(estimator.update(10, 20, 1000)).toBeNull();
    expect(estimator.update(40, 20, 0)).toBeNull();
  });

  it('starts from the first speed and smooths later ones', () => {
    const estimator = new FpsEstimator(0.5, 0);
    expect(estimator.update(100, 10, 1100)).toBe(100);
    expect(estimator.update(200, 30, 1100)).toBe(Math.round(900 / 20));
    expect(estimator.smoothedFps).toBe(20);
  });

  it('ignores a zero speed report', () => {
    const estimator = new FpsEstimator(0.5, 0);
    estimator.update(10, 10, 100);
    estimator.update(20, 0, 100);
    expect(estimator.smoothedFps).toBe(10);
  });
});
