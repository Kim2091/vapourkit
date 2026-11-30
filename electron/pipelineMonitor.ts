// electron/pipelineMonitor.ts
//
// The pure parts of watching a processing run, split out of
// upscaleExecutor.ts so they can be tested on their own: cutting the live
// preview's JPEG frames out of FFmpeg's stdout, and turning FFmpeg's frame
// and speed reports into a steady speed and an ETA.

const JPEG_START = Buffer.from([0xff, 0xd8]);
const JPEG_END = Buffer.from([0xff, 0xd9]);

/**
 * Collects FFmpeg's MJPEG preview output and hands back each complete frame.
 * A buffer that grows past `maxBufferBytes` (frames that never complete) is
 * dropped whole rather than allowed to grow.
 */
export class JpegFrameSplitter {
  private buffer = Buffer.alloc(0);

  constructor(private readonly maxBufferBytes = 5 * 1024 * 1024) {}

  /** Adds `data`; returns the frames it completed, oldest first. */
  push(data: Buffer): { frames: Buffer[]; overflowed: boolean } {
    if (this.buffer.length > this.maxBufferBytes) {
      this.buffer = Buffer.alloc(0);
      return { frames: [], overflowed: true };
    }
    this.buffer = Buffer.concat([this.buffer, data]);

    const frames: Buffer[] = [];
    for (;;) {
      const start = this.buffer.indexOf(JPEG_START);
      if (start === -1) break;
      // The end is looked for after this frame's start: a stray end marker
      // ahead of it must not hold the frame back until the buffer overflows.
      const end = this.buffer.indexOf(JPEG_END, start + JPEG_START.length);
      if (end === -1) break;
      frames.push(Buffer.from(this.buffer.subarray(start, end + JPEG_END.length)));
      this.buffer = this.buffer.subarray(end + JPEG_END.length);
    }
    return { frames, overflowed: false };
  }

  clear(): void {
    this.buffer = Buffer.alloc(0);
  }

  get bufferedBytes(): number {
    return this.buffer.length;
  }
}

/**
 * Smooths FFmpeg's reported speed with an exponential moving average, and
 * gives an ETA once enough frames are in for the speed to mean something.
 */
export class FpsEstimator {
  private smoothed = 0;
  private initialized = false;

  constructor(private readonly alpha = 0.15, private readonly warmupFrames = 30) {}

  /** Records a report; returns the ETA in seconds, or null while warming up or unknown. */
  update(currentFrame: number, fps: number, totalFrames: number): number | null {
    if (fps > 0) {
      if (!this.initialized) {
        this.smoothed = fps;
        this.initialized = true;
      } else {
        this.smoothed = this.alpha * fps + (1 - this.alpha) * this.smoothed;
      }
    }
    if (this.smoothed > 0 && totalFrames > 0 && currentFrame >= this.warmupFrames) {
      return Math.round((totalFrames - currentFrame) / this.smoothed);
    }
    return null;
  }

  get smoothedFps(): number {
    return this.smoothed;
  }
}
