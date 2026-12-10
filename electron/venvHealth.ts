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
import { logger } from './logger';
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

/** True when `file` resolves, through every symlink, to something that exists. */
async function resolves(file: string): Promise<boolean> {
  try {
    await fs.stat(file);
    return true;
  } catch {
    return false;
  }
}

export interface VenvCheckOptions {
  /** How many times to try starting the interpreter before judging it. */
  attempts?: number;
  retryDelayMs?: number;
  /** Whether the interpreter file is there; injectable for tests. */
  interpreterExists?: (file: string) => Promise<boolean>;
}

/**
 * Why the venv at `vsPath` must be rebuilt, or null when it is usable or
 * cannot be judged. Rebuilding deletes the venv and every package in it, so
 * it takes clear evidence: an interpreter that runs another Python than the
 * venv was made with, or an unsupported one, or one whose file is gone (the
 * host or managed Python it links to was removed). An interpreter that is
 * there but does not start, even after retries, keeps the venv: setup then
 * fails on it with an error to act on, instead of wiping a working install
 * over one bad probe. `getVersion` is injectable for tests.
 */
export async function staleVenvReason(
  vsPath: string,
  pythonPath: string = path.join(vsPath, 'bin', 'python3'),
  getVersion: (command: string) => Promise<string | null> = getPythonVersion,
  options: VenvCheckOptions = {},
): Promise<string | null> {
  const { attempts = 3, retryDelayMs = 1000, interpreterExists = resolves } = options;
  let running: string | null = null;
  for (let attempt = 1; attempt <= attempts && !running; attempt++) {
    if (attempt > 1) await new Promise(resolve => setTimeout(resolve, retryDelayMs));
    running = await getVersion(pythonPath);
  }
  if (!running) {
    if (!await interpreterExists(pythonPath)) {
      return 'its Python interpreter is gone (was the host Python removed or upgraded?)';
    }
    logger.warn(`The Python virtual environment's interpreter ${pythonPath} did not start (${attempts} tries); keeping the environment`);
    return null;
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
