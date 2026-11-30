import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { inspectElfVapourSynthApi, inspectElfVapourSynthApiFile } from './elfPluginApi';
import { buildElf } from './elfTestFixture';

const reader = (buffer: Buffer) => async (offset: number, length: number) => buffer.subarray(offset, offset + length);

describe('inspectElfVapourSynthApi', () => {
  it('reads an API 4 plugin, even one that also exports the API 3 entry', async () => {
    expect(await inspectElfVapourSynthApi(reader(buildElf([['VapourSynthPluginInit2', true]])))).toBe('api4');
    expect(await inspectElfVapourSynthApi(reader(buildElf([
      ['VapourSynthPluginInit', true], ['VapourSynthPluginInit2', true],
    ])))).toBe('api4');
  });

  it('reads an API 3-only plugin', async () => {
    expect(await inspectElfVapourSynthApi(reader(buildElf([['foo', true], ['VapourSynthPluginInit', true]])))).toBe('api3');
  });

  it('ignores imported (undefined) symbols and plain libraries', async () => {
    expect(await inspectElfVapourSynthApi(reader(buildElf([['VapourSynthPluginInit', false]])))).toBe('other');
    expect(await inspectElfVapourSynthApi(reader(buildElf([['cudaMalloc', true]])))).toBe('other');
  });

  it('treats non-ELF and truncated files as other', async () => {
    expect(await inspectElfVapourSynthApi(reader(Buffer.from('MZ not an elf')))).toBe('other');
    expect(await inspectElfVapourSynthApi(reader(buildElf([['VapourSynthPluginInit', true]]).subarray(0, 100)))).toBe('other');
  });

  it('reads files from disk, and an unreadable path is other', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-elf-'));
    try {
      const file = path.join(dir, 'libwnnm.so');
      fs.writeFileSync(file, buildElf([['VapourSynthPluginInit', true]]));
      expect(await inspectElfVapourSynthApiFile(file)).toBe('api3');
      expect(await inspectElfVapourSynthApiFile(path.join(dir, 'missing.so'))).toBe('other');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
