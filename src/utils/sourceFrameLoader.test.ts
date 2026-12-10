import { describe, expect, it } from 'vitest';
import { createSourceFrameLoader, draftFrameWidth, type SourceFrameQuality, type SourceFrameRequest } from './sourceFrameLoader';

describe('draftFrameWidth', () => {
  it('follows the window in device pixels, within 640..1920, kept even', () => {
    expect(draftFrameWidth(1280, 1)).toBe(1280);
    expect(draftFrameWidth(1001, 1)).toBe(1002);
    expect(draftFrameWidth(1600, 2)).toBe(1920);
    expect(draftFrameWidth(300, 1)).toBe(640);
  });
});

/** A fake clock and timer queue, and decodes resolved by hand. */
function harness(quietMs = 100) {
  let time = 0;
  const timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let nextId = 1;
  const decodes: Array<{ request: SourceFrameRequest; quality: SourceFrameQuality; resolve: (v: string | null) => void }> = [];
  const paints: Array<{ frame: number; quality: SourceFrameQuality }> = [];
  let concurrent = 0;
  let peak = 0;

  const loader = createSourceFrameLoader({
    quietMs,
    now: () => time,
    setTimer: (fn, ms) => { const id = nextId++; timers.push({ at: time + ms, fn, id }); return id; },
    clearTimer: (id) => { const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1); },
    decode: (request, quality) => new Promise((resolve) => {
      concurrent++;
      peak = Math.max(peak, concurrent);
      decodes.push({ request, quality, resolve: (v) => { concurrent--; resolve(v); } });
    }),
    paint: (_image, request, quality) => { paints.push({ frame: request.frame, quality }); },
  });

  const flush = () => new Promise<void>((r) => setTimeout(r, 0));
  return {
    loader, decodes, paints,
    peak: () => peak,
    ask: (frame: number) => loader.request({ path: '/v.mp4', frame, fps: 24 }),
    advance: async (ms: number) => {
      time += ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const due = timers[0];
        if (!due || due.at > time) break;
        timers.shift();
        due.fn();
        await flush();
      }
    },
    /** Finish the oldest unfinished decode. */
    finish: async (image: string | null = 'img') => {
      const d = decodes.find(x => !(x as { done?: boolean }).done) as (typeof decodes)[number] & { done?: boolean };
      d.done = true;
      d.resolve(image);
      await flush();
      await flush();
    },
    open: () => decodes.filter(x => !(x as { done?: boolean }).done).length,
  };
}

describe('createSourceFrameLoader', () => {
  it('decodes a lone request exactly, once', async () => {
    const h = harness();
    h.ask(10);
    expect(h.decodes.map(d => [d.request.frame, d.quality])).toEqual([[10, 'exact']]);
    await h.finish();
    expect(h.paints).toEqual([{ frame: 10, quality: 'exact' }]);
    expect(h.decodes).toHaveLength(1);
  });

  it('keeps one decode in flight and drops the requests in between', async () => {
    const h = harness();
    h.ask(1);
    for (let f = 2; f <= 50; f++) { await h.advance(16); h.ask(f); }
    expect(h.decodes).toHaveLength(1);
    expect(h.peak()).toBe(1);
    await h.finish();
    // The newest request is next, as a draft: the drag is still going.
    expect(h.decodes.map(d => [d.request.frame, d.quality])).toEqual([[1, 'exact'], [50, 'draft']]);
  });

  it('shows the exact last frame once the drag stops, and never an older one after it', async () => {
    const h = harness(100);
    h.ask(1);
    for (let f = 2; f <= 20; f++) { await h.advance(16); h.ask(f); }
    await h.finish();             // exact 1
    for (let f = 21; f <= 30; f++) { await h.advance(16); h.ask(f); }
    await h.finish();             // draft 20 -> next draft 30
    await h.finish();             // draft 30 painted; exact waits for quiet
    expect(h.open()).toBe(0);
    await h.advance(150);
    expect(h.decodes.at(-1)).toMatchObject({ request: { frame: 30 }, quality: 'exact' });
    await h.finish();
    const frames = h.paints.map(p => p.frame);
    expect(frames).toEqual([...frames].sort((a, b) => a - b));
    expect(h.paints.at(-1)).toEqual({ frame: 30, quality: 'exact' });
    await h.advance(1000);
    expect(h.open()).toBe(0);
    expect(h.peak()).toBe(1);
  });

  it('drops a draft still running when the drag stops, and starts the exact frame at once', async () => {
    const h = harness(100);
    h.ask(1);
    await h.advance(16); h.ask(2);
    await h.finish();             // exact 1 -> draft 2
    await h.advance(100);         // the drag is over while the draft decodes
    expect(h.decodes.map(d => [d.request.frame, d.quality])).toEqual([[1, 'exact'], [2, 'draft'], [2, 'exact']]);
    await h.finish();             // the dropped draft lands late: not painted
    expect(h.paints).toEqual([{ frame: 1, quality: 'exact' }]);
    await h.finish();
    expect(h.paints.at(-1)).toEqual({ frame: 2, quality: 'exact' });
    expect(h.open()).toBe(0);
  });

  it('lets an exact decode of the wanted frame finish when the drag stops', async () => {
    const h = harness(100);
    h.ask(3);
    await h.advance(500);
    expect(h.decodes).toHaveLength(1);
    await h.finish();
    expect(h.paints).toEqual([{ frame: 3, quality: 'exact' }]);
  });

  it('drops an exact decode of an older frame when the drag stops', async () => {
    const h = harness(100);
    h.ask(1);                     // exact 1 starts
    await h.advance(16); h.ask(9);
    await h.advance(100);         // quiet: exact 1 is no longer what is wanted
    expect(h.decodes.map(d => [d.request.frame, d.quality])).toEqual([[1, 'exact'], [9, 'exact']]);
    await h.finish();
    await h.finish();
    expect(h.paints).toEqual([{ frame: 9, quality: 'exact' }]);
  });

  it('does not paint a decode that was cancelled', async () => {
    const h = harness();
    h.ask(5);
    h.loader.cancel();
    await h.finish();
    expect(h.paints).toEqual([]);
    await h.advance(500);
    h.ask(6);
    await h.finish();
    expect(h.paints).toEqual([{ frame: 6, quality: 'exact' }]);
  });

  it('skips a frame it has shown, until cancel forgets it', async () => {
    // A restored timeline shows frame 0, then loading its video clears the
    // stage; asking for frame 0 again must paint it again (App cancels first).
    const h = harness();
    h.ask(0);
    await h.advance(500);
    await h.finish();
    expect(h.paints).toEqual([{ frame: 0, quality: 'exact' }]);
    await h.advance(500);
    h.ask(0);
    await h.advance(500);
    expect(h.decodes).toHaveLength(1);
    h.loader.cancel();
    h.ask(0);
    await h.advance(500);
    await h.finish();
    expect(h.paints).toEqual([{ frame: 0, quality: 'exact' }, { frame: 0, quality: 'exact' }]);
  });

  it('does not retry a failed exact decode on its own', async () => {
    const h = harness();
    h.ask(7);
    await h.finish(null);
    await h.advance(1000);
    expect(h.decodes).toHaveLength(1);
    await expect(h.loader.idle()).resolves.toBeUndefined();
  });

  it('follows a failed draft with the exact attempt, not a tight retry', async () => {
    const h = harness(100);
    h.ask(1);
    await h.advance(16); h.ask(2);
    await h.finish();            // exact 1 -> draft 2
    await h.finish(null);        // draft fails while the drag is still on
    expect(h.open()).toBe(0);
    await h.advance(200);
    expect(h.decodes.at(-1)).toMatchObject({ request: { frame: 2 }, quality: 'exact' });
  });
});
