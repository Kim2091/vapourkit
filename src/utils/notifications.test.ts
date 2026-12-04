import { describe, it, expect } from 'vitest';
import { splitNotificationMessage } from './notifications';

describe('splitNotificationMessage', () => {
  it('keeps short single-line messages concise without extra details', () => {
    const result = splitNotificationMessage('Crop dimensions must be divisible by 2.');
    expect(result).toEqual({
      summary: 'Crop dimensions must be divisible by 2.',
      details: null,
    });
  });

  it('strips Electron IPC and VapourSynth prefixes', () => {
    const result = splitNotificationMessage(
      "Error invoking remote method 'preview-open': Error: VapourSynth Error: Missing plugin vsmlrt",
    );
    expect(result).toEqual({
      summary: 'Missing plugin vsmlrt',
      details: null,
    });
  });

  it('extracts the Python exception from a multi-line vspipe traceback and keeps full details', () => {
    const raw = [
      'Script evaluation failed:',
      'Python exception: Crop: output width 1919 must be a multiple of 2 for this pixel format.',
      'Traceback (most recent call last):',
      '  File "preview.vpy", line 42, in <module>',
      'ValueError: Crop: output width 1919 must be a multiple of 2 for this pixel format.',
    ].join('\n');

    const result = splitNotificationMessage(raw);
    expect(result.summary).toBe(
      'Crop: output width 1919 must be a multiple of 2 for this pixel format.',
    );
    expect(result.details).toBe(raw);
  });

  it('caps very long single-line errors at 220 characters and exposes full text in details', () => {
    const raw = 'A'.repeat(300);
    const result = splitNotificationMessage(raw);
    expect(result.summary.length).toBeLessThanOrEqual(220);
    expect(result.summary.endsWith('…')).toBe(true);
    expect(result.details).toBe(raw);
  });
});
