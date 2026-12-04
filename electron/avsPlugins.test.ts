import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import { validateFilterTemplate } from './filterValidation';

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
  avsTemplateFor,
  importAvsPlugin,
  isSafeAvsFilename,
  isSingleClipOptionalAvsFunction,
  listAvsPlugins,
  readPeInfo,
  removeAvsPlugin,
  scanAvsPlugin,
} from './avsPlugins';

/**
 * The smallest PE file readPeInfo needs: headers, one section, and an
 * import and a delay-import table naming the given DLLs.
 */
function fakePe(machine: number, imports: string[], delayed: string[] = []): Buffer {
  const buf = Buffer.alloc(0x600);
  buf.writeUInt16LE(0x5a4d, 0);
  buf.writeUInt32LE(0x40, 0x3c);
  const pe = 0x40;
  buf.writeUInt32LE(0x00004550, pe);
  buf.writeUInt16LE(machine, pe + 4);
  buf.writeUInt16LE(1, pe + 6);
  buf.writeUInt16LE(240, pe + 20);
  const optional = pe + 24;
  buf.writeUInt16LE(0x20b, optional);
  const dirs = optional + 112;
  const section = optional + 240;
  buf.writeUInt32LE(0x400, section + 8);
  buf.writeUInt32LE(0x1000, section + 12);
  buf.writeUInt32LE(0x400, section + 16);
  buf.writeUInt32LE(0x200, section + 20);
  const raw = (rva: number) => rva - 0x1000 + 0x200;
  let names = 0x1200;
  const name = (text: string) => {
    const rva = names;
    buf.write(`${text}\0`, raw(rva), 'latin1');
    names += text.length + 1;
    return rva;
  };
  buf.writeUInt32LE(0x1000, dirs + 8);
  buf.writeUInt32LE((imports.length + 1) * 20, dirs + 12);
  imports.forEach((dll, i) => buf.writeUInt32LE(name(dll), raw(0x1000 + i * 20) + 12));
  if (delayed.length > 0) {
    buf.writeUInt32LE(0x1100, dirs + 13 * 8);
    buf.writeUInt32LE((delayed.length + 1) * 32, dirs + 13 * 8 + 4);
    delayed.forEach((dll, i) => buf.writeUInt32LE(name(dll), raw(0x1100 + i * 32) + 4));
  }
  return buf;
}

const probeReturns = (funcs: Array<{ name: string; signature: string }>, seen?: (dll: string) => void) =>
  mocks.exec.mockImplementation((_py, args: string[], _opts, done) => {
    seen?.(args[3]);
    done(null, JSON.stringify(funcs.map(f => ({ ...f, returns: 'clip:vnode;' }))), '');
  });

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
      variables: { p1: expect.objectContaining({ type: 'string', default: '' }) },
    }));
    expect(mocks.save.mock.calls[0][0].code).toContain('avs_args=vk_avs_args({\n    "p1": ("int", {{p1}}),\n}))');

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

  it('copies the DLLs a plugin uses, probes the copy, and removes them with it', async () => {
    const srcDir = path.join(root, 'download');
    await fs.ensureDir(srcDir);
    await fs.writeFile(path.join(srcDir, 'FFT3D.dll'), fakePe(0x8664, ['KERNEL32.dll', 'libhelper.dll']));
    await fs.writeFile(path.join(srcDir, 'libhelper.dll'), 'helper');
    await fs.writeFile(path.join(srcDir, 'libfftw3f-3.dll'), 'fftw');
    await fs.writeFile(path.join(srcDir, 'Unrelated.dll'), 'other');
    let stagedFiles: string[] = [];
    probeReturns([{ name: 'FFT3DFilter', signature: 'clip:vnode;sigma:float:opt;' }], dll => {
      expect(path.dirname(dll)).not.toBe(srcDir);
      stagedFiles = fs.readdirSync(path.dirname(dll)).sort();
    });

    const res = await importAvsPlugin(path.join(srcDir, 'FFT3D.dll'), 'win32');
    expect(stagedFiles).toEqual(['FFT3D.dll', 'libfftw3f-3.dll', 'libhelper.dll']);
    expect(res.companions).toEqual(['libfftw3f-3.dll', 'libhelper.dll']);
    expect(res.message).toContain('Copied the DLLs it uses: libfftw3f-3.dll, libhelper.dll');
    expect(fs.readdirSync(path.join(root, 'avs-plugins')).sort()).toEqual(['FFT3D.dll', 'libfftw3f-3.dll', 'libhelper.dll']);

    const listed = await listAvsPlugins('win32');
    expect(listed.plugins.map(p => [p.filename, p.tracked, p.companions])).toEqual([
      ['FFT3D.dll', true, ['libfftw3f-3.dll', 'libhelper.dll']],
    ]);

    await removeAvsPlugin('FFT3D.dll', 'win32');
    expect(fs.readdirSync(path.join(root, 'avs-plugins'))).toEqual([]);
  });

  it('keeps a helper another imported plugin still uses, and one put there by hand', async () => {
    const srcDir = path.join(root, 'download');
    await fs.ensureDir(srcDir);
    await fs.writeFile(path.join(srcDir, 'A.dll'), fakePe(0x8664, []));
    await fs.writeFile(path.join(srcDir, 'B.dll'), fakePe(0x8664, ['libmanual.dll']));
    await fs.writeFile(path.join(srcDir, 'libfftw3f-3.dll'), 'fftw');
    await fs.writeFile(path.join(srcDir, 'libmanual.dll'), 'new');
    await fs.ensureDir(path.join(root, 'avs-plugins'));
    await fs.writeFile(path.join(root, 'avs-plugins', 'libmanual.dll'), 'mine');
    probeReturns([{ name: 'F', signature: 'clip:vnode;' }]);

    await importAvsPlugin(path.join(srcDir, 'A.dll'), 'win32');
    const b = await importAvsPlugin(path.join(srcDir, 'B.dll'), 'win32');
    expect(b.companions).toEqual(['libfftw3f-3.dll']);
    expect(await fs.readFile(path.join(root, 'avs-plugins', 'libmanual.dll'), 'utf8')).toBe('mine');

    await removeAvsPlugin('A.dll', 'win32');
    expect(await fs.pathExists(path.join(root, 'avs-plugins', 'libfftw3f-3.dll'))).toBe(true);
    await removeAvsPlugin('B.dll', 'win32');
    expect(fs.readdirSync(path.join(root, 'avs-plugins'))).toEqual(['libmanual.dll']);
  });

  it('turns a 32-bit DLL away before loading it', async () => {
    const srcDir = path.join(root, 'download');
    await fs.ensureDir(srcDir);
    await fs.writeFile(path.join(srcDir, 'Old.dll'), fakePe(0x14c, []));
    await expect(importAvsPlugin(path.join(srcDir, 'Old.dll'), 'win32')).rejects.toThrow('32-bit DLL');
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it('names the functions it made no template for', async () => {
    const srcDir = path.join(root, 'download');
    await fs.ensureDir(srcDir);
    await fs.writeFile(path.join(srcDir, 'Masks.dll'), 'x');
    probeReturns([
      { name: 'Blur', signature: 'clip:vnode;' },
      { name: 'Merge', signature: 'a:vnode;b:vnode;' },
      { name: 'Expr', signature: 'clip:vnode;expr:data;' },
    ]);
    const res = await importAvsPlugin(path.join(srcDir, 'Masks.dll'), 'win32');
    expect(res.templates).toEqual(['AVS Masks Blur']);
    expect(res.skipped).toEqual(['Merge', 'Expr']);
    expect(res.message).toContain('No template for Merge, Expr: they take a second clip or a required setting');
    expect(res.message).toContain('vk_avs_call(clip, "Merge", ...)');
  });

  it('makes templates for a DLL copied into the folder by hand', async () => {
    await fs.ensureDir(path.join(root, 'avs-plugins'));
    await fs.writeFile(path.join(root, 'avs-plugins', 'Hand.dll'), 'x');
    expect((await listAvsPlugins('win32')).plugins.map(p => [p.filename, p.tracked])).toEqual([['Hand.dll', false]]);

    probeReturns([{ name: 'Clean', signature: 'clip:vnode;' }], dll => {
      expect(dll).toBe(path.join(root, 'avs-plugins', 'Hand.dll'));
    });
    const res = await scanAvsPlugin('Hand.dll', 'win32');
    expect(res.templates).toEqual(['AVS Hand Clean']);
    expect(res.message).toMatch(/^Scanned Hand\.dll/);
    expect((await listAvsPlugins('win32')).plugins.map(p => [p.filename, p.tracked, p.templates])).toEqual([['Hand.dll', true, ['AVS Hand Clean']]]);
    await expect(scanAvsPlugin('../x.dll', 'win32')).rejects.toThrow('Invalid');
  });
});

describe('generated templates and PE headers', () => {
  it('declares each optional setting, leaves arrays, clips and compatpack in code', () => {
    const template = avsTemplateFor('Deblock.dll', {
      name: 'Deblock',
      signature: 'clip:vnode;quant:int:opt;aOffset:float:opt;mode:data:opt;planes:int[]:opt;ref:vnode:opt;compatpack:int:opt;',
      returns: 'clip:vnode;',
    });
    expect(() => validateFilterTemplate(template)).not.toThrow();
    expect(Object.keys(template.variables ?? {})).toEqual(['quant', 'aOffset', 'mode']);
    expect(template.variables?.quant).toMatchObject({ type: 'string', default: '', label: 'quant' });
    expect(template.variables?.quant.description).toContain('Whole number');
    expect(template.code).toBe([
      'vk_avs_load("Deblock.dll")',
      '# Empty settings use the plugin\'s defaults. Clips the plugin cannot take',
      '# in their format are converted for it and back.',
      'clip = vk_avs_call(clip, "Deblock", avs_args=vk_avs_args({',
      '    "quant": ("int", {{quant}}),',
      '    "aOffset": ("float", {{aOffset}}),',
      '    "mode": ("data", {{mode}}),',
      '}))',
    ].join('\n'));
  });

  it('keeps a function without settings to one call and no variables', () => {
    const template = avsTemplateFor('X.dll', { name: 'Fix', signature: 'clip:vnode;', returns: '' });
    expect(template.code).toBe('vk_avs_load("X.dll")\nclip = vk_avs_call(clip, "Fix")');
    expect(template.variables).toBeUndefined();
  });

  it('reads the machine and the import and delay-import tables', () => {
    expect(readPeInfo(fakePe(0x8664, ['KERNEL32.dll', 'libfoo.dll'], ['libbar.dll']))).toEqual({
      machine: 0x8664,
      imports: ['KERNEL32.dll', 'libfoo.dll', 'libbar.dll'],
    });
    expect(readPeInfo(Buffer.from('not a dll'))).toBeNull();
    const broken = fakePe(0x8664, ['a.dll']);
    broken.writeUInt32LE(0x99999, 0x40 + 24 + 112 + 8);
    expect(readPeInfo(broken)).toBeNull();
  });
});
