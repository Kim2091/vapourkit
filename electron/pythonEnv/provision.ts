// electron/pythonEnv/provision.ts
//
// The Python runtime VapourSynth runs in: the embedded Python on Windows, a
// venv from the host's Python on Linux, made importable for the bundled
// scripts, with pip and the VapourSynth core installed.
// (The Linux venv's base is the Python uv installs, managedPython.ts.) Also the launch-time
// pip check and the Linux VSScript config. Split out of dependencyManager.ts.

import * as path from 'path';
import * as fs from 'fs-extra';
import { logger } from '../logger';
import * as os from 'os';
import { pipInstall, probePip, runGetPip, throwIfFailed } from '../pip';
import {
  PATHS,
  PYTHON_VERSION,
  VAPOURSYNTH_PIP_SPEC,
  clearLinuxSitePackagesCache,
} from '../constants';
import { staleVenvReason } from '../venvHealth';
import { embeddedPythonRequiredFiles, judgePipProbe, missingEmbeddedPythonFiles } from '../installFlow';
import { runCommand, resolveSupportedPythonCommand } from '../utils';
import { migrateLegacyPortableLayout } from '../legacyCleanup';
import type { SetupReporter } from '../setupReporter';
import { HOST_CAPABILITIES } from '../platform/host';
import { ensureManagedPython, MANAGED_PYTHON_MINOR } from './managedPython';

/** The embedded-Python files that are missing or empty (Windows only). */
export async function missingEmbeddedFiles(): Promise<string[]> {
  const present = new Map<string, boolean>();
  for (const file of embeddedPythonRequiredFiles(PYTHON_VERSION)) {
    try {
      const stat = await fs.stat(path.join(PATHS.VS, file));
      present.set(file, stat.isFile() && stat.size > 0);
    } catch {
      present.set(file, false);
    }
  }
  return missingEmbeddedPythonFiles(PYTHON_VERSION, file => present.get(file) === true);
}

/** get-pip.py, as a fresh setup installs pip. Throws if it fails. */
export async function bootstrapPip(reporter: SetupReporter, component: string): Promise<void> {
  reporter.progress({
    type: 'python-setup',
    component,
    progress: 60,
    message: 'Downloading pip installer...'
  });

  const getPipPath = path.join(PATHS.APP_DATA, 'get-pip.py');
  await reporter.download(
    'https://bootstrap.pypa.io/get-pip.py',
    getPipPath,
    'pip installer'
  );

  reporter.progress({
    type: 'python-setup',
    component,
    progress: 70,
    message: 'Installing pip...'
  });

  logger.dependency('Installing pip');
  try {
    throwIfFailed(await runGetPip(getPipPath, { step: 'Installing pip' }), 'Installing pip');
  } finally {
    await fs.remove(getPipPath).catch(() => undefined);
  }
}

/**
 * Launch-time counterpart of setup's pip check. Every file check can pass
 * while pip itself is broken, and then the first thing to find out is the
 * plugin install, halfway through. Non-fatal: a repair that fails (offline,
 * say) is logged, the app starts, and the next launch tries again.
 */
export async function ensurePipWorks(reporter: SetupReporter): Promise<void> {
  const probe = await probePip();
  const health = judgePipProbe(probe);
  if (health === 'healthy') return;

  if (health !== 'repair-pip') {
    // A Python that cannot start is not something get-pip can fix; the
    // embedded-Python check sends such an install back through setup.
    logger.warn(`pip check was ${health}; not reinstalling pip. Output: ${probe.output.trim()}`);
    return;
  }

  logger.warn(`pip does not run (exit code ${probe.exitCode}); reinstalling it. Output: ${probe.output.trim()}`);
  try {
    await bootstrapPip(reporter, 'Python Embedded');
    const after = judgePipProbe(await probePip());
    logger.dependency(`pip reinstalled; it is now ${after}`);
  } catch (error) {
    logger.error('Could not reinstall pip (will try again next launch):', error);
  }
}

/**
 * On Linux, VSScript finds Python through a config file that
 * `python -m vapoursynth config` writes; without it vspipe fails with
 * "Failed to initialize VSScript" (issue #10). The Windows wheel needs no
 * config because python.exe sits beside it (the wheel's _has_implicit_config).
 *
 * Confirmed from the R79 wheel's source (vapoursynth/_cli.py, _utils.py):
 * the command exists, writes $XDG_CONFIG_HOME/vapoursynth/vapoursynth.toml
 * (default ~/.config), and reports failure by printing, not by exit code.
 * NOT run on a real Linux machine: whether it finds libpython for every
 * distro's venv is unverified, so it is non-fatal and its output is logged.
 */
export async function configureVapourSynthForVenv(): Promise<void> {
  try {
    const { stdout, stderr } = await runCommand(PATHS.PYTHON, ['-m', 'vapoursynth', 'config'], PATHS.VS, undefined, {
      step: 'Configuring VapourSynth',
    });
    const output = `${stdout}${stderr}`.trim();
    if (/Failed/i.test(output)) {
      logger.warn(`vapoursynth config reported a problem: ${output}`);
    } else {
      logger.dependency(`vapoursynth config: ${output || 'done'}`);
    }
  } catch (error) {
    logger.warn('vapoursynth config failed (vspipe may not find Python):', error);
  }
}

/** Whether the VSScript config already names this venv's Python (Linux). */
export async function vapourSynthConfigMentionsVenv(): Promise<boolean> {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  try {
    const config = await fs.readFile(path.join(configHome, 'vapoursynth', 'vapoursynth.toml'), 'utf8');
    return config.includes(PATHS.PYTHON);
  } catch {
    return false;
  }
}

export async function setupPythonRuntime(reporter: SetupReporter): Promise<void> {
  const { pythonVenv } = HOST_CAPABILITIES;
  const what = pythonVenv ? 'a Python virtual environment' : 'embedded Python';
  logger.dependency(`Setting up ${what}`);
  const progress = (value: number, message: string) =>
    reporter.progress({ type: 'python-setup', component: 'Python Embedded', progress: value, message });

  progress(0, `Setting up ${what} for VapourSynth...`);
  if (pythonVenv) {
    await ensureVenv(progress);
  } else {
    await ensureEmbeddedPython(reporter, progress);
  }

  progress(50, 'Configuring Python paths...');
  await configureImportPaths();
  await fs.ensureDir(PATHS.SCRIPTS);

  // Remove leftovers from the old zip-based install (VapourSynth R72 portable
  // runtime, vs-plugins DLL folder, superseded script modules).
  await migrateLegacyPortableLayout();

  // Install pip if missing, or if it is there but will not run: a pip
  // folder whose package is damaged passed the old folder check and then
  // failed every install with "No module named pip" (vapourkit-nightly#1).
  const pipFolderExists = await fs.pathExists(path.join(PATHS.SITE_PACKAGES, 'pip'));
  if (!pipFolderExists || judgePipProbe(await probePip()) === 'repair-pip') {
    await bootstrapPip(reporter, 'Python Embedded');
  }

  progress(85, 'Installing VapourSynth from PyPI...');
  // Install the core VapourSynth runtime (vspipe.exe, VSScript, core DLLs all
  // ship in the wheel) plus BestSource so the app can probe videos even if the
  // plugin install phase is skipped. The plugin phase installs everything else.
  logger.dependency('Installing VapourSynth and BestSource from PyPI');
  throwIfFailed(await pipInstall([VAPOURSYNTH_PIP_SPEC, 'vapoursynth-bestsource'], {
    step: 'Installing VapourSynth',
    extraArgs: ['--upgrade'],
  }), 'Installing VapourSynth');

  if (pythonVenv) {
    await configureVapourSynthForVenv();
  }

  progress(100, 'Python runtime configured successfully');
  logger.dependency('Python runtime setup completed');
}

type RuntimeProgress = (value: number, message: string) => void;

/**
 * Windows: the embedded Python from python.org, extracted into the data
 * folder. Extracted again when any of its files is missing or empty:
 * python.exe on its own is what an extraction interrupted part-way leaves
 * behind, and checking for it alone skipped re-extraction forever.
 * Extracting over it replaces what is there and fills in what is not;
 * site-packages is not in the zip and is left alone.
 */
async function ensureEmbeddedPython(reporter: SetupReporter, progress: RuntimeProgress): Promise<void> {
  const missing = await missingEmbeddedFiles();
  if (missing.length === 0) {
    logger.dependency(`Python runtime already exists at: ${PATHS.PYTHON}`);
    return;
  }
  if (await fs.pathExists(PATHS.PYTHON)) {
    logger.dependency(`Embedded Python is incomplete (missing ${missing.join(', ')}); extracting it again`);
  }

  progress(10, `Downloading Python ${PYTHON_VERSION} embedded...`);
  const pythonZipPath = path.join(PATHS.APP_DATA, `python-${PYTHON_VERSION}-embed-amd64.zip`);
  logger.dependency(`Downloading Python ${PYTHON_VERSION}`);
  await reporter.download(
    `https://www.python.org/ftp/python/${PYTHON_VERSION}/python-${PYTHON_VERSION}-embed-amd64.zip`,
    pythonZipPath,
    'Python Embedded'
  );

  progress(40, 'Extracting Python...');
  await reporter.extract(pythonZipPath, PATHS.VS, 'Python Embedded');
  await fs.remove(pythonZipPath);
  logger.dependency('Python extracted successfully');
}

/**
 * Linux: a venv from the managed Python uv installs (managedPython.ts), or
 * from the host's Python (3.12 to 3.14) when that cannot be had. A venv that
 * already works is kept whichever it was made from: moving it would mean
 * reinstalling every package. One left stale (venvHealth.ts) is rebuilt, on
 * the managed Python.
 */
async function ensureVenv(progress: RuntimeProgress): Promise<void> {
  if (await fs.pathExists(PATHS.VS)) {
    const stale = await staleVenvReason(PATHS.VS, PATHS.PYTHON);
    if (stale) {
      logger.dependency(`Recreating the Python virtual environment: ${stale}`);
      await fs.remove(PATHS.VS);
      clearLinuxSitePackagesCache();
    }
  }
  if (await fs.pathExists(PATHS.PYTHON)) {
    logger.dependency(`Python runtime already exists at: ${PATHS.PYTHON}`);
    return;
  }

  progress(10, `Installing Python ${MANAGED_PYTHON_MINOR}...`);
  const base = await managedOrHostPython();
  progress(25, 'Creating a Python 3 virtual environment...');
  await runCommand(base, ['-m', 'venv', PATHS.VS], PATHS.APP_DATA, undefined, {
    step: 'Creating the Python virtual environment',
  });
  logger.dependency(`Python virtual environment created at: ${PATHS.VS}`);
}

/** The interpreter to build the venv from: the managed one, else the host's. */
async function managedOrHostPython(): Promise<string> {
  try {
    return await ensureManagedPython(PATHS.APP_DATA);
  } catch (error) {
    logger.warn(`Could not install the managed Python; trying the host's Python instead: ${error instanceof Error ? error.message : String(error)}`);
  }
  const pythonResolution = await resolveSupportedPythonCommand();
  if (!pythonResolution.command) {
    const detected = pythonResolution.candidates
      .map(candidate => `${candidate.command}${candidate.version ? ` (Python ${candidate.version})` : ''}`)
      .join(', ');
    if (detected) {
      throw new Error(`Python 3.12, 3.13, or 3.14 with venv support is required on Linux when Vapourkit cannot download its own, but the detected interpreters are unsupported: ${detected}. Install a supported Python and python3-venv with your distribution package manager, then restart Vapourkit.`);
    }
    throw new Error('Python 3.12, 3.13, or 3.14 with venv support is required on Linux when Vapourkit cannot download its own, but no python3 or python executable was found in the desktop session PATH. Install Python and python3-venv, ensure the interpreter is visible to the desktop session, then restart Vapourkit.');
  }
  logger.dependency(`Using host Python ${pythonResolution.command} (${pythonResolution.version})`);
  return pythonResolution.command;
}

/**
 * Makes the bundled scripts importable, after pip-installed packages. Runs on
 * every setup, not only fresh installs, so existing installs pick up changes.
 */
async function configureImportPaths(): Promise<void> {
  if (!HOST_CAPABILITIES.pythonVenv) {
    // pythonXY._pth holds the embedded runtime's import roots; site-packages
    // must come before vs-scripts so pip-installed packages win over bundled
    // scripts.
    const pythonXY = PYTHON_VERSION.split('.').slice(0, 2).join('');
    const pthFilePath = path.join(PATHS.VS, `python${pythonXY}._pth`);
    await fs.writeFile(pthFilePath, `python${pythonXY}.zip\n.\nLib\\site-packages\nvs-scripts\n`, 'utf8');
    logger.dependency('Python paths configured');
  } else {
    // A venv reads .pth files from site-packages. This makes bundled scripts
    // importable without mutating the host Python or relying on PYTHONPATH.
    await fs.ensureDir(PATHS.SITE_PACKAGES);
    await fs.writeFile(path.join(PATHS.SITE_PACKAGES, 'vapourkit-vs-scripts.pth'), `${PATHS.SCRIPTS}\n`, 'utf8');
    logger.dependency('Python virtual environment paths configured');
  }
}
