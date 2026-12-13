// electron/engineRuntime.ts
//
// What this machine runs now, to tell which built engines are out of date
// (engineCatalog.ts engineStaleReasons). Cheap on purpose: the TensorRT
// version is read from the installed package's files, the GPUs and driver
// from one nvidia-smi call per app run, and a plugin binary is hashed once
// per run for each size and modification time it has.

import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import * as fs from 'fs-extra';
import * as path from 'path';
import { logger } from './logger';
import { normalizeGpuUuid, type CurrentRuntime } from './engineCatalog';

/** The GPUs' UUIDs and the driver's CUDA version from `nvidia-smi -q`. */
export function parseNvidiaSmiQuery(output: string): { gpuUuids: string[]; cudaDriver?: number } {
  const gpuUuids = [...output.matchAll(/^\s*GPU UUID\s*:\s*(GPU-[0-9a-f-]+)\s*$/gim)].map(match => normalizeGpuUuid(match[1]));
  // "CUDA Version" is deprecated and goes in CUDA 14; "CUDA UMD Version" is
  // the same number. Either may carry a note before or after the colon.
  const cuda = /^\s*CUDA Version\b[^:\n]*:\s*(\d+)\.(\d+)/im.exec(output)
    ?? /^\s*CUDA UMD Version\b[^:\n]*:\s*(\d+)\.(\d+)/im.exec(output);
  return { gpuUuids, ...(cuda ? { cudaDriver: Number(cuda[1]) * 1000 + Number(cuda[2]) * 10 } : {}) };
}

type NvidiaRuntime = { gpuUuids: string[]; cudaDriver?: number } | null;
let nvidiaProbe: Promise<NvidiaRuntime> | null = null;

function runNvidiaSmi(): Promise<NvidiaRuntime> {
  return new Promise(resolve => {
    let output = '';
    let settled = false;
    const finish = (value: NvidiaRuntime) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn('nvidia-smi', ['-q'], { shell: false, windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => { proc.kill(); finish(null); }, 15000);
    proc.stdout?.on('data', data => { output += data.toString(); });
    proc.on('error', () => finish(null));
    proc.on('close', code => {
      if (code !== 0) { finish(null); return; }
      const parsed = parseNvidiaSmiQuery(output);
      finish(parsed.gpuUuids.length > 0 || parsed.cudaDriver !== undefined ? parsed : null);
    });
  });
}

/** The NVIDIA GPUs and driver, asked once per app run; null without a working nvidia-smi. */
export function nvidiaRuntime(): Promise<NvidiaRuntime> {
  nvidiaProbe ??= runNvidiaSmi().then(result => {
    if (!result) logger.info('Engine check: nvidia-smi gave no GPU details; GPU and driver changes are not checked');
    return result;
  });
  return nvidiaProbe;
}

/**
 * The installed TensorRT Python package's version: its dist-info folder
 * (`tensorrt_cu13_bindings-11.5.0.63.dist-info`), else `__version__` in the
 * package itself. TensorRT-RTX and the libs-only wheels are not it.
 */
export async function installedTensorRtVersion(sitePackages: string): Promise<string | undefined> {
  const entries = await fs.readdir(sitePackages).catch(() => [] as string[]);
  const versions = entries
    .map(entry => /^tensorrt(?:[-_]cu\d+)?(?:[-_]bindings)?-(\d[^-]*)\.dist-info$/i.exec(entry)?.[1])
    .filter((version): version is string => !!version);
  if (versions.length > 0) return versions[0];
  for (const file of ['__init__.py', 'version.py', '_version.py']) {
    const text = await fs.readFile(path.join(sitePackages, 'tensorrt', file), 'utf8').catch(() => '');
    const match = /__version__\s*=\s*["']([^"']+)["']/.exec(text);
    if (match) return match[1];
  }
  return undefined;
}

const shaCache = new Map<string, { stamp: string; sha: string }>();

/** SHA-256 of a file, remembered for as long as its size and modification time stay the same. */
export async function cachedFileSha256(file: string): Promise<string | undefined> {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat?.isFile()) return undefined;
  const stamp = `${stat.size}:${stat.mtimeMs}`;
  const cached = shaCache.get(file);
  if (cached?.stamp === stamp) return cached.sha;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const sha = hash.digest('hex');
  shaCache.set(file, { stamp, sha });
  return sha;
}

/**
 * What this machine runs now, for the engines whose recorded plugin binaries
 * are `pluginPaths`. Anything that could not be found out is left out.
 */
export async function currentEngineRuntime(options: {
  sitePackages: string;
  chosenCudaUuid?: string;
  pluginPaths: Iterable<string>;
}): Promise<CurrentRuntime> {
  const [tensorrt, nvidia] = await Promise.all([installedTensorRtVersion(options.sitePackages), nvidiaRuntime()]);
  const pluginSha256: Record<string, string> = {};
  for (const plugin of new Set(options.pluginPaths)) {
    const sha = await cachedFileSha256(plugin).catch(() => undefined);
    if (sha) pluginSha256[plugin] = sha;
  }
  return {
    ...(tensorrt ? { tensorrt } : {}),
    ...(nvidia?.gpuUuids.length ? { gpuUuids: nvidia.gpuUuids } : {}),
    ...(nvidia?.cudaDriver !== undefined ? { cudaDriver: nvidia.cudaDriver } : {}),
    ...(options.chosenCudaUuid ? { chosenGpuUuid: normalizeGpuUuid(options.chosenCudaUuid) } : {}),
    pluginSha256,
  };
}
