import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => os.tmpdir(), getPath: () => os.tmpdir(), getVersion: () => '0.0.0' } }));
vi.mock('./logger', () => ({ logger: new Proxy({}, { get: () => () => {} }) }));

import { readVenvCreatedVersion, staleVenvReason } from './venvHealth';

describe('venv health', () => {
  let venv: string;
  beforeEach(async () => {
    venv = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-venv-'));
    await fs.writeFile(path.join(venv, 'pyvenv.cfg'), 'home = /usr/bin\nversion = 3.14.10\nexecutable = /usr/bin/python3.14\n');
  });
  afterEach(async () => {
    await fs.rm(venv, { recursive: true, force: true });
  });

  it('reads the creating Python from pyvenv.cfg', async () => {
    expect(await readVenvCreatedVersion(venv)).toBe('3.14');
    expect(await readVenvCreatedVersion(path.join(venv, 'missing'))).toBeUndefined();
  });

  it('is usable while it runs the Python it was made with', async () => {
    expect(await staleVenvReason(venv, 'py', async () => '3.14')).toBeNull();
  });

  it('must be rebuilt after a host Python upgrade, or when the interpreter is gone', async () => {
    expect(await staleVenvReason(venv, 'py', async () => '3.15')).toMatch(/created with Python 3\.14 but now runs Python 3\.15/);
    expect(await staleVenvReason(venv, 'py', async () => null)).toMatch(/no longer starts/);
  });

  it('must be rebuilt when it runs an unsupported Python', async () => {
    await fs.writeFile(path.join(venv, 'pyvenv.cfg'), 'version = 3.11.2\n');
    expect(await staleVenvReason(venv, 'py', async () => '3.11')).toMatch(/does not support/);
  });
});
