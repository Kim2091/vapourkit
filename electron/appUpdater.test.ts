import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ rendering: false, building: false, pip: null as string | null }));

vi.mock('electron', () => ({ app: { isPackaged: true, getName: () => 'Vapourkit', getPath: () => '/tmp' }, shell: { showItemInFolder: vi.fn() } }));
vi.mock('./logger', () => ({ logger: new Proxy({}, { get: () => vi.fn() }) }));
vi.mock('./videoHandlers', () => ({ isRenderActive: () => state.rendering }));
vi.mock('./modelHandlers', () => ({ isModelOperationActive: () => state.building }));
vi.mock('./pip', () => ({ pipLockHolder: () => state.pip }));
vi.mock('./updateChecker', () => ({ getLastFoundRelease: () => null }));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { checksumFor, filesNotPutBackNotice, installBlocker, plannedRenames } from './appUpdater';

describe('checksumFor', () => {
  const hashA = 'a'.repeat(64);
  const hashB = 'B'.repeat(64);
  const sums = `${hashA}  Vapourkit-2.2.0-SETUP.exe\r\n${hashB} *Vapourkit-2.2.0-PORTABLE.7z\n\n`;

  it('finds a file in sha256sum output, text or binary mode', () => {
    expect(checksumFor(sums, 'Vapourkit-2.2.0-SETUP.exe')).toBe(hashA);
    expect(checksumFor(sums, 'Vapourkit-2.2.0-PORTABLE.7z')).toBe(hashB.toLowerCase());
  });

  it('returns null for a file it does not list', () => {
    expect(checksumFor(sums, 'Vapourkit-2.2.0-x86_64.AppImage')).toBeNull();
    expect(checksumFor(sums, 'PORTABLE.7z')).toBeNull();
  });
});

describe('installBlocker', () => {
  beforeEach(() => Object.assign(state, { rendering: false, building: false, pip: null }));

  it('is null when nothing is running', () => {
    expect(installBlocker()).toBeNull();
  });

  it('names a render, an engine build, or a pip run', () => {
    state.rendering = true;
    expect(installBlocker()).toMatch(/video is being processed/);
    state.rendering = false;
    state.building = true;
    expect(installBlocker()).toMatch(/engine is being built/);
    state.building = false;
    state.pip = 'Plugin install';
    expect(installBlocker()).toBe('Plugin install is changing the Python environment');
  });
});

describe('filesNotPutBackNotice', () => {
  const base = { folder: 'C:\\Apps\\Vapourkit', restored: ['models'], renamed: [], kept: [] as string[], keptIn: null as string | null, backupKeptIn: null as string | null };

  it('says nothing when every file went back (the update notice lists them)', () => {
    expect(filesNotPutBackNotice(base)).toBeNull();
  });

  it('names the folder holding the files that could not go back', () => {
    const keptIn = 'C:\\Apps\\Vapourkit\\.vapourkit-update\\kept-2026-12-10-07-30-00';
    const notice = filesNotPutBackNotice({ ...base, kept: ['output'], keptIn });
    expect(notice?.detail).toContain(keptIn);
    expect(notice?.detail).toContain('output');
    expect(notice?.detail).toMatch(/Nothing was deleted/);
  });

  it('names the kept backup folder when files could not be moved at all', () => {
    const backupKeptIn = 'C:\\Apps\\Vapourkit\\.vapourkit-update\\kept-2026-12-10-07-30-00-backup';
    expect(filesNotPutBackNotice({ ...base, backupKeptIn })?.detail).toContain(backupKeptIn);
  });
});

describe('plannedRenames', () => {
  it('lists what the new swap puts back renamed once confirmed, for the update notice', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-plan-'));
    try {
      const plan = path.join(dir, 'plan.json');
      expect(plannedRenames({ plan })).toEqual([]);
      fs.writeFileSync(plan, `﻿${JSON.stringify({ moveOut: ['Vapourkit.exe', 'README.txt'], keepAside: [{ name: 'README.txt', as: 'README (before update).txt' }] })}`);
      expect(plannedRenames({ plan })).toEqual([{ name: 'README.txt', as: 'README (before update).txt' }]);
      fs.writeFileSync(plan, '{not json');
      expect(plannedRenames({ plan })).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
