import { describe, expect, it } from 'vitest';
import { audioCorrection, JUMP_S, LARGE_S, NUDGE_LARGE, NUDGE_SMALL, SETTLED_S } from './usePreviewAudio';

describe('audioCorrection', () => {
  it('leaves a drift of about a frame alone', () => {
    expect(audioCorrection(0)).toEqual({ seek: false, rate: 1 });
    expect(audioCorrection(SETTLED_S)).toEqual({ seek: false, rate: 1 });
  });

  it('plays the sound slower when ahead and faster when behind', () => {
    expect(audioCorrection(0.05)).toEqual({ seek: false, rate: 1 - NUDGE_SMALL });
    expect(audioCorrection(-0.05)).toEqual({ seek: false, rate: 1 + NUDGE_SMALL });
  });

  it('leans harder on a larger drift, in a fixed step', () => {
    expect(audioCorrection(-(LARGE_S + 0.01))).toEqual({ seek: false, rate: 1 + NUDGE_LARGE });
    expect(audioCorrection(LARGE_S + 0.01)).toEqual({ seek: false, rate: 1 - NUDGE_LARGE });
  });

  it('moves the sound for a real gap', () => {
    expect(audioCorrection(JUMP_S + 0.01).seek).toBe(true);
    expect(audioCorrection(-5).seek).toBe(true);
  });
});
