import { describe, expect, it } from 'vitest';
import { audioCorrection, JUMP_S, MAX_NUDGE, NUDGE_PER_S, SETTLED_S } from './usePreviewAudio';

describe('audioCorrection', () => {
  it('leaves a drift of about a frame alone', () => {
    expect(audioCorrection(0)).toEqual({ seek: false, rate: 1 });
    expect(audioCorrection(SETTLED_S)).toEqual({ seek: false, rate: 1 });
  });

  it('plays the sound slower when ahead and faster when behind, more for a larger drift', () => {
    expect(audioCorrection(0.1)).toEqual({ seek: false, rate: 1 - 0.1 * NUDGE_PER_S });
    expect(audioCorrection(-0.1)).toEqual({ seek: false, rate: 1 + 0.1 * NUDGE_PER_S });
    expect(audioCorrection(-0.06).rate).toBeLessThan(audioCorrection(-0.1).rate);
  });

  it('never leans past the limit', () => {
    expect(audioCorrection(-(JUMP_S - 0.01)).rate).toBeCloseTo(1 + MAX_NUDGE);
    expect(audioCorrection(JUMP_S - 0.01).rate).toBeCloseTo(1 - MAX_NUDGE);
  });

  it('moves the sound for a real gap', () => {
    expect(audioCorrection(JUMP_S + 0.01).seek).toBe(true);
    expect(audioCorrection(-5).seek).toBe(true);
  });
});
