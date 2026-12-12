import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { cachedFileSha256, installedTensorRtVersion, parseNvidiaSmiQuery } from './engineRuntime';

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await fs.remove(dir); });

describe('the machine an engine runs on', () => {
  it("reads the GPUs and the driver's CUDA version from nvidia-smi -q", () => {
    const output = [
      '==============NVSMI LOG==============',
      'Driver Version                            : 580.65.06',
      'CUDA Version                              : 13.0',
      'Attached GPUs                             : 1',
      'GPU 00000000:01:00.0',
      '    Product Name                          : NVIDIA GeForce RTX 5080',
      '    GPU UUID                              : GPU-01234567-89ab-cdef-0123-456789abcdef',
    ].join('\n');
    expect(parseNvidiaSmiQuery(output)).toEqual({ gpuUuids: ['0123456789abcdef0123456789abcdef'], cudaDriver: 13000 });
    expect(parseNvidiaSmiQuery('CUDA Version : 12.8')).toEqual({ gpuUuids: [], cudaDriver: 12080 });
    expect(parseNvidiaSmiQuery('nothing useful')).toEqual({ gpuUuids: [] });
  });

  it('reads the CUDA UMD Version once the deprecated CUDA Version line is gone', () => {
    const both = [
      'Driver Version                            : 617.14',
      'CUDA Version                              : 13.4 [Deprecated; will be removed in CUDA 14.0. Use CUDA UMD Version instead]',
      'CUDA UMD Version                          : 13.4',
    ].join('\n');
    expect(parseNvidiaSmiQuery(both).cudaDriver).toBe(13040);
    expect(parseNvidiaSmiQuery('Driver Version : 700.01\nCUDA UMD Version : 14.1').cudaDriver).toBe(14010);
    expect(parseNvidiaSmiQuery('CUDA Version [Deprecated; use CUDA UMD Version] : 13.4').cudaDriver).toBe(13040);
  });

  it('reads the installed TensorRT version from its package, not TensorRT-RTX', async () => {
    const site = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-site-')); dirs.push(site);
    for (const dir of ['tensorrt_rtx_cu13_bindings-1.7.1.116.dist-info', 'tensorrt_cu13_libs-11.5.0.63.dist-info', 'tensorrt_cu13_bindings-11.5.0.63.dist-info']) {
      await fs.ensureDir(path.join(site, dir));
    }
    expect(await installedTensorRtVersion(site)).toBe('11.5.0.63');
    const bare = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-site-')); dirs.push(bare);
    await fs.outputFile(path.join(bare, 'tensorrt', '__init__.py'), '__version__ = "10.13.0.35"\n');
    expect(await installedTensorRtVersion(bare)).toBe('10.13.0.35');
    expect(await installedTensorRtVersion(path.join(bare, 'missing'))).toBeUndefined();
  });

  it('hashes a plugin again only after it changes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-plugin-')); dirs.push(dir);
    const file = path.join(dir, 'libvstrt.so');
    await fs.writeFile(file, 'one');
    const first = await cachedFileSha256(file);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    await fs.writeFile(file, 'two!');
    expect(await cachedFileSha256(file)).not.toBe(first);
    expect(await cachedFileSha256(path.join(dir, 'gone.so'))).toBeUndefined();
  });
});
