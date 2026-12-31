import { createHash } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { isolateMacModelPlugins, keepBundledSymbolsPrivate } from './machoSymbols';
import { logger } from './logger';

const PAGE = 4096;
const SIGNATURE = 3 * PAGE;
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest();

const uleb = (value: number) => {
  const bytes: number[] = [];
  do { bytes.push((value & 0x7f) | (value > 0x7f ? 0x80 : 0)); value >>>= 7; } while (value > 0);
  return bytes;
};

/** An exports trie with one branch per name, straight from the root. */
function trieOf(names: string[]): Buffer {
  const leaf = [2, 0, 0, 0]; // two bytes of data (flags, address), no children
  const size = 2 + names.reduce((sum, name) => sum + name.length + 1 + 2, 0);
  const root = [0, names.length];
  names.forEach((name, i) => {
    const child = uleb(size + i * leaf.length);
    root.push(...Buffer.from(name), 0, ...(child.length === 1 ? [child[0] | 0x80, 0] : child));
  });
  return Buffer.from([...root, ...names.flatMap(() => leaf)]);
}

/** A three-page library: header, the exports trie on page 1, the imports on page 2, an ad-hoc signature. */
function library(options: { exports: string[]; imports: [ordinal: number, name: string][]; cms?: number; format?: number }): Buffer {
  const data = Buffer.alloc(SIGNATURE + 400);
  const trie = trieOf(options.exports);
  data.writeUInt32LE(0xfeedfacf, 0);
  data.writeUInt32LE(3, 16);
  data.writeUInt32LE(0x918085, 24);
  [[0x80000033, PAGE, trie.length], [0x80000034, 2 * PAGE, 1000], [0x1d, SIGNATURE, 400]].forEach(([id, offset, size], i) => {
    [id, 16, offset, size].forEach((value, j) => data.writeUInt32LE(value, 32 + 16 * i + 4 * j));
  });
  trie.copy(data, PAGE);
  const symbols = 28 + 4 * options.imports.length;
  [0, 0, 28, symbols, options.imports.length, options.format ?? 1, 0].forEach((value, i) => data.writeUInt32LE(value, 2 * PAGE + 4 * i));
  let name = 1;
  options.imports.forEach(([ordinal, symbol], i) => {
    data.writeUInt32LE((ordinal | (name << 9)) >>> 0, 2 * PAGE + 28 + 4 * i);
    data.write(`${symbol}\0`, 2 * PAGE + symbols + name, 'latin1');
    name += symbol.length + 1;
  });
  // Superblob: a code directory at 28 and the (empty) certificate slot
  [0xfade0cc0, 400, 2, 0, 28, 0x10000, 380].forEach((value, i) => data.writeUInt32BE(value, SIGNATURE + 4 * i));
  const directory = SIGNATURE + 28;
  [0xfade0c02, 200, 0x20400, 2, 48, 44, 0, 3, SIGNATURE].forEach((value, i) => data.writeUInt32BE(value, directory + 4 * i));
  Buffer.from([32, 2, 0, 12]).copy(data, directory + 36);
  data.writeUInt32BE(0xfade0b01, SIGNATURE + 380);
  data.writeUInt32BE(options.cms ?? 8, SIGNATURE + 384);
  for (let page = 0; page < 3; page++) sha256(data.subarray(page * PAGE, (page + 1) * PAGE)).copy(data, directory + 48 + 32 * page);
  return data;
}

const COPY = '__ZN4onnx16TensorShapeProto8CopyFromERKS0_';
const PROTOBUF = '__ZN6google8protobuf8internal9ArenaImplE';
const ordinals = (data: Buffer, count: number) => Array.from({ length: count }, (_, i) => data[2 * PAGE + 28 + 4 * i]);
const signed = (data: Buffer) => [0, 1, 2].every(page =>
  sha256(data.subarray(page * PAGE, (page + 1) * PAGE)).equals(data.subarray(SIGNATURE + 76 + 32 * page, SIGNATURE + 108 + 32 * page)));

const vsort = () => library({
  exports: [COPY, PROTOBUF, '__Znwm'],
  imports: [[0xfd, COPY], [0xfd, '__Znwm'], [2, PROTOBUF], [0xfd, PROTOBUF], [0xfd, '__ZN4onnx7MissingE']],
});

describe('keepBundledSymbolsPrivate', () => {
  it('looks up the library\'s own ONNX and protobuf in the library only, and signs it again', () => {
    const before = vsort();
    expect(signed(before)).toBe(true);
    const after = keepBundledSymbolsPrivate(before)!;
    // operator new stays shared, a named library stays, and so does a symbol it does not have
    expect(ordinals(after, 5)).toEqual([0, 0xfd, 2, 0, 0xfd]);
    expect(after.readUInt32LE(24)).toBe(0x910085);
    expect(after.length).toBe(before.length);
    expect(signed(after)).toBe(true);
    expect(before.equals(vsort())).toBe(true);
  });

  it('has nothing to do the second time, or for other files', () => {
    expect(keepBundledSymbolsPrivate(keepBundledSymbolsPrivate(vsort())!)).toBeNull();
    expect(keepBundledSymbolsPrivate(library({ exports: ['_VapourSynthPluginInit2'], imports: [[0xfd, '__Znwm']] }))).toBeNull();
    expect(keepBundledSymbolsPrivate(Buffer.from('not a library'))).toBeNull();
  });

  it('refuses a layout or signature it does not know', () => {
    const make = (extra: object) => library({ exports: [COPY], imports: [[0xfd, COPY]], ...extra });
    expect(() => keepBundledSymbolsPrivate(make({ format: 3 }))).toThrow(/import table/);
    expect(() => keepBundledSymbolsPrivate(make({ cms: 900 }))).toThrow(/certificate/);
  });
});

describe('isolateMacModelPlugins', () => {
  let plugins: string;
  beforeEach(async () => { plugins = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-macho-')); vi.clearAllMocks(); });
  afterEach(() => fs.remove(plugins));

  it('replaces the plugin with a new file, once', async () => {
    const file = path.join(plugins, 'ort', 'libvsort.dylib');
    await fs.outputFile(file, vsort());
    const { ino } = await fs.stat(file);
    await isolateMacModelPlugins(plugins);
    expect((await fs.readFile(file)).equals(keepBundledSymbolsPrivate(vsort())!)).toBe(true);
    if (process.platform !== 'win32') expect((await fs.stat(file)).ino).not.toBe(ino);
    await isolateMacModelPlugins(plugins);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(await fs.readdir(path.dirname(file))).toEqual(['libvsort.dylib']);
  });

  it('leaves a plugin it cannot change as it was, and says so', async () => {
    const file = path.join(plugins, 'ov', 'libvsov.dylib');
    const odd = library({ exports: [COPY], imports: [[0xfd, COPY]], cms: 900 });
    await fs.outputFile(file, odd);
    await isolateMacModelPlugins(plugins);
    expect((await fs.readFile(file)).equals(odd)).toBe(true);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
