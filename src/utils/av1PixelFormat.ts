// src/utils/av1PixelFormat.ts
//
// CPU AV1 (SVT-AV1-Essential) always writes 10-bit 4:2:0 (pixelFormatFixFor
// in electron/ffmpegPipeArgs.ts). While it is chosen the Pixel Format menu
// shows and keeps that; the format picked before comes back when another
// encoder or codec is chosen.

import type { SimpleEncoding } from '../../electron/encodingSettings';

/** What CPU AV1 always writes, as a processing format. */
export const ESSENTIAL_AV1_FORMAT = 'vs.YUV420P10';

export function isEssentialAv1(simple: Pick<SimpleEncoding, 'codec' | 'encoder'>): boolean {
  return simple.codec === 'av1' && simple.encoder === 'software';
}

/**
 * What a change of codec or encoder does to the processing format: `set` is
 * the format to switch to (none when it stays), `remembered` the choice to
 * bring back when CPU AV1 is left.
 */
export function av1PixelFormatStep(params: {
  from: Pick<SimpleEncoding, 'codec' | 'encoder'>;
  to: Pick<SimpleEncoding, 'codec' | 'encoder'>;
  processingFormat: string;
  remembered: string | null;
}): { set?: string; remembered: string | null } {
  const before = isEssentialAv1(params.from);
  const after = isEssentialAv1(params.to);
  if (!before && after) {
    if (params.processingFormat === ESSENTIAL_AV1_FORMAT) return { remembered: null };
    return { set: ESSENTIAL_AV1_FORMAT, remembered: params.processingFormat };
  }
  if (before && !after) {
    // ProRes picks its own format; a format changed some other way stays.
    const restore = params.to.codec !== 'prores' && params.remembered && params.processingFormat === ESSENTIAL_AV1_FORMAT;
    return restore ? { set: params.remembered!, remembered: null } : { remembered: null };
  }
  return { remembered: params.remembered };
}
