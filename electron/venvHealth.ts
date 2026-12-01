// electron/venvHealth.ts
//
// Whether the Linux venv still runs the Python it was built with.
//
// A venv's bin/python3 is a symlink to the host interpreter it was created
// from - on most distributions the unversioned /usr/bin/python3. When a
// rolling distribution moves that from 3.14 to 3.15, the venv keeps
// "existing" but now runs 3.15, which looks for its packages in an empty
// lib/python3.15/site-packages: the whole install reads as missing, setup
// reinstalls several GB beside the orphaned 3.14 tree, and a 3.15 nothing was
// tested on is used without the supported-version check setup applies when it
// creates a venv. When the old interpreter is removed outright, bin/python3
// does not start at all.
//
// The only fix is a new venv, which setup now builds on the managed Python
// (pythonEnv/managedPython.ts) that host upgrades do not touch; native wheels are
// built per Python version, so nothing in the old site-packages carries over.

import { promises as fs } from 'fs';
import * as path from 'path';
import { getPythonVersion, isSupportedPythonVersion } from './utils';

/** The Python X.Y recorded in pyvenv.cfg when the venv was created. */
export async function readVenvCreatedVersion(vsPath: string): Promise<string | undefined> {
  let cfg: string;
  try {
    cfg = await fs.readFile(path.join(vsPath, 'pyvenv.cfg'), 'utf8');
  } catch {
    return undefined;
  }
  const match = /^\s*version(?:_info)?\s*=\s*(\d+)\.(\d+)/m.exec(cfg);
  return match ? `${match[1]}.${match[2]}` : undefined;
}

/**
 * Why the venv at `vsPath` must be rebuilt, or null when it is usable.
 * `getVersion` is injectable for tests.
 */
export async function staleVenvReason(
  vsPath: string,
  pythonPath: string = path.join(vsPath, 'bin', 'python3'),
  getVersion: (command: string) => Promise<string | null> = getPythonVersion,
): Promise<string | null> {
  const running = await getVersion(pythonPath);
  if (!running) {
    return 'its Python interpreter no longer starts (was the host Python removed or upgraded?)';
  }
  const created = await readVenvCreatedVersion(vsPath);
  if (created && created !== running) {
    return `it was created with Python ${created} but now runs Python ${running} (the host Python was upgraded)`;
  }
  if (!isSupportedPythonVersion(running)) {
    return `it runs Python ${running}, which Vapourkit does not support`;
  }
  return null;
}
