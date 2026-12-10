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
    const gone = path.join(venv, 'bin', 'python3');
    await fs.mkdir(path.dirname(gone));
    await fs.symlink(path.join(venv, 'removed-python'), gone);
    expect(await staleVenvReason(venv, gone, async () => null, { retryDelayMs: 0 })).toMatch(/interpreter is gone/);
  });

  it('is kept when an interpreter that is there fails a probe, and retried', async () => {
    const probe = vi.fn<(command: string) => Promise<string | null>>().mockResolvedValueOnce(null).mockResolvedValue('3.14');
    expect(await staleVenvReason(venv, 'py', probe, { retryDelayMs: 0, interpreterExists: async () => true })).toBeNull();
    expect(probe).toHaveBeenCalledTimes(2);
    const failing = vi.fn(async () => null);
    expect(await staleVenvReason(venv, 'py', failing, { retryDelayMs: 0, interpreterExists: async () => true })).toBeNull();
    expect(failing).toHaveBeenCalledTimes(3);
  });

  it('probes Python without the variables that point it elsewhere', async () => {
    const { pythonProbeEnv, getPythonVersion } = await import('./utils');
    expect(pythonProbeEnv({ PATH: '/bin', PYTHONHOME: '/x', PYTHONPATH: '/y', pythonnousersite: '1', VIRTUAL_ENV: '/v', HOME: '/h' }))
      .toEqual({ PATH: '/bin', HOME: '/h' });
    const previous = process.env.PYTHONHOME;
    process.env.PYTHONHOME = path.join(venv, 'not-a-python-home');
    try {
      const host = await getPythonVersion('python3');
      if (host !== null) expect(host).toMatch(/^3\.\d+$/);
    } finally {
      if (previous === undefined) delete process.env.PYTHONHOME; else process.env.PYTHONHOME = previous;
    }
  });

  it('must be rebuilt when it runs an unsupported Python', async () => {
    await fs.writeFile(path.join(venv, 'pyvenv.cfg'), 'version = 3.11.2\n');
    expect(await staleVenvReason(venv, 'py', async () => '3.11')).toMatch(/does not support/);
  });
});
