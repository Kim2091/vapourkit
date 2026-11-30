import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ rendering: false, building: false, pip: null as string | null }));

vi.mock('electron', () => ({ app: { isPackaged: true, getName: () => 'Vapourkit', getPath: () => '/tmp' }, shell: { showItemInFolder: vi.fn() } }));
vi.mock('./logger', () => ({ logger: new Proxy({}, { get: () => vi.fn() }) }));
vi.mock('./videoHandlers', () => ({ isRenderActive: () => state.rendering }));
vi.mock('./modelHandlers', () => ({ isModelOperationActive: () => state.building }));
vi.mock('./pip', () => ({ pipLockHolder: () => state.pip }));
vi.mock('./updateChecker', () => ({ getLastFoundRelease: () => null }));

import { checksumFor, installBlocker } from './appUpdater';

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
