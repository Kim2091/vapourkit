// electron/elfPluginApi.ts
//
// Which VapourSynth API a Linux plugin (.so) exports, read from its dynamic
// symbol table. The ELF counterpart of inspectPeVapourSynthApi in
// api3Bridge.ts. Reads only the headers and .dynsym/.dynstr, never the whole
// file: plugin folders also hold large vendored libraries (TensorRT, ncnn).
//
// Imports nothing from Electron, so it is testable on its own.

import { promises as fs } from 'fs';

export type ElfVapourSynthApi = 'api4' | 'api3' | 'other';

const API4_EXPORT = 'VapourSynthPluginInit2';
const API3_EXPORT = 'VapourSynthPluginInit';
const SHT_DYNSYM = 11;
const SHN_UNDEF = 0;
const ELF64_SHDR_SIZE = 64;
const ELF64_SYM_SIZE = 24;
// .dynsym/.dynstr of a plugin are kilobytes; a bound keeps a corrupt header
// from asking for gigabytes.
const MAX_TABLE_BYTES = 64 * 1024 * 1024;

type Reader = (offset: number, length: number) => Promise<Buffer>;

/** Classifies an ELF64 little-endian shared object through `read`. */
export async function inspectElfVapourSynthApi(read: Reader): Promise<ElfVapourSynthApi> {
  const header = await read(0, 64);
  if (header.length < 64
    || header[0] !== 0x7f || header[1] !== 0x45 || header[2] !== 0x4c || header[3] !== 0x46
    || header[4] !== 2 /* ELFCLASS64 */ || header[5] !== 1 /* ELFDATA2LSB */) {
    return 'other';
  }

  const shoff = Number(header.readBigUInt64LE(0x28));
  const shentsize = header.readUInt16LE(0x3a);
  const shnum = header.readUInt16LE(0x3c);
  if (shoff === 0 || shnum === 0 || shentsize < ELF64_SHDR_SIZE) return 'other';

  const table = await read(shoff, shnum * shentsize);
  if (table.length < shnum * shentsize) return 'other';
  const section = (index: number) => {
    const base = index * shentsize;
    return {
      type: table.readUInt32LE(base + 4),
      offset: Number(table.readBigUInt64LE(base + 24)),
      size: Number(table.readBigUInt64LE(base + 32)),
      link: table.readUInt32LE(base + 40),
    };
  };

  for (let i = 0; i < shnum; i++) {
    const dynsym = section(i);
    if (dynsym.type !== SHT_DYNSYM) continue;
    if (dynsym.link >= shnum) return 'other';
    const dynstr = section(dynsym.link);
    if (dynsym.size > MAX_TABLE_BYTES || dynstr.size > MAX_TABLE_BYTES) return 'other';

    const symbols = await read(dynsym.offset, dynsym.size);
    const strings = await read(dynstr.offset, dynstr.size);
    let api3 = false;
    for (let base = 0; base + ELF64_SYM_SIZE <= symbols.length; base += ELF64_SYM_SIZE) {
      if (symbols.readUInt16LE(base + 6) === SHN_UNDEF) continue;
      const nameOffset = symbols.readUInt32LE(base);
      if (nameOffset >= strings.length) continue;
      const end = strings.indexOf(0, nameOffset);
      const name = strings.toString('latin1', nameOffset, end < 0 ? strings.length : end);
      if (name === API4_EXPORT) return 'api4';
      if (name === API3_EXPORT) api3 = true;
    }
    return api3 ? 'api3' : 'other';
  }
  return 'other';
}

/** inspectElfVapourSynthApi for a file on disk; unreadable files are 'other'. */
export async function inspectElfVapourSynthApiFile(filePath: string): Promise<ElfVapourSynthApi> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, 'r');
    const file = handle;
    return await inspectElfVapourSynthApi(async (offset, length) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    });
  } catch {
    return 'other';
  } finally {
    await handle?.close().catch(() => {});
  }
}
