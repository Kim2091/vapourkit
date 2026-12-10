/**
 * Source frames for the stage while the chain preview is closed: one ffmpeg
 * decode at a time, newest request wins.
 *
 * A drag on the scrubber asks for a frame on every mouse move, far faster
 * than ffmpeg can decode one. Asking ffmpeg for each of them ran dozens of
 * decodes side by side, and whichever finished last was painted last, which
 * was often not the newest: the stage could end on an older frame than the
 * one the drag stopped on. Here a request only replaces the one waiting; the
 * decode running finishes and is painted (it is still newer than what is on
 * screen), and then the newest waiting request runs. Paints therefore always
 * move forward in request order.
 *
 * While requests keep arriving faster than `quietMs`, frames are decoded as
 * drafts: the same frame, smaller and as JPEG, a fraction of the bytes of a
 * lossless full-size picture to send and to draw. Once the requests stop, the
 * last one is decoded again in full, so what stays on screen is always the
 * exact frame at the source's own size. A decode still running at that point
 * that is not that exact frame is superseded: its result is ignored and the
 * main process stops it (the `lane` of getVideoFrameAt), so the exact frame
 * does not wait behind a draft nobody will look at.
 */

export interface SourceFrameRequest {
  path: string;
  frame: number;
  fps: number;
}

export type SourceFrameQuality = 'draft' | 'exact';

export interface SourceFrameLoaderOptions {
  /**
   * Decode one frame; resolves to an image URL, or null on failure. Starting
   * a decode is expected to stop the one before it, if that is still running.
   */
  decode: (request: SourceFrameRequest, quality: SourceFrameQuality) => Promise<string | null>;
  /** Put a decoded frame on the stage. */
  paint: (image: string, request: SourceFrameRequest, quality: SourceFrameQuality) => void;
  /** Requests closer together than this count as a drag. */
  quietMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface SourceFrameLoader {
  /** Show this frame. Replaces any request still waiting. */
  request: (request: SourceFrameRequest) => void;
  /** Drop what is waiting, and ignore the decode running when it lands. */
  cancel: () => void;
  /** Settles once nothing is running or waiting. */
  idle: () => Promise<void>;
}

export const SCRUB_QUIET_MS = 120;

/**
 * How wide a draft frame is: about the window's width in device pixels (the
 * stage is never wider), between 640 and 1920. ffmpeg never scales a draft up.
 */
export function draftFrameWidth(
  windowWidth = typeof window === 'undefined' ? 1280 : window.innerWidth,
  pixelRatio = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1,
): number {
  const width = Math.round(windowWidth * pixelRatio);
  return Math.min(1920, Math.max(640, Math.round(width / 2) * 2));
}

const sameRequest = (a: SourceFrameRequest | null | undefined, b: SourceFrameRequest | null | undefined) =>
  !!a && !!b && a.path === b.path && a.frame === b.frame && a.fps === b.fps;

interface Running {
  request: SourceFrameRequest;
  quality: SourceFrameQuality;
  /** Cancelled, or replaced by a newer decode: its result is not painted. */
  dropped: boolean;
}

export function createSourceFrameLoader(options: SourceFrameLoaderOptions): SourceFrameLoader {
  const quietMs = options.quietMs ?? SCRUB_QUIET_MS;
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  /** The newest request, until it has been shown exactly (or tried). */
  let wanted: SourceFrameRequest | null = null;
  let lastRequestAt = -Infinity;
  let previousRequestAt = -Infinity;
  /** What the last finished decode was for, and how. */
  let shown: { request: SourceFrameRequest; quality: SourceFrameQuality } | null = null;
  let running: Running | null = null;
  /** Fires `quietMs` after the last request: the drag, if any, is over. */
  let quietTimer: unknown = null;
  let idleWaiters: Array<() => void> = [];

  const isIdle = () => !running && !wanted && quietTimer === null;
  const settleIdle = () => {
    if (!isIdle()) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const dragging = () =>
    lastRequestAt - previousRequestAt < quietMs && now() - lastRequestAt < quietMs;

  const next = () => {
    if (running || !wanted) {
      settleIdle();
      return;
    }
    const target = wanted;
    const done = sameRequest(shown?.request, target);
    if (done && shown!.quality === 'exact') {
      wanted = null;
      settleIdle();
      return;
    }
    const draft = dragging();
    // Its draft is up; the exact frame waits for the quiet timer.
    if (done && draft) return;
    const quality: SourceFrameQuality = draft ? 'draft' : 'exact';
    const job: Running = { request: target, quality, dropped: false };
    running = job;
    void options.decode(target, quality)
      .catch(() => null)
      .then((image) => {
        if (job.dropped) {
          next();
          return;
        }
        running = null;
        if (image) options.paint(image, target, quality);
        // Even when it failed: a failed draft then waits for the exact
        // attempt instead of retrying at once, and a failed exact decode is
        // not retried until something new is asked for.
        shown = { request: target, quality };
        if (quality === 'exact' && sameRequest(wanted, target)) wanted = null;
        next();
      });
  };

  const onQuiet = () => {
    quietTimer = null;
    // The drag is over. Whatever is decoding now, unless it is already the
    // exact frame wanted, only stands between the user and that frame.
    if (running && !(running.quality === 'exact' && sameRequest(running.request, wanted))) {
      running.dropped = true;
      running = null;
    }
    next();
  };

  return {
    request(request) {
      previousRequestAt = lastRequestAt;
      lastRequestAt = now();
      wanted = { ...request };
      if (quietTimer !== null) clearTimer(quietTimer);
      quietTimer = setTimer(onQuiet, quietMs);
      next();
    },
    cancel() {
      if (running) running.dropped = true;
      running = null;
      wanted = null;
      shown = null;
      if (quietTimer !== null) clearTimer(quietTimer);
      quietTimer = null;
      settleIdle();
    },
    idle() {
      if (isIdle()) return Promise.resolve();
      return new Promise<void>((resolve) => idleWaiters.push(resolve));
    },
  };
}
