import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FilesBesideAppSection } from './UpdateReportModal';
import type { FilesBesideApp } from '../electron';

const base: FilesBesideApp = {
  folder: 'C:\\Apps\\Vapourkit',
  restored: ['models', 'output'],
  renamed: [{ name: 'notes.txt', as: 'notes (before update).txt' }],
  kept: [],
  keptIn: null,
  backupKeptIn: null,
};
const render = (files: FilesBesideApp) => renderToStaticMarkup(createElement(FilesBesideAppSection, { files }));

describe('files beside the exe in the update notice', () => {
  it('says they were all moved back when they were', () => {
    const html = render(base);
    expect(html).toContain('They were all moved back.');
    expect(html).toContain('Put back where they were');
    expect(html).toContain('Put back under a new name');
    expect(html).not.toContain('could not');
  });

  it('never claims all were kept when some were not, and names where they are', () => {
    const keptIn = 'C:\\Apps\\Vapourkit\\.vapourkit-update\\kept-2026-12-10-07-30-00';
    const html = render({ ...base, kept: ['my video.mkv'], keptIn });
    expect(html).not.toContain('They were all moved back.');
    expect(html).toContain('nothing was deleted');
    expect(html).toContain(keptIn);
    expect(html).toContain('my video.mkv');
  });

  it('names the kept backup folder when files could not be moved at all', () => {
    const backupKeptIn = 'C:\\Apps\\Vapourkit\\.vapourkit-update\\kept-2026-12-10-07-30-00-backup';
    const html = render({ ...base, backupKeptIn });
    expect(html).not.toContain('They were all moved back.');
    expect(html).toContain(backupKeptIn);
  });
});
