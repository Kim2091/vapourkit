import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// legacyCleanup imports constants.ts, which reads app paths at module scope.
vi.mock('electron', async () => {
  const p = await import('path');
  const o = await import('os');
  const root = p.join(o.tmpdir(), `vk-legacy-test-${process.pid}`);
  return { app: { isPackaged: false, getAppPath: () => root, getPath: () => root, getVersion: () => '0.0.0' } };
});

import { applyPluginCompatibilityFixes } from './legacyCleanup';
import { buildElf } from './elfTestFixture';

describe('applyPluginCompatibilityFixes: Linux bundled ROCm', () => {
  let plugins: string;

  beforeEach(async () => {
    plugins = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-plugins-'));
  });

  afterEach(async () => {
    await fs.rm(plugins, { recursive: true, force: true });
  });

  const folder = (name: string) => fs.mkdir(path.join(plugins, name), { recursive: true });
  const exists = (name: string) => fs.access(path.join(plugins, name)).then(() => true, () => false);

  it('drops every plugin that bundles its own ROCm on Linux', async () => {
    await folder('bm3dhip');
    await folder('dfttest2_hip');
    await folder('dfttest2_hiprtc');
    await folder('dfttest2_cpu');
    await folder('migx');
    await applyPluginCompatibilityFixes('amd', plugins, 'linux');
    expect(await exists('bm3dhip')).toBe(false);
    expect(await exists('dfttest2_hip')).toBe(false);
    expect(await exists('dfttest2_hiprtc')).toBe(false);
    // The CPU fallback and the system-ROCm MIGraphX plugin stay
    expect(await exists('dfttest2_cpu')).toBe(true);
    expect(await exists('migx')).toBe(true);
  });

  it('drops one even on its own, since system ROCm collides with it too', async () => {
    await folder('dfttest2_hiprtc');
    await applyPluginCompatibilityFixes('amd', plugins, 'linux');
    expect(await exists('dfttest2_hiprtc')).toBe(false);
  });

  it('leaves Windows alone, where DLLs do not interpose', async () => {
    await folder('bm3dhip');
    await folder('dfttest2_hip');
    await applyPluginCompatibilityFixes('amd', plugins, 'win32');
    expect(await exists('bm3dhip')).toBe(true);
  });
});

describe('applyPluginCompatibilityFixes: Windows MIGraphX runtime', () => {
  let plugins: string;

  beforeEach(async () => {
    plugins = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-plugins-'));
  });

  afterEach(async () => {
    await fs.rm(plugins, { recursive: true, force: true });
  });

  const exists = (rel: string) => fs.access(path.join(plugins, rel)).then(() => true, () => false);

  it('removes the runtime and its bridge entry, since MIGraphX is not offered on Windows (#20)', async () => {
    await fs.mkdir(path.join(plugins, 'migx', 'vsmlrt-hip'), { recursive: true });
    await fs.writeFile(path.join(plugins, 'migx', 'vsmigx.dll'), 'MZ');
    await fs.writeFile(path.join(plugins, 'migx', 'vsmlrt-hip', 'amdhip64_6.dll'), 'MZ');
    await fs.mkdir(path.join(plugins, 'api3_compat'), { recursive: true });
    await fs.writeFile(path.join(plugins, 'api3_compat', 'vsmigx.api3target'), '../migx/vsmigx.dll\n');
    await fs.writeFile(path.join(plugins, 'api3_compat', 'vsmigx.dll'), 'MZ');

    await applyPluginCompatibilityFixes('amd', plugins, 'win32');

    expect(await exists('migx')).toBe(false);
    expect(await exists('api3_compat/vsmigx.api3target')).toBe(false);
    expect(await exists('api3_compat/vsmigx.dll')).toBe(false);
  });

  it('leaves the Linux MIGraphX plugin folder alone', async () => {
    await fs.mkdir(path.join(plugins, 'migx'), { recursive: true });
    await applyPluginCompatibilityFixes('amd', plugins, 'linux');
    expect(await exists('migx')).toBe(true);
  });
});

describe('applyPluginCompatibilityFixes: Linux API 3 plugins', () => {
  let plugins: string;

  beforeEach(async () => {
    plugins = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-plugins-'));
    await fs.mkdir(path.join(plugins, 'bm3dcuda'));
    await fs.mkdir(path.join(plugins, 'lib64'));
    await fs.writeFile(path.join(plugins, 'libwnnm.so'), buildElf([['VapourSynthPluginInit', true]]));
    await fs.writeFile(path.join(plugins, 'bm3dcuda', 'libbm3dcuda.so'), buildElf([['VapourSynthPluginInit', true]]));
    await fs.writeFile(path.join(plugins, 'cas.so'), buildElf([['VapourSynthPluginInit2', true]]));
    await fs.writeFile(path.join(plugins, 'lib64', 'libncnn.so.1'), buildElf([['ncnn_create', true]]));
  });

  afterEach(async () => {
    await fs.rm(plugins, { recursive: true, force: true });
  });

  const exists = (name: string) => fs.access(path.join(plugins, name)).then(() => true, () => false);

  it('takes a removed plugin out of its folder manifest', async () => {
    await fs.mkdir(path.join(plugins, 'bm3dcpu'));
    await fs.writeFile(path.join(plugins, 'bm3dcpu', 'libbm3dcpu.so'), buildElf([['VapourSynthPluginInit', true]]));
    await fs.writeFile(path.join(plugins, 'bm3dcpu', 'manifest.vs'), '[VapourSynth Manifest V1]\nlibbm3dcpu\n');
    await applyPluginCompatibilityFixes('nvidia', plugins, 'linux');
    expect(await fs.readFile(path.join(plugins, 'bm3dcpu', 'manifest.vs'), 'utf8')).toBe('[VapourSynth Manifest V1]\n');
  });

  it('keeps bridged API 3 targets in api3_compat', async () => {
    await fs.mkdir(path.join(plugins, 'api3_compat', 'targets'), { recursive: true });
    await fs.writeFile(path.join(plugins, 'api3_compat', 'targets', 'libnlm.so'), buildElf([['VapourSynthPluginInit', true]]));
    await applyPluginCompatibilityFixes('nvidia', plugins, 'linux');
    expect(await exists('api3_compat/targets/libnlm.so')).toBe(true);
  });

  it('removes API 3-only plugins on Linux and keeps API 4 plugins and plain libraries', async () => {
    await applyPluginCompatibilityFixes('nvidia', plugins, 'linux');
    expect(await exists('libwnnm.so')).toBe(false);
    expect(await exists('bm3dcuda/libbm3dcuda.so')).toBe(false);
    expect(await exists('cas.so')).toBe(true);
    expect(await exists('lib64/libncnn.so.1')).toBe(true);
  });
});
