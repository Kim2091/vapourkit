import * as fs from 'fs-extra';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { dir } = vi.hoisted(() => {
  const nodePath = require('path') as typeof import('path');
  const nodeOs = require('os') as typeof import('os');
  return { dir: nodePath.join(nodeOs.tmpdir(), `vk-ledger-test-${process.pid}`) };
});

vi.mock('./constants', () => ({ PATHS: { CONFIG: dir } }));
vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import {
  clearUpdateReport, emptyReportDraft, markUpdateReportSeen, mergeUpdateReport, mergedReport, readUpdateReport, recordFilesBesideApp,
} from './installLedger';
import type { FilesBesideApp } from './ipc/types';

const files: FilesBesideApp = {
  folder: 'C:\\Apps\\Vapourkit',
  restored: ['models', 'output'],
  renamed: [{ name: 'notes.txt', as: 'notes (before update).txt' }],
  kept: [],
  keptIn: null,
  backupKeptIn: null,
};

describe('update report: files beside the exe', () => {
  beforeEach(async () => { await fs.remove(dir); await fs.ensureDir(dir); });
  afterEach(async () => { await fs.remove(dir); });

  it('joins what an old swap moved to the report of the same update, whichever is written first', async () => {
    recordFilesBesideApp(files, '2.2.0-RC2', '2.2.0');
    await mergeUpdateReport(emptyReportDraft(), '2.2.0-RC2', '2.2.0');
    const report = await readUpdateReport();
    expect(report?.besideApp).toEqual(files);
    expect(report?.fromVersion).toBe('2.2.0-RC2');
    // Only the report itself is stored in update-report.json.
    expect((await fs.readJson(path.join(dir, 'update-report.json'))).besideApp).toBeUndefined();
  });

  it('does not show it with the report of another update, and clears it with the report', async () => {
    recordFilesBesideApp(files, '2.2.0-RC2', '2.2.0');
    await mergeUpdateReport(emptyReportDraft(), '2.2.0', '2.2.1');
    expect((await readUpdateReport())?.besideApp).toBeUndefined();
    await clearUpdateReport();
    expect(await fs.pathExists(path.join(dir, 'update-files-beside-app.json'))).toBe(false);
  });

  it('starts the report itself, so an install that was never set up still shows where the files went', async () => {
    // No set-up launch writes a report for this update (dependencyManager
    // only does once setup is complete and the stored version changed).
    recordFilesBesideApp(files, '2.2.0-RC2', '2.2.0');
    const report = await readUpdateReport();
    expect(report).toMatchObject({ fromVersion: '2.2.0-RC2', toVersion: '2.2.0', seen: false, besideApp: files });
    // Nothing is claimed about the data folder: this launch did not bring one up to date.
    expect(report?.dataFolderKept).toBe(false);
    expect(report?.templatesUpdated).toEqual([]);
  });

  it('keeps the report through a later set-up launch, which says the data folder was kept', async () => {
    recordFilesBesideApp(files, '2.2.0-RC2', '2.2.0');
    await mergeUpdateReport({ ...emptyReportDraft(), templatesUpdated: ['Tweak.vkfilter'] }, '2.2.0-RC2', '2.2.0');
    const report = await readUpdateReport();
    expect(report).toMatchObject({ fromVersion: '2.2.0-RC2', toVersion: '2.2.0', seen: false, dataFolderKept: true, besideApp: files });
    expect(report?.templatesUpdated).toEqual(['Tweak.vkfilter']);
  });

  it('extends an older report that was never cleared rather than losing the files', async () => {
    await mergeUpdateReport({ ...emptyReportDraft(), pluginsUpdated: ['akarin'] }, '2.1.0', '2.2.0-RC2');
    await markUpdateReportSeen();
    recordFilesBesideApp(files, '2.2.0-RC2', '2.2.0');
    const report = await readUpdateReport();
    expect(report).toMatchObject({ fromVersion: '2.1.0', toVersion: '2.2.0', seen: false, besideApp: files, pluginsUpdated: ['akarin'] });
    // That older report came from a set-up launch.
    expect(report?.dataFolderKept).toBe(true);
  });

  it('does not touch a report this update already has', async () => {
    await mergeUpdateReport(emptyReportDraft(), '2.2.0-RC2', '2.2.0');
    await markUpdateReportSeen();
    recordFilesBesideApp(files, '2.2.0-RC2', '2.2.0');
    expect(await readUpdateReport()).toMatchObject({ seen: true, dataFolderKept: true, besideApp: files });
    expect((await fs.readJson(path.join(dir, 'update-report.json'))).besideApp).toBeUndefined();
  });

  it('treats a report from before dataFolderKept as a set-up one', () => {
    const old = { ...mergedReport(null, emptyReportDraft(), '2.1.0', '2.2.0-RC1', true) };
    delete old.dataFolderKept;
    expect(mergedReport(old, emptyReportDraft(), '2.2.0-RC1', '2.2.0', false).dataFolderKept).toBe(true);
    expect(mergedReport(null, emptyReportDraft(), '2.2.0-RC1', '2.2.0', false).dataFolderKept).toBe(false);
  });
});
