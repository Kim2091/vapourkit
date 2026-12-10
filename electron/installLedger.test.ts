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

import { clearUpdateReport, emptyReportDraft, mergeUpdateReport, readUpdateReport, recordFilesBesideApp } from './installLedger';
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
    recordFilesBesideApp(files, '2.2.0');
    expect(await readUpdateReport()).toBeNull();
    await mergeUpdateReport(emptyReportDraft(), '2.2.0-RC2', '2.2.0');
    expect((await readUpdateReport())?.besideApp).toEqual(files);
    // Only the report itself is stored in update-report.json.
    expect((await fs.readJson(path.join(dir, 'update-report.json'))).besideApp).toBeUndefined();
  });

  it('does not show it with the report of another update, and clears it with the report', async () => {
    recordFilesBesideApp(files, '2.2.0');
    await mergeUpdateReport(emptyReportDraft(), '2.2.0', '2.2.1');
    expect((await readUpdateReport())?.besideApp).toBeUndefined();
    await clearUpdateReport();
    expect(await fs.pathExists(path.join(dir, 'update-files-beside-app.json'))).toBe(false);
  });
});
