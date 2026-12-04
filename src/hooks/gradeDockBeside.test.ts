import { describe, it, expect } from 'vitest';
import { gradeDockBeside } from './useGradeWorkspace';

/** The pane a grade has: the window less the app rail and the folded settings strip. */
const pane = (windowWidth: number) => windowWidth - 63 - 34;

describe('gradeDockBeside', () => {
  it('stands the controls beside the picture on an ultrawide window', () => {
    expect(gradeDockBeside(pane(2560), 1080, 16 / 9)).toBe(true);
    expect(gradeDockBeside(pane(3440), 1440, 16 / 9)).toBe(true);
    expect(gradeDockBeside(pane(5120), 1440, 16 / 9)).toBe(true);
  });

  it('stands the controls beside the picture for a 21:9 video on a 21:9 window (even with timeline open)', () => {
    expect(gradeDockBeside(pane(3440), 1440, 3440 / 1440, 148)).toBe(true);
    expect(gradeDockBeside(pane(2560), 1080, 3440 / 1440, 148)).toBe(true);
    expect(gradeDockBeside(pane(2752), 1152, 3440 / 1440, 148)).toBe(true);
  });

  it('keeps the dock below on 16:9 windows, where the picture uses the width', () => {
    for (const [w, h] of [[1200, 675], [1600, 900], [1920, 1080], [2560, 1440], [3840, 2160]]) {
      expect(gradeDockBeside(pane(w), h, 16 / 9)).toBe(false);
    }
  });

  it('keeps the dock below when the scopes would lose their column', () => {
    // A 3:2 DVD frame on a 1440p window: beside would fit the picture but not the scopes.
    expect(gradeDockBeside(pane(2560), 1440, 3 / 2)).toBe(false);
  });
});
