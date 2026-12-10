import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FilesBesideAppSection, UpdateSummary } from './UpdateReportModal';
import type { FilesBesideApp, SettingsResetInfo, UpdateReport } from '../electron';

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

describe('the update notice\'s summary', () => {
  const report: UpdateReport = {
    fromVersion: '2.2.0-RC2', toVersion: '2.2.0', createdAt: '2026-12-10T09:14:00.000Z', seen: false,
    templatesAdded: [], templatesUpdated: [], templatesRemoved: [], packagesInstalled: [], pluginsUpdated: [],
    scriptsUpdated: [], scriptsKept: [],
  };
  const summary = (r: UpdateReport, settingsReset: SettingsResetInfo | null = null) =>
    renderToStaticMarkup(createElement(UpdateSummary, { report: r, settingsReset }));

  it('says nothing was set up again when a set-up data folder was kept', () => {
    const html = summary({ ...report, dataFolderKept: true });
    expect(html).toContain('Updated from 2.2.0-RC2. Nothing was set up again.');
    expect(html).toContain('The data folder was kept as it was');
    // Reports from before the field were all from set-up launches.
    expect(summary(report)).toContain('Nothing was set up again.');
  });

  it('claims nothing about the data folder for an install that was not set up when it updated', () => {
    const html = summary({ ...report, dataFolderKept: false });
    expect(html).toContain('Updated from 2.2.0-RC2.');
    expect(html).not.toContain('Nothing was set up again');
    expect(html).not.toContain('data folder');
  });

  it('agrees with the Settings reset message: never says the settings were kept when they were reset', () => {
    const setAsideTo = 'C:\\Apps\\Vapourkit\\data\\config\\app-config.unreadable-1796915039155.json';
    const configFile = 'C:\\Apps\\Vapourkit\\data\\config\\app-config.json';
    const html = summary({ ...report, dataFolderKept: true }, { setAsideTo, configFile });
    expect(html).toContain('Your settings file could not be read, so settings started from the defaults');
    expect(html).toContain(setAsideTo);
    expect(html).not.toContain('your settings, workflows');
    expect(html).toContain('The rest of the data folder was kept as it was: your workflows');

    const leftInPlace = summary({ ...report, dataFolderKept: true }, { setAsideTo: null, configFile });
    expect(leftInPlace).toContain(`The settings file <span class="font-mono break-all select-text">${configFile}</span> was left as it is.`);
  });
});

describe('files the new update renamed', () => {
  it('says why they were renamed, without talking about the old update', () => {
    const html = render({ ...base, restored: [] });
    expect(html).toContain('same names as some of yours');
    expect(html).not.toContain('version you updated from');
  });
});
