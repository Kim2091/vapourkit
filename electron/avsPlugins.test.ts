import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  save: vi.fn(),
  remove: vi.fn(),
  openPath: vi.fn(),
}));

vi.mock('child_process', () => ({ execFile: mocks.exec }));
vi.mock('electron', () => ({
  shell: { openPath: mocks.openPath },
}));
vi.mock('./constants', async () => {
  const p = await import('path');
  const o = await import('os');
  const root = p.join(o.tmpdir(), 'vk-avs-test-' + process.pid);
  return {
    IS_WINDOWS: true,
    PATHS: {
      PYTHON: 'python',
      CONFIG: p.join(root, 'config'),
      AVS_PLUGINS: p.join(root, 'avs-plugins'),
    },
  };
});
vi.mock('./utils', () => ({ setupVSEnvironment: () => ({}) }));
vi.mock('./templateManager', () => ({
  TemplateManager: class {
    async loadTemplates() { return []; }
    saveTemplate = mocks.save;
    rollbackCreatedTemplate = mocks.remove;
  },
}));

import {
  importAvsPlugin,
  isSafeAvsFilename,
  isSingleClipOptionalAvsFunction,
  listAvsPlugins,
  removeAvsPlugin,
} from './avsPlugins';

const root = path.join(os.tmpdir(), 'vk-avs-test-' + process.pid);

beforeEach(async () => {
  await fs.remove(root);
  mocks.exec.mockReset();
  mocks.save.mockReset().mockResolvedValue(undefined);
  mocks.remove.mockReset().mockResolvedValue(undefined);
  mocks.openPath.mockReset().mockResolvedValue('');
});

afterEach(async () => {
  await fs.remove(root);
});

describe('isSafeAvsFilename and signature matching', () => {
  it('accepts safe .dll basenames and rejects traversal or non-dlls', () => {
    expect(isSafeAvsFilename('DeSpot.dll')).toBe(true);
    expect(isSafeAvsFilename('my-plugin_64.dll')).toBe(true);
    expect(isSafeAvsFilename('../evil.dll')).toBe(false);
    expect(isSafeAvsFilename('sub/DeSpot.dll')).toBe(false);
    expect(isSafeAvsFilename('script.avs')).toBe(false);
    expect(isSafeAvsFilename('')).toBe(false);
  });

  it('recognizes single-clip AviSynth functions with optional trailing arguments', () => {
    expect(isSingleClipOptionalAvsFunction({ name: 'DeSpot', signature: 'clip:vnode;p1:int:opt;', returns: 'clip:vnode;' })).toBe(true);
    expect(isSingleClipOptionalAvsFunction({ name: 'VkAvsGain', signature: 'c1:vnode;gain:int:opt;compatpack:int:opt;', returns: 'any' })).toBe(true);
    expect(isSingleClipOptionalAvsFunction({ name: 'VkAvsGain16', signature: 'c1:vnode;gain:int:opt;compatpack:int:opt;', returns: 'any' })).toBe(true);
    expect(isSingleClipOptionalAvsFunction({ name: 'VkAvsTwoClips', signature: 'c1:vnode;c2:vnode;compatpack:int:opt;', returns: 'any' })).toBe(false);
    expect(isSingleClipOptionalAvsFunction({ name: 'LoadPlugin', signature: 'path:data;', returns: '' })).toBe(false);
    expect(isSingleClipOptionalAvsFunction({ name: 'MergeTwo', signature: 'c1:vnode;c2:vnode;', returns: 'clip:vnode;' })).toBe(false);
  });
});

describe('AviSynth Tier 1 plugin manager', () => {
  it('returns unsupported on non-Windows platforms', async () => {
    expect(await listAvsPlugins('linux')).toEqual({
      supported: false,
      pluginsDir: path.join(root, 'avs-plugins'),
      plugins: [],
    });
    await expect(removeAvsPlugin('DeSpot.dll', 'linux')).rejects.toThrow('only supported on Windows');
  });

  it('probes a DLL, copies it to avs-plugins, creates templates, and removes cleanly', async () => {
    const srcDir = path.join(root, 'src');
    await fs.ensureDir(srcDir);
    const srcDll = path.join(srcDir, 'DeSpot.dll');
    await fs.writeFile(srcDll, 'fake-x64-dll');

    mocks.exec.mockImplementation((_py, _args, _opts, done) => {
      done(null, JSON.stringify([{ name: 'DeSpot', signature: 'clip:vnode;p1:int:opt;', returns: 'clip:vnode;' }]), '');
    });

    const res = await importAvsPlugin(srcDll, 'win32');
    expect(res.filename).toBe('DeSpot.dll');
    expect(res.templates).toEqual(['AVS DeSpot DeSpot']);
    expect(await fs.pathExists(path.join(root, 'avs-plugins', 'DeSpot.dll'))).toBe(true);
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({
      name: 'AVS DeSpot DeSpot',
      category: ['AviSynth'],
      code: 'vk_avs_load("DeSpot.dll")\n# Pass depth=8 if this plugin only supports 8-bit input.\nclip = vk_avs_call(clip, "DeSpot")',
    }));

    const listed = await listAvsPlugins('win32');
    expect(listed.supported).toBe(true);
    expect(listed.plugins).toHaveLength(1);
    expect(listed.plugins[0].templates).toEqual(['AVS DeSpot DeSpot']);

    await removeAvsPlugin('DeSpot.dll', 'win32');
    expect(await fs.pathExists(path.join(root, 'avs-plugins', 'DeSpot.dll'))).toBe(false);
    expect(mocks.remove).toHaveBeenCalledWith('AVS DeSpot DeSpot');
  });

  it('rejects 32-bit DLL errors without copying into avs-plugins', async () => {
    const srcDir = path.join(root, 'src');
    await fs.ensureDir(srcDir);
    const srcDll = path.join(srcDir, 'old32.dll');
    await fs.writeFile(srcDll, 'fake-x86-dll');

    mocks.exec.mockImplementation((_py, _args, _opts, done) => {
      done(new Error('WinError 193: %1 is not a valid Win32 application'), '', 'WinError 193: %1 is not a valid Win32 application');
    });

    await expect(importAvsPlugin(srcDll, 'win32')).rejects.toThrow('64-bit (x64) C++ AviSynth/AviSynth+ plugins (AvisynthPluginInit2/3)');
    expect(await fs.pathExists(path.join(root, 'avs-plugins', 'old32.dll'))).toBe(false);
  });

  it('rejects C-plugin or non-plugin DLLs without AvisynthPluginInit2/3 entry point', async () => {
    const srcDir = path.join(root, 'src');
    await fs.ensureDir(srcDir);
    const srcDll = path.join(srcDir, 'cplugin.dll');
    await fs.writeFile(srcDll, 'fake-c-plugin-dll');

    mocks.exec.mockImplementation((_py, _args, _opts, done) => {
      done(
        new Error('Command failed'),
        '',
        'vapoursynth.Error: Avisynth Loader: no entry point found',
      );
    });

    await expect(importAvsPlugin(srcDll, 'win32')).rejects.toThrow('AvisynthPluginInit2/3');
    expect(await fs.pathExists(path.join(root, 'avs-plugins', 'cplugin.dll'))).toBe(false);
  });
});
