// electron/pythonEnv/managedPython.ts
//
// The Python the Linux and macOS venv is built from: a standalone CPython that uv
// downloads into the data folder, rather than whatever the host has.
//
// With the host's Python, every distribution brought its own version (3.12 to
// 3.14, each needing its own lock and wheel checks), python3-venv had to be
// installed by hand on some, and a rolling distribution's upgrade left the
// venv pointing at an interpreter that had moved on (venvHealth.ts). A
// managed interpreter is the same minor version Windows embeds, only changes
// when Vapourkit does, and lives where nothing else updates it.
//
// uv is pinned with its checksum. It verifies the Python it downloads against
// the checksums built into that uv release, so pinning uv pins the Python.
// It installs only into the data folder: no executables in ~/.local/bin, no
// user or project uv config read.

import { posix as path } from 'path';
import * as fs from 'fs-extra';
import { downloadToFile } from '../download';
import { logger } from '../logger';
import { PYTHON_VERSION } from '../constants';
import { runCommand } from '../utils';
import { HOST } from '../platform/host';

export const UV_VERSION = '0.13.10';

/** Release assets by platform and Node architecture. The musl build is static, so it runs on any distribution. */
const UV_ASSETS: Partial<Record<string, { name: string; sha256: string }>> = {
  'darwin-arm64': {
    name: 'uv-aarch64-apple-darwin',
    sha256: 'e419bf07533bdbf48795fc793601c834dd79db57a8c49ce8e25cfe3a8639958d',
  },
  'linux-x64': {
    name: 'uv-x86_64-unknown-linux-musl',
    sha256: '5597970380083a340b7983af05a84824b4db1c62b7059c796935b7fd6dc95fd2',
  },
};

/** The Python X.Y to install: the one Windows embeds, so both use the same lock column. */
export const MANAGED_PYTHON_MINOR = PYTHON_VERSION.split('.').slice(0, 2).join('.');

export interface ManagedPythonPaths {
  /** uv itself */
  uvDir: string;
  uv: string;
  /** Where uv puts the interpreters it installs */
  pythonDir: string;
  /** uv's download cache, removed after an install */
  cacheDir: string;
}

export function managedPythonPaths(dataDir: string): ManagedPythonPaths {
  const uvDir = path.join(dataDir, 'tools', `uv-${UV_VERSION}`);
  return {
    uvDir,
    uv: path.join(uvDir, 'uv'),
    pythonDir: path.join(dataDir, 'python-runtime'),
    cacheDir: path.join(dataDir, 'temp', 'uv-cache'),
  };
}

/** The uv release asset for `arch`, or null where Vapourkit has none pinned. */
export function uvAssetFor(arch: NodeJS.Architecture, platform: NodeJS.Platform = HOST): { url: string; dir: string; sha256: string } | null {
  const asset = UV_ASSETS[`${platform}-${arch}`];
  if (!asset) return null;
  return {
    url: `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${asset.name}.tar.gz`,
    dir: asset.name,
    sha256: asset.sha256,
  };
}

/**
 * The environment uv runs in: only the data folder, nothing of the user's.
 * Starts from `base` (the app's environment) and drops every UV_ variable in
 * it, so a user's UV_PYTHON_INSTALL_DIR or UV_INDEX_URL cannot redirect it.
 */
export function uvEnvironment(paths: ManagedPythonPaths, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (!key.startsWith('UV_')) env[key] = value;
  }
  return {
    ...env,
    UV_PYTHON_INSTALL_DIR: paths.pythonDir,
    UV_CACHE_DIR: paths.cacheDir,
    UV_NO_CONFIG: '1',
    UV_PYTHON_INSTALL_BIN: '0',
    UV_NO_MODIFY_PATH: '1',
    UV_PYTHON_PREFERENCE: 'only-managed',
  };
}

export const uvInstallArgs = (minor: string = MANAGED_PYTHON_MINOR): string[] =>
  ['python', 'install', minor, '--no-bin'];

// Managed-only comes from UV_PYTHON_PREFERENCE in uvEnvironment; uv rejects
// --managed-python alongside it (exit code 2, CI run 46553451151).
export const uvFindArgs = (minor: string = MANAGED_PYTHON_MINOR): string[] =>
  ['python', 'find', minor];

/** Downloads uv into the data folder unless this version is already there. */
async function ensureUv(paths: ManagedPythonPaths, arch: NodeJS.Architecture): Promise<void> {
  if (await fs.pathExists(paths.uv)) return;
  const asset = uvAssetFor(arch);
  if (!asset) throw new Error(`Vapourkit has no uv build for ${arch}`);

  const archive = path.join(path.dirname(paths.uvDir), `${asset.dir}.tar.gz`);
  await downloadToFile(asset.url, archive, { expectedSha256: asset.sha256, label: 'uv', minBytes: 1024 * 1024 });
  const staging = `${paths.uvDir}.partial`;
  try {
    await fs.remove(staging);
    await fs.ensureDir(staging);
    await runCommand('tar', ['-xzf', archive, '-C', staging, '--strip-components=1'], staging, undefined, {
      step: 'Unpacking uv',
    });
    await fs.chmod(path.join(staging, 'uv'), 0o755);
    await fs.remove(paths.uvDir);
    await fs.move(staging, paths.uvDir);
  } finally {
    await fs.remove(staging).catch(() => undefined);
    await fs.remove(archive).catch(() => undefined);
  }
  // Older uv versions are superseded by this one.
  for (const entry of await fs.readdir(path.dirname(paths.uvDir))) {
    if (entry.startsWith('uv-') && entry !== path.basename(paths.uvDir)) {
      await fs.remove(path.join(path.dirname(paths.uvDir), entry)).catch(() => undefined);
    }
  }
}

/**
 * Installs the managed Python (a no-op when uv already has it) and returns
 * its interpreter. Throws when uv cannot be had or the install fails; the
 * caller falls back to the host's Python.
 */
export async function ensureManagedPython(
  dataDir: string,
  arch: NodeJS.Architecture = process.arch,
): Promise<string> {
  const paths = managedPythonPaths(dataDir);
  await ensureUv(paths, arch);
  const env = uvEnvironment(paths);
  try {
    await runCommand(paths.uv, uvInstallArgs(), dataDir, env, { step: `Installing Python ${MANAGED_PYTHON_MINOR}` });
    const { stdout } = await runCommand(paths.uv, uvFindArgs(), dataDir, env, { step: 'Locating the managed Python' });
    const interpreter = stdout.trim().split('\n').pop()?.trim() ?? '';
    if (!interpreter || !interpreter.startsWith(paths.pythonDir)) {
      throw new Error(`uv did not report a Python inside ${paths.pythonDir} (got "${interpreter}")`);
    }
    logger.dependency(`Managed Python ${MANAGED_PYTHON_MINOR}: ${interpreter}`);
    return interpreter;
  } finally {
    await fs.remove(paths.cacheDir).catch(() => undefined);
  }
}
