import { beforeEach, describe, expect, it, vi } from 'vitest';

const { runCommand, downloadToFile, pathExists } = vi.hoisted(() => ({
  runCommand: vi.fn(),
  downloadToFile: vi.fn(),
  pathExists: vi.fn(),
}));

vi.mock('../logger', () => ({ logger: { dependency: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
// uv is only used on Linux and macOS, but this suite also runs on Windows
vi.mock('../platform/host', async (original) => ({ ...(await original<typeof import('../platform/host')>()), HOST: 'linux' }));
vi.mock('../utils', () => ({ runCommand }));
vi.mock('../download', () => ({ downloadToFile }));
vi.mock('fs-extra', () => ({
  pathExists,
  remove: vi.fn(async () => undefined),
  ensureDir: vi.fn(async () => undefined),
  chmod: vi.fn(async () => undefined),
  move: vi.fn(async () => undefined),
  readdir: vi.fn(async () => []),
}));

import {
  MANAGED_PYTHON_MINOR,
  ensureManagedPython,
  managedPythonPaths,
  uvAssetFor,
  uvEnvironment,
  uvFindArgs,
  uvInstallArgs,
} from './managedPython';
import { PYTHON_VERSION } from '../constants';

describe('managed Python', () => {
  beforeEach(() => {
    runCommand.mockReset();
    downloadToFile.mockReset();
    pathExists.mockReset();
  });

  it('is the minor version Windows embeds, so both read the same lock column', () => {
    expect(PYTHON_VERSION.startsWith(`${MANAGED_PYTHON_MINOR}.`)).toBe(true);
  });

  it('keeps uv and its Pythons inside the data folder', () => {
    const paths = managedPythonPaths('/data');
    for (const value of Object.values(paths)) expect(value.startsWith('/data/')).toBe(true);
  });

  it('pins a checksummed uv for x64 Linux and Apple Silicon only', () => {
    const x64 = uvAssetFor('x64');
    expect(x64?.url).toMatch(/^https:\/\/github\.com\/astral-sh\/uv\/releases\/download\/[\d.]+\/uv-x86_64-unknown-linux-musl\.tar\.gz$/);
    expect(x64?.sha256).toMatch(/^[a-f0-9]{64}$/);
    const mac = uvAssetFor('arm64', 'darwin');
    expect(mac?.url).toMatch(/\/uv-aarch64-apple-darwin\.tar\.gz$/);
    expect(mac?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(uvAssetFor('arm64')).toBeNull();
    expect(uvAssetFor('x64', 'darwin')).toBeNull();
    expect(uvAssetFor('x64', 'win32')).toBeNull();
  });

  it('runs uv with none of the user\'s uv settings and nothing outside the data folder', () => {
    const paths = managedPythonPaths('/data');
    const env = uvEnvironment(paths, { PATH: '/usr/bin', HOME: '/home/u', UV_INDEX_URL: 'https://elsewhere', UV_PYTHON_INSTALL_DIR: '/home/u/py' });
    expect(env.PATH).toBe('/usr/bin');
    expect(env.UV_INDEX_URL).toBeUndefined();
    expect(env.UV_PYTHON_INSTALL_DIR).toBe(paths.pythonDir);
    expect(env.UV_CACHE_DIR).toBe(paths.cacheDir);
    expect(env.UV_NO_CONFIG).toBe('1');
    expect(env.UV_PYTHON_INSTALL_BIN).toBe('0');
    expect(uvInstallArgs()).toContain('--no-bin');
    expect(env.UV_PYTHON_PREFERENCE).toBe('only-managed');
    expect(uvFindArgs()).not.toContain('--managed-python');
  });

  it('returns the interpreter uv reports inside its install folder', async () => {
    pathExists.mockResolvedValue(true);
    const python = '/data/python-runtime/cpython-3.13.9-linux-x86_64-gnu/bin/python3.13';
    runCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
      .mockResolvedValueOnce({ stdout: `${python}\n`, stderr: '' });
    await expect(ensureManagedPython('/data', 'x64')).resolves.toBe(python);
    expect(downloadToFile).not.toHaveBeenCalled();
    expect(runCommand.mock.calls[0][1]).toEqual(uvInstallArgs());
  });

  it('refuses an interpreter outside its install folder', async () => {
    pathExists.mockResolvedValue(true);
    runCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
      .mockResolvedValueOnce({ stdout: '/usr/bin/python3.13\n', stderr: '' });
    await expect(ensureManagedPython('/data', 'x64')).rejects.toThrow(/did not report a Python inside/);
  });

  it('downloads uv against its checksum when it is not there yet', async () => {
    pathExists.mockResolvedValue(false);
    runCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '' }) // tar
      .mockResolvedValueOnce({ stdout: '', stderr: '' }) // install
      .mockResolvedValueOnce({ stdout: '/data/python-runtime/cpython/bin/python3.13', stderr: '' });
    await ensureManagedPython('/data', 'x64');
    expect(downloadToFile).toHaveBeenCalledWith(
      uvAssetFor('x64')!.url,
      expect.stringMatching(/^\/data\/tools\//),
      expect.objectContaining({ expectedSha256: uvAssetFor('x64')!.sha256 }),
    );
  });

  it('throws on an architecture with no pinned uv, so setup falls back to the host Python', async () => {
    pathExists.mockResolvedValue(false);
    await expect(ensureManagedPython('/data', 'arm64')).rejects.toThrow(/no uv build for arm64/);
  });
});
