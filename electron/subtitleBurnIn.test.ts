import { describe, expect, it } from 'vitest';
import * as path from 'path';
import { burnInFontsDirFor, fontAttachmentsOf, fontDumpBatches, textBurnInGraph } from './subtitleBurnIn';

describe('writing out many fonts', () => {
  it('splits them into runs that stay well inside the Windows command-line limit', () => {
    const fonts = Array.from({ length: 450 }, (_, index) => ({ index, ext: 'ttf' }));
    const batches = fontDumpBatches(fonts);
    expect(batches.map(batch => batch.length)).toEqual([200, 200, 50]);
    expect(batches.flat()).toEqual(fonts);
    const longest = Math.max(...batches.map(batch => batch.map(font => `-dump_attachment:t:${font.index} font${font.index}.${font.ext}`).join(' ').length));
    expect(longest).toBeLessThan(10000);
    expect(fontDumpBatches([])).toEqual([]);
  });
});

describe('fonts for a burned-in styled track', () => {
  it('finds the font attachments and their place among the attachments', () => {
    const json = JSON.stringify({ streams: [
      { index: 6, codec_type: 'attachment', tags: { filename: 'Funimitation.ttf', mimetype: 'font/ttf' } },
      { index: 7, codec_type: 'attachment', tags: { filename: 'cover.jpg', mimetype: 'image/jpeg' } },
      { index: 8, codec_type: 'attachment', tags: { filename: 'Title', mimetype: 'application/vnd.ms-opentype' } },
      { index: 9, codec_type: 'attachment', tags: { filename: 'Sans.OTF', mimetype: 'application/octet-stream' } },
    ] });
    expect(fontAttachmentsOf(json)).toEqual([
      { index: 0, ext: 'ttf' },
      { index: 2, ext: 'otf' },
      { index: 3, ext: 'otf' },
    ]);
  });

  it('finds none in a file without attachments or in output it cannot read', () => {
    expect(fontAttachmentsOf(JSON.stringify({ streams: [{ index: 0, codec_type: 'audio' }] }))).toEqual([]);
    expect(fontAttachmentsOf('not json')).toEqual([]);
    expect(fontAttachmentsOf('{}')).toEqual([]);
  });

  it('keeps the fonts beside the script, where cleanup finds the run\'s .burn. files', () => {
    const script = path.join('tmp', 'VSR_1.vpy');
    expect(burnInFontsDirFor(script)).toBe(path.join('tmp', 'VSR_1.vpy.burn.fonts'));
  });

  it('points libass at the fonts by the folder\'s bare name', () => {
    const graph = textBurnInGraph({ kind: 'text', file: 'C:/tmp/VSR_1.vpy.burn.ass', delayMs: 0, fontsDir: 'C:/tmp/VSR_1.vpy.burn.fonts' }, 0, null);
    expect(graph).toBe('[0:v]subtitles=filename=VSR_1.vpy.burn.ass:fontsdir=VSR_1.vpy.burn.fonts[vkburn]');
  });
});
