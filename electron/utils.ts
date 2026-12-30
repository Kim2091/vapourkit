// electron/utils.ts
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { logger } from './logger';
import { PATHS } from './constants';
import { HOST } from './platform/host';
import type { Platform } from './platform/types';
import type { Paths } from './platform/paths';
import { appendBounded, CommandError } from './installFlow';
import { applyRocmEnvironment } from './rocmEnvironment';
import { applyGpuEnvironment, getGpuChoice, type GpuChoice } from './gpuSelection';
import { applyPipCudaLibraryPath } from './pipCudaLibraries';

export { CommandError } from './installFlow';

export interface ProcessResult {
  stdout: string;
  stderr: string;
  code: number;
}

/**
 * Extracts error message from unknown error type
 */
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  return String(error);
}

/**
 * Fixes ASAR unpacked paths for native modules
 */
export function fixAsarPath(filePath: string): string {
  if (filePath && filePath.includes('app.asar') && !filePath.includes('app.asar.unpacked')) {
    return filePath.replace('app.asar', 'app.asar.unpacked');
  }
  return filePath;
}

/**
 * Returns the app base path with ASAR unpacking applied.
 * Use this whenever you need to access bundled files from include/.
 */
export function getBundledBasePath(): string {
  const { app } = require('electron');
  return fixAsarPath(app.getAppPath());
}

/**
 * Shared utility to run a command with stdout/stderr capture.
 *
 * A non-zero exit rejects with a CommandError, whose message is the one
 * sentence the user should see (see installErrors.ts) and whose `output`
 * keeps what the command printed. The raw output used to be the message, so
 * setup showed a screenful of pip traceback where it needed to say "the disk
 * is full". `step` names what the command was for ("Installing pip"), and
 * opens that sentence.
 */
export async function runCommand(
  command: string,
  args: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
  options: { step?: string } = {}
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    // Keep the executable and arguments separate. Using a shell here required
    // hand-quoting paths and allowed shell metacharacters in an argument to be
    // interpreted instead of passed to the child process.
    logger.debug(`Running command: ${JSON.stringify([command, ...args])}`);
    logger.debug(`Working directory: ${cwd || process.cwd()}`);
    
    const proc = spawn(command, args, {
      cwd: cwd || process.cwd(),
      shell: false,
      env: env || process.env,
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    // Both streams in arrival order, bounded: pip splits one failure across
    // them, and the classifier reads the tail.
    let combined = '';

    if (proc.stdout) {
      proc.stdout.on('data', (data) => {
        const output = data.toString();
        stdout = appendBounded(stdout, output);
        combined = appendBounded(combined, output);
        logger.debug(`[stdout] ${output.trim()}`);
      });
    }

    if (proc.stderr) {
      proc.stderr.on('data', (data) => {
        const output = data.toString();
        stderr = appendBounded(stderr, output);
        combined = appendBounded(combined, output);
        logger.debug(`[stderr] ${output.trim()}`);
      });
    }

    proc.on('close', (code) => {
      if (code === 0) {
        logger.debug(`Command completed successfully with code ${code}`);
        resolve({ stdout, stderr, code });
      } else {
        const error = new CommandError(combined, code, options.step);
        logger.error(`Command failed with code ${code} (${error.classified.kind}): ${JSON.stringify([command, ...args])}`);
        logger.error(`Output: ${stderr || stdout}`);
        reject(error);
      }
    });

    proc.on('error', (error) => {
      logger.error('Command execution error:', error);
      // Node's "spawn ... ENOENT" is how a missing interpreter shows up, and
      // the classifier recognises it by those words.
      reject(new CommandError(error.message, null, options.step));
    });
  });
}

/**
 * The environment a VapourSynth process gets on `platform`, from `base`:
 * the pure part of setupVSEnvironment, so both platforms' answers can be
 * tested anywhere.
 */
export function vsEnvironment(
  platform: Platform,
  paths: Pick<Paths, 'SITE_PACKAGES' | 'PLUGINS' | 'AVS_PLUGINS'>,
  base: NodeJS.ProcessEnv,
  pythonPath?: string,
): NodeJS.ProcessEnv {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const env = { ...base };

  // Setup Python environment if path provided
  if (pythonPath) {
    const pythonDir = p.dirname(pythonPath);
    env['PATH'] = `${pythonDir}${p.delimiter}${env['PATH']}`;
    if (platform === 'win32') {
      // Embedded Python only — a venv must not have PYTHONHOME set
      env['PYTHONHOME'] = pythonDir;
    } else {
      // ...including one inherited from the user's session, which points the
      // venv interpreter at another Python's standard library.
      delete env['PYTHONHOME'];
    }
    env['PYTHONPATH'] = paths.SITE_PACKAGES;
  }

  // Setup VapourSynth plugin paths
  env['VS_PLUGINS_PATH'] = paths.PLUGINS;
  env['VAPOURSYNTH_PLUGINS_PATH'] = paths.PLUGINS;
  if (platform === 'win32' && paths.AVS_PLUGINS) {
    env['VK_AVS_PLUGINS_DIR'] = paths.AVS_PLUGINS;
  }
  return env;
}

/**
 * Setup VapourSynth environment variables
 */
export function setupVSEnvironment(pythonPath?: string): NodeJS.ProcessEnv {
  const env = vsEnvironment(HOST, PATHS, process.env, pythonPath);

  // NVRTC and friends from NVIDIA's pip wheels (Linux only; see pipCudaLibraries.ts).
  // vsview starts without a pythonPath and loads the same plugins, so this is unconditional.
  applyPipCudaLibraryPath(env, PATHS.SITE_PACKAGES, HOST);

  // The ROCm install the MIGraphX backend runs against (Settings, Linux only)
  applyRocmEnvironment(env);
  applyGpuEnvironment(env);

  return env;
}


/**
 * Wrapper for operations that need logging separators
 */
export async function withLogSeparator<T>(
  operation: () => Promise<T>,
  startMessage?: string
): Promise<T> {
  logger.separator();
  if (startMessage) {
    logger.info(startMessage);
  }
  try {
    const result = await operation();
    logger.separator();
    return result;
  } catch (error) {
    logger.separator();
    throw error;
  }
}

/**
 * GPU stats returned by pollGpuStats
 */
import type { GpuStats } from './ipc/types';
export type { GpuStats } from './ipc/types';

const NVIDIA_VENDOR_ID = 0x10de;

/** nvidia-smi's bus id (00000000:01:00.0) in vk_gpus.py's form (0000:01:00.0). */
function normalizePci(text: string): string | undefined {
  const match = /^([0-9a-f]+):([0-9a-f]+):([0-9a-f]+)\.([0-9a-f]+)$/i.exec(text.trim());
  if (!match) return undefined;
  const [domain, bus, device, fn] = match.slice(1).map(part => parseInt(part, 16));
  const hex = (value: number, width: number) => value.toString(16).padStart(width, '0');
  return `${hex(domain, 4)}:${hex(bus, 2)}:${hex(device, 2)}.${fn.toString(16)}`;
}

/**
 * The stats of the GPU inference runs on, from nvidia-smi's one line per GPU
 * (uuid, pci.bus_id, memory.used, memory.total, utilization.gpu). Matched by
 * CUDA UUID, then PCI location. With no GPU chosen it is nvidia-smi's first.
 * A chosen GPU that is not NVIDIA, or not listed, has no stats: another GPU's
 * would be shown as its own.
 */
export function parseGpuStats(output: string, choice: GpuChoice | undefined): GpuStats | null {
  const rows = output.split(/\r?\n/).map(line => line.split(',').map(part => part.trim())).filter(parts => parts.length >= 5);
  let row: string[] | undefined;
  if (!choice) row = rows[0];
  else if (choice.vendorId !== NVIDIA_VENDOR_ID) return null;
  else {
    const uuid = choice.cudaUuid?.toLowerCase();
    row = (uuid && rows.find(parts => parts[0].toLowerCase() === uuid))
      || (choice.pci ? rows.find(parts => normalizePci(parts[1]) === choice.pci!.toLowerCase()) : undefined);
  }
  if (!row) return null;
  const [used, total, utilization] = row.slice(2, 5).map(part => parseInt(part, 10));
  if (![used, total, utilization].every(Number.isFinite)) return null;
  return { gpuMemoryUsed: used, gpuMemoryTotal: total, gpuUtilization: utilization };
}

/**
 * Polls nvidia-smi for the memory and utilization of the GPU chosen in
 * Settings. Returns null if nvidia-smi is unavailable (non-NVIDIA systems)
 * or the chosen GPU is not one it lists.
 */
export async function pollGpuStats(): Promise<GpuStats | null> {
  try {
    const proc = spawn('nvidia-smi', [
      '--query-gpu=uuid,pci.bus_id,memory.used,memory.total,utilization.gpu',
      '--format=csv,noheader,nounits'
    ], {
      shell: false,
      windowsHide: true
    });

    return new Promise((resolve) => {
      let output = '';

      if (proc.stdout) {
        proc.stdout.on('data', (data) => {
          output += data.toString();
        });
      }

      proc.on('close', (code) => {
        resolve(code === 0 ? parseGpuStats(output, getGpuChoice()) : null);
      });

      proc.on('error', () => resolve(null));

      setTimeout(() => {
        proc.kill();
        resolve(null);
      }, 3000);
    });
  } catch {
    return null;
  }
}

/**
 * Detects if CUDA-capable NVIDIA GPU is available
 */
/**
 * What nvidia-smi says: 'yes' (it listed a GPU), 'no' (it is missing or
 * exited without one), or 'timeout'. A timeout is not a no: on a laptop whose
 * NVIDIA GPU is powered down, nvidia-smi can take several seconds to wake it,
 * and reading that as "no NVIDIA" made an installed NVIDIA setup look like
 * one for another vendor, so its plugins read as not installed.
 */
export type NvidiaSmiResult = 'yes' | 'no' | 'timeout';

const NVIDIA_SMI_TIMEOUT_MS = 15000;

export async function probeNvidiaSmi(): Promise<NvidiaSmiResult> {
  try {
    const proc = spawn('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], {
      shell: false,
      windowsHide: true
    });

    return await new Promise<NvidiaSmiResult>((resolve) => {
      let hasOutput = false;
      let settled = false;
      const finish = (result: NvidiaSmiResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      const timer = setTimeout(() => {
        logger.warn(`nvidia-smi did not answer within ${NVIDIA_SMI_TIMEOUT_MS / 1000}s`);
        proc.kill();
        finish('timeout');
      }, NVIDIA_SMI_TIMEOUT_MS);

      proc.stdout?.on('data', (data) => {
        const output = data.toString().trim();
        if (output.length > 0) {
          hasOutput = true;
          logger.info(`CUDA GPU detected: ${output}`);
        }
      });

      proc.on('close', (code) => {
        if (code === 0 && hasOutput) {
          logger.info('CUDA support detected');
          finish('yes');
        } else {
          logger.info(`No CUDA support detected (nvidia-smi exit code ${code})`);
          finish('no');
        }
      });

      proc.on('error', () => {
        logger.info('nvidia-smi not found - no CUDA support');
        finish('no');
      });
    });
  } catch (error) {
    logger.info('Error detecting CUDA support:', error);
    return 'no';
  }
}

export async function detectCudaSupport(): Promise<boolean> {
  return await probeNvidiaSmi() === 'yes';
}

/** Checks whether an executable is available on the host PATH. */
export async function isCommandAvailable(command: string, probeArgs: string[] = ['--version']): Promise<boolean> {
  return new Promise(resolve => {
    const proc = spawn(command, probeArgs, {
      stdio: 'ignore',
      shell: false,
      windowsHide: true,
    });

    proc.once('error', () => resolve(false));
    proc.once('close', code => resolve(code === 0));
  });
}

/**
 * Resolves a command without executing it. GUI applications such as
 * video-compare do not necessarily implement a harmless `--version` probe.
 * Electron apps started from a desktop launcher also do not source a user's
 * shell profile. Linux discovery uses `whereis` so it follows the host's
 * standard binary paths and PATH without a distribution-specific directory list.
 */
export function resolveHostCommand(
  command: string,
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = HOST,
): string | null {
  const pathApi = platform === 'win32' ? path : path.posix;

  if (pathApi.isAbsolute(command)) {
    return isRunnableCommand(command, platform) ? command : null;
  }

  if (platform === 'linux') {
    const result = spawnSync('whereis', ['-b', command], {
      encoding: 'utf8',
      env: environment,
      windowsHide: true,
    });

    if (!result.error && result.status === 0) {
      const output = result.stdout.trim();
      const separator = output.indexOf(':');
      const candidates = separator === -1
        ? []
        : output.slice(separator + 1).trim().split(/\s+/).filter(Boolean);

      for (const candidate of candidates) {
        if (isRunnableCommand(candidate, platform)) {
          return candidate;
        }
      }
    }
  }

  // `whereis` is not installed on every minimal Linux image. The PATH
  // fallback is deliberately environment-driven; it does not reintroduce a
  // distro-specific directory list and preserves PATH order.
  const delimiter = platform === 'win32' ? ';' : ':';
  const searchPaths = (environment.PATH || '').split(delimiter).filter(Boolean);
  // An app opened from Finder gets a PATH without Homebrew's folders.
  if (platform === 'darwin') searchPaths.push('/opt/homebrew/bin', '/usr/local/bin');

  for (const directory of new Set(searchPaths)) {
    const candidate = pathApi.join(directory, command);
    if (isRunnableCommand(candidate, platform)) {
      return candidate;
    }
  }
  return null;
}

function isRunnableCommand(command: string, platform: NodeJS.Platform): boolean {
  try {
    if (!fs.statSync(command).isFile()) {
      return false;
    }
    if (platform !== 'win32') {
      fs.accessSync(command, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export interface PythonCommandCandidate {
  command: string;
  version: string | null;
}

export interface SupportedPythonResolution {
  command: string | null;
  version: string | null;
  candidates: PythonCommandCandidate[];
}

const PYTHON_VERSION_PROBE = 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}")';

/**
 * The environment an interpreter probe runs in: this process's, without the
 * variables that point Python at another installation (PYTHONHOME,
 * PYTHONPATH and the rest of PYTHON*, VIRTUAL_ENV). An inherited PYTHONHOME
 * makes a venv's interpreter fail to start, which read as a broken venv.
 */
export function pythonProbeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    !key.toUpperCase().startsWith('PYTHON') && key !== 'VIRTUAL_ENV' && key !== '__PYVENV_LAUNCHER__'));
}

const PYTHON_PROBE_TIMEOUT_MS = 20000;

/** Returns the interpreter's major/minor Python version, if runnable. */
export async function getPythonVersion(command: string): Promise<string | null> {
  return new Promise(resolve => {
    let output = '';
    // -I as well: no user site-packages, no script directory on sys.path.
    const proc = spawn(command, ['-I', '-c', PYTHON_VERSION_PROBE], {
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: false,
      windowsHide: true,
      env: pythonProbeEnv(),
    });
    const timer = setTimeout(() => proc.kill(), PYTHON_PROBE_TIMEOUT_MS);

    proc.stdout?.on('data', chunk => {
      output += chunk.toString();
    });

    proc.once('error', () => { clearTimeout(timer); resolve(null); });
    proc.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve(null);
        return;
      }
      resolve(output.trim().split(/\r?\n/).pop() || null);
    });
  });
}

/** True when `version` is within Vapourkit's supported Python ABI range. */
export function isSupportedPythonVersion(version: string): boolean {
  const match = /^(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) {
    return false;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major === 3 && minor >= 12 && minor <= 14;
}

/** Finds a supported host Python executable using the host environment. */
export async function resolveSupportedPythonCommand(
  // The unversioned names first, so the host's default wins when it is
  // supported; the versioned ones let a host whose default is newer than
  // Vapourkit supports (a rolling distribution on 3.15) still use an
  // installed 3.14/3.13/3.12.
  candidates: string[] = ['python3', 'python', 'python3.14', 'python3.13', 'python3.12'],
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = HOST,
): Promise<SupportedPythonResolution> {
  const checked = new Set<string>();
  const detected: PythonCommandCandidate[] = [];

  for (const candidate of candidates) {
    const command = resolveHostCommand(candidate, environment, platform);
    if (!command || checked.has(command)) {
      continue;
    }
    checked.add(command);

    const version = await getPythonVersion(command);
    detected.push({ command, version });
    if (version && isSupportedPythonVersion(version)) {
      return { command, version, candidates: detected };
    }
  }

  return { command: null, version: null, candidates: detected };
}

/** True when `command` runs a supported Python version. */
export async function isSupportedPython(command: string): Promise<boolean> {
  const version = await getPythonVersion(command);
  return version !== null && isSupportedPythonVersion(version);
}
