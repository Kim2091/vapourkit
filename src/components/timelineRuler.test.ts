import { describe, expect, it } from 'vitest';
import { rulerTicks, timelineTimecode } from './TimelinePanel';

describe('the timeline ruler', () => {
  it('labels whole seconds at 23.976 fps as those seconds', () => {
    const fps = 24000 / 1001;
    // 10 s apart: about 8 px a second, so a label needs about 10 s.
    const { ticks } = rulerTicks(0.35, fps, 0, 2000);
    const labels = ticks.map(tick => tick.label);
    expect(labels.slice(0, 7)).toEqual(['00:00', '00:10', '00:20', '00:30', '00:40', '00:50', '01:00']);
    // Each sits on the first frame at or after its moment.
    expect(ticks[3].frame).toBe(720);
    expect(ticks[3].frame / fps).toBeGreaterThanOrEqual(30);
    expect((ticks[3].frame - 1) / fps).toBeLessThan(30);
  });

  it('keeps whole frame rates on their frames', () => {
    const { ticks } = rulerTicks(4, 24, 0, 1000);
    expect(ticks.slice(0, 3).map(tick => [tick.frame, tick.label])).toEqual([[0, '00:00'], [24, '00:01'], [48, '00:02']]);
  });

  it('labels single frames at the finest scale', () => {
    const { ticks } = rulerTicks(24, 24, 0, 400);
    expect(ticks.slice(0, 3).map(tick => tick.label)).toEqual(['00:00:00', '00:00:04', '00:00:08']);
    expect(timelineTimecode(720, 24000 / 1001)).toBe('00:30');
    expect(timelineTimecode(719, 24000 / 1001)).toBe('00:29');
  });
});
