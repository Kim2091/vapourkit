import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', async () => {
  const p = await import('path');
  const o = await import('os');
  const root = p.join(o.tmpdir(), `vk-api3bridge-test-${process.pid}`);
  return { app: { isPackaged: false, getAppPath: () => root, getPath: () => root } };
});

vi.mock('./logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { inspectPeVapourSynthApi, syncApi3Bridge, syncExternalApi3Plugin } from './api3Bridge';
import { buildElf } from './elfTestFixture';

/** Builds a minimal valid PE32+ DLL buffer with the given export names. */
function makeFakePeDll(exportNames: string[]): Buffer {
  const peOffset = 0x80;
  const optSize = 0xf0; // PE32+
  const secOffset = peOffset + 24 + optSize;
  const rdataRaw = 0x200;
  const rdataVa = 0x1000;

  // Build export directory + name pointer table + name strings inside .rdata
  const namesTableOffset = 40;
  let cursor = namesTableOffset + exportNames.length * 4;
  const nameRvas: number[] = [];
  const nameBytes: Buffer[] = [];
  for (const name of exportNames) {
    nameRvas.push(rdataVa + cursor);
    const b = Buffer.from(`${name}\0`, 'ascii');
    nameBytes.push(b);
    cursor += b.length;
  }

  const rdata = Buffer.alloc(Math.max(0x200, cursor));
  rdata.writeUInt32LE(exportNames.length, 24); // NumberOfNames
  rdata.writeUInt32LE(rdataVa + namesTableOffset, 32); // AddressOfNames
  for (let i = 0; i < nameRvas.length; i++) {
    rdata.writeUInt32LE(nameRvas[i], namesTableOffset + i * 4);
    nameBytes[i].copy(rdata, nameRvas[i] - rdataVa);
  }

  const buf = Buffer.alloc(rdataRaw + rdata.length);
  buf.writeUInt16LE(0x5a4d, 0); // MZ
  buf.writeUInt32LE(peOffset, 0x3c);
  buf.writeUInt32LE(0x00004550, peOffset); // PE\0\0
  buf.writeUInt16LE(1, peOffset + 6); // NumberOfSections
  buf.writeUInt16LE(optSize, peOffset + 20);
  const optOff = peOffset + 24;
  buf.writeUInt16LE(0x20b, optOff); // PE32+
  buf.writeUInt32LE(rdataVa, optOff + 112); // Export Directory RVA
  buf.writeUInt32LE(rdata.length, optOff + 116);

  Buffer.from('.rdata\0\0', 'ascii').copy(buf, secOffset);
  buf.writeUInt32LE(rdata.length, secOffset + 8);
  buf.writeUInt32LE(rdataVa, secOffset + 12);
  buf.writeUInt32LE(rdata.length, secOffset + 16);
  buf.writeUInt32LE(rdataRaw, secOffset + 20);
  rdata.copy(buf, rdataRaw);
  return buf;
}

describe('inspectPeVapourSynthApi', () => {
  it('detects API 4, API 3, and non-plugin DLLs', () => {
    expect(inspectPeVapourSynthApi(makeFakePeDll(['VapourSynthPluginInit2']))).toBe('api4');
    expect(inspectPeVapourSynthApi(makeFakePeDll(['VapourSynthPluginInit']))).toBe('api3');
    expect(inspectPeVapourSynthApi(makeFakePeDll(['_VapourSynthPluginInit@12']))).toBe('api3');
    expect(inspectPeVapourSynthApi(makeFakePeDll(['VapourSynthPluginInit', 'VapourSynthPluginInit2']))).toBe('api4');
    expect(inspectPeVapourSynthApi(makeFakePeDll(['fftw_execute']))).toBe('other');
    expect(inspectPeVapourSynthApi(Buffer.from('not a pe'))).toBe('other');
  });
});

describe('syncApi3Bridge', () => {
  let root: string;
  let pluginsDir: string;
  let bridgeDir: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-bridge-'));
    pluginsDir = path.join(root, 'plugins');
    bridgeDir = path.join(root, 'bridge_src');
    await fs.mkdir(pluginsDir, { recursive: true });
    await fs.mkdir(bridgeDir, { recursive: true });
    await fs.writeFile(path.join(bridgeDir, 'vs_api3_bridge.dll'), 'bridge-bin');
    await fs.writeFile(path.join(bridgeDir, 'vs_api3_shim.dll'), 'shim-bin');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('moves API 3 DLLs into api3_compat/targets, skips crashing/API4/support DLLs, and writes manifest.vs', async () => {
    await fs.writeFile(path.join(pluginsDir, 'Retinex.dll'), makeFakePeDll(['VapourSynthPluginInit']));
    await fs.writeFile(path.join(pluginsDir, 'fft3dfilter.dll'), makeFakePeDll(['VapourSynthPluginInit']));
    await fs.writeFile(path.join(pluginsDir, 'vszip.dll'), makeFakePeDll(['VapourSynthPluginInit2']));
    await fs.writeFile(path.join(pluginsDir, 'libfftw3-3.dll'), makeFakePeDll(['fftw_plan']));

    const res = await syncApi3Bridge(pluginsDir, {
      bridgeSourceDir: bridgeDir,
      platform: 'win32',
      crashingFiles: ['fft3dfilter.dll'],
    });

    expect(res.wrapped).toEqual(['Retinex.dll']);
    expect(await fs.readFile(path.join(pluginsDir, 'api3_compat', 'manifest.vs'), 'utf8'))
      .toBe('[VapourSynth Manifest V1]\nRetinex\n');
    expect(await fs.readFile(path.join(pluginsDir, 'api3_compat', 'Retinex.dll'), 'utf8')).toBe('shim-bin');
    await expect(fs.access(path.join(pluginsDir, 'api3_compat', 'targets', 'Retinex.dll'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(pluginsDir, 'Retinex.dll'))).rejects.toThrow();
    await expect(fs.access(path.join(pluginsDir, 'vszip.dll'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(pluginsDir, 'libfftw3-3.dll'))).resolves.toBeUndefined();
  });

  it('removes stale wrapped API 3 copy when an API 4 replacement arrives at root', async () => {
    await fs.writeFile(path.join(pluginsDir, 'Retinex.dll'), makeFakePeDll(['VapourSynthPluginInit']));
    await syncApi3Bridge(pluginsDir, { bridgeSourceDir: bridgeDir, platform: 'win32' });

    await fs.writeFile(path.join(pluginsDir, 'Retinex.dll'), makeFakePeDll(['VapourSynthPluginInit2']));
    const res = await syncApi3Bridge(pluginsDir, { bridgeSourceDir: bridgeDir, platform: 'win32' });

    expect(res.removedStale).toContain('Retinex.dll');
    await expect(fs.access(path.join(pluginsDir, 'api3_compat'))).rejects.toThrow();
  });

  it('bridges an external API 3 plugin via .api3target', async () => {
    const migxDir = path.join(pluginsDir, 'migx');
    await fs.mkdir(migxDir, { recursive: true });
    const target = path.join(migxDir, 'vsmigx.dll');
    await fs.writeFile(target, makeFakePeDll(['VapourSynthPluginInit']));

    const status = await syncExternalApi3Plugin(pluginsDir, target, 'vsmigx', {
      bridgeSourceDir: bridgeDir,
      platform: 'win32',
    });

    expect(status).toBe('bridged');
    expect(await fs.readFile(path.join(pluginsDir, 'api3_compat', 'vsmigx.api3target'), 'utf8'))
      .toBe('../migx/vsmigx.dll\n');
    expect(await fs.readFile(path.join(pluginsDir, 'api3_compat', 'manifest.vs'), 'utf8'))
      .toBe('[VapourSynth Manifest V1]\nvsmigx\n');
  });
});

describe('syncApi3Bridge on Linux', () => {
  let root: string;
  let pluginsDir: string;
  let bridgeDir: string;
  const api3 = () => buildElf([['VapourSynthPluginInit', true]]);
  const api4 = () => buildElf([['VapourSynthPluginInit2', true]]);
  const exists = (rel: string) => fs.access(path.join(pluginsDir, rel)).then(() => true, () => false);

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-bridge-linux-'));
    pluginsDir = path.join(root, 'plugins');
    bridgeDir = path.join(root, 'bridge_src');
    await fs.mkdir(path.join(pluginsDir, 'bm3dcuda'), { recursive: true });
    await fs.mkdir(path.join(pluginsDir, 'bm3dcpu'), { recursive: true });
    await fs.mkdir(bridgeDir, { recursive: true });
    await fs.writeFile(path.join(bridgeDir, 'vs_api3_bridge.so'), 'bridge-bin');
    await fs.writeFile(path.join(bridgeDir, 'vs_api3_shim.so'), 'shim-bin');
    // Root and subfolder API 3 plugins, as the Linux wheels lay them out
    await fs.writeFile(path.join(pluginsDir, 'libwnnm.so'), api3());
    await fs.writeFile(path.join(pluginsDir, 'bm3dcuda', 'libbm3dcuda.so'), api3());
    // A manifest that loads only one of two builds of the same plugin
    await fs.writeFile(path.join(pluginsDir, 'bm3dcpu', 'libbm3dcpu.so'), api3());
    await fs.writeFile(path.join(pluginsDir, 'bm3dcpu', 'libbm3dcpu.zn4.so'), api3());
    await fs.writeFile(path.join(pluginsDir, 'bm3dcpu', 'manifest.vs'), '[VapourSynth Manifest V1]\nlibbm3dcpu\n');
    await fs.writeFile(path.join(pluginsDir, 'cas.so'), api4());
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('wraps root and subfolder API 3 plugins with the .so bridge, only those the loader would load', async () => {
    const res = await syncApi3Bridge(pluginsDir, { bridgeSourceDir: bridgeDir, platform: 'linux' });

    expect(res.wrapped.sort()).toEqual(['libbm3dcpu.so', 'libbm3dcuda.so', 'libwnnm.so']);
    expect(await fs.readFile(path.join(pluginsDir, 'api3_compat', 'manifest.vs'), 'utf8'))
      .toBe('[VapourSynth Manifest V1]\nlibbm3dcpu\nlibbm3dcuda\nlibwnnm\n');
    expect(await fs.readFile(path.join(pluginsDir, 'api3_compat', 'vs_api3_bridge.so'), 'utf8')).toBe('bridge-bin');
    expect(await fs.readFile(path.join(pluginsDir, 'api3_compat', 'libbm3dcuda.so'), 'utf8')).toBe('shim-bin');
    expect(await exists('api3_compat/targets/libbm3dcuda.so')).toBe(true);
    expect(await exists('bm3dcuda/libbm3dcuda.so')).toBe(false);
    // The build the manifest does not load is left to removeLinuxApi3Plugins
    expect(await exists('bm3dcpu/libbm3dcpu.zn4.so')).toBe(true);
    expect(await exists('cas.so')).toBe(true);
  });

  it('takes a moved plugin out of its folder manifest, so the core does not try to load it', async () => {
    await syncApi3Bridge(pluginsDir, { bridgeSourceDir: bridgeDir, platform: 'linux' });
    expect(await fs.readFile(path.join(pluginsDir, 'bm3dcpu', 'manifest.vs'), 'utf8')).toBe('[VapourSynth Manifest V1]\n');
  });

  it('unwraps a bridged plugin once a native API 4 build of it arrives', async () => {
    await syncApi3Bridge(pluginsDir, { bridgeSourceDir: bridgeDir, platform: 'linux' });
    await fs.writeFile(path.join(pluginsDir, 'bm3dcuda', 'libbm3dcuda.so'), api4());
    const res = await syncApi3Bridge(pluginsDir, { bridgeSourceDir: bridgeDir, platform: 'linux' });

    expect(res.removedStale).toContain('libbm3dcuda.so');
    expect(await exists('api3_compat/targets/libbm3dcuda.so')).toBe(false);
    expect(await exists('api3_compat/libbm3dcuda.so')).toBe(false);
  });

  it('does nothing without the Linux bridge binaries', async () => {
    await fs.rm(path.join(bridgeDir, 'vs_api3_bridge.so'));
    const res = await syncApi3Bridge(pluginsDir, { bridgeSourceDir: bridgeDir, platform: 'linux' });
    expect(res.wrapped).toEqual([]);
    expect(await exists('libwnnm.so')).toBe(true);
  });
});
