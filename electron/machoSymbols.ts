// electron/machoSymbols.ts
//
// Makes the vs-mlrt plugins on macOS use their own copy of ONNX and protobuf.
//
// libvsort (CoreML) and libvsov (OpenVINO, part of vsjetpack) each carry ONNX,
// protobuf and Abseil inside, and so do libvsncnn and Python's onnx package,
// in other versions. All of them export those C++ symbols as weak definitions,
// which macOS shares between every library in a process: the first one loaded
// wins. vsort then ran half on its own protobuf and half on another's, and
// crashed on every model (SIGSEGV in TensorShapeProto::CopyFrom, vs-mlrt
// 17.1.1). RIFE and DPIR import onnx themselves, so leaving one of the
// libraries out is not enough.
//
// The plugins should have been linked with those symbols hidden. This does
// what is left to do afterwards:
//   - the imports macOS would look up in every library, and that the plugin
//     has itself, are looked up in the plugin only;
//   - the plugin no longer offers its own copy to the others.
// Both change bytes in place, so the ad-hoc signature stays the same size and
// only the checksums of the changed pages are computed again. macOS refuses to
// load a library whose pages do not match them.

import { createHash } from 'crypto';
import * as fs from 'fs-extra';
import * as path from 'path';
import { logger } from './logger';

const MH_MAGIC_64 = 0xfeedfacf;
const MH_WEAK_DEFINES = 0x8000;
const LC_CODE_SIGNATURE = 0x1d;
const LC_DYLD_EXPORTS_TRIE = 0x80000033;
const LC_DYLD_CHAINED_FIXUPS = 0x80000034;
/** Import ordinals: look in every library, and look in this one. */
const WEAK_LOOKUP = 0xfd;
const SELF = 0;
const CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0;
const CSMAGIC_CODEDIRECTORY = 0xfade0c02;
/** CSSLOT_SIGNATURESLOT: holds a certificate's signature, empty (8 bytes) when ad-hoc. */
const CSSLOT_CMS = 0x10000;
const HASH_SHA256 = 2;

/** The bundled libraries' own names; standard C++ ones such as operator new stay shared. */
const PRIVATE_SYMBOL = /4onnx|google8protobuf|4absl|^_Absl/;

function readUleb(data: Buffer, start: number): [value: number, next: number] {
  let value = 0;
  let scale = 1;
  let at = start;
  for (;;) {
    const byte = data[at++];
    if (byte === undefined) throw new Error('truncated number');
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) return [value, at];
    scale *= 128;
  }
}

/** Every name in an exports trie. */
function readExports(trie: Buffer): Set<string> {
  const names = new Set<string>();
  const pending: [node: number, prefix: string][] = trie.length > 0 ? [[0, '']] : [];
  const seen = new Set<number>();
  while (pending.length > 0) {
    const [node, prefix] = pending.pop()!;
    if (seen.has(node)) throw new Error('looping exports trie');
    seen.add(node);
    const [size, body] = readUleb(trie, node);
    if (size > 0) names.add(prefix);
    let at = body + size;
    for (let children = trie[at++] ?? 0; children > 0; children--) {
      const end = trie.indexOf(0, at);
      if (end < 0) throw new Error('truncated exports trie');
      const [child, next] = readUleb(trie, end + 1);
      pending.push([child, prefix + trie.toString('latin1', at, end)]);
      at = next;
    }
  }
  return names;
}

/**
 * A copy of the library that keeps its ONNX, protobuf and Abseil to itself, or
 * null when there is nothing to change (already done, or not such a library).
 * Throws when it needs the change but has a layout this does not know.
 */
export function keepBundledSymbolsPrivate(original: Buffer): Buffer | null {
  if (original.length < 32 || original.readUInt32LE(0) !== MH_MAGIC_64) return null;
  const found = new Map<number, { offset: number; size: number }>();
  let command = 32;
  for (let i = original.readUInt32LE(16); i > 0; i--) {
    const id = original.readUInt32LE(command);
    if (id === LC_CODE_SIGNATURE || id === LC_DYLD_EXPORTS_TRIE || id === LC_DYLD_CHAINED_FIXUPS) {
      found.set(id, { offset: original.readUInt32LE(command + 8), size: original.readUInt32LE(command + 12) });
    }
    command += original.readUInt32LE(command + 4);
  }
  const trie = found.get(LC_DYLD_EXPORTS_TRIE);
  const fixups = found.get(LC_DYLD_CHAINED_FIXUPS);
  if (!trie || !fixups) return null;

  const exported = readExports(original.subarray(trie.offset, trie.offset + trie.size));
  if (![...exported].some(name => PRIVATE_SYMBOL.test(name))) return null;

  const [, , importsOffset, symbolsOffset, count, format, symbolsFormat] =
    Array.from({ length: 7 }, (_, i) => original.readUInt32LE(fixups.offset + 4 * i));
  // DYLD_CHAINED_IMPORT with plain names: ordinal in the low byte, name offset from bit 9.
  if (format !== 1 || symbolsFormat !== 0) throw new Error(`unknown import table format ${format}/${symbolsFormat}`);

  const data = Buffer.from(original);
  const changed: number[] = [];
  for (let i = 0; i < count; i++) {
    const at = fixups.offset + importsOffset + 4 * i;
    if (data[at] !== WEAK_LOOKUP) continue;
    const name = fixups.offset + symbolsOffset + (data.readUInt32LE(at) >>> 9);
    const symbol = data.toString('latin1', name, data.indexOf(0, name));
    if (!PRIVATE_SYMBOL.test(symbol) || !exported.has(symbol)) continue;
    data[at] = SELF;
    changed.push(at);
  }
  const flags = data.readUInt32LE(24);
  if (flags & MH_WEAK_DEFINES) {
    data.writeUInt32LE((flags & ~MH_WEAK_DEFINES) >>> 0, 24);
    changed.push(24);
  }
  if (changed.length === 0) return null;

  const signature = found.get(LC_CODE_SIGNATURE);
  if (!signature) throw new Error('no code signature');
  updatePageHashes(data, signature.offset, changed);
  return data;
}

/** Computes the signature's checksums again for the pages that hold `offsets`. */
function updatePageHashes(data: Buffer, start: number, offsets: number[]): void {
  if (data.readUInt32BE(start) !== CSMAGIC_EMBEDDED_SIGNATURE) throw new Error('unknown signature');
  let directories = 0;
  for (let i = data.readUInt32BE(start + 8) - 1; i >= 0; i--) {
    const slot = data.readUInt32BE(start + 12 + 8 * i);
    const blob = start + data.readUInt32BE(start + 16 + 8 * i);
    if (slot === CSSLOT_CMS && data.readUInt32BE(blob + 4) > 8) throw new Error('signed with a certificate');
    if (data.readUInt32BE(blob) !== CSMAGIC_CODEDIRECTORY) continue;
    const hashes = blob + data.readUInt32BE(blob + 16);
    const codeLimit = data.readUInt32BE(blob + 32);
    const hashSize = data[blob + 36];
    const pageSize = 2 ** data[blob + 39];
    if (data[blob + 37] !== HASH_SHA256 || hashSize !== 32) throw new Error('unknown signature checksum');
    for (const page of new Set(offsets.map(offset => Math.floor(offset / pageSize)))) {
      const end = Math.min((page + 1) * pageSize, codeLimit);
      createHash('sha256').update(data.subarray(page * pageSize, end)).digest().copy(data, hashes + page * hashSize);
    }
    directories++;
  }
  if (directories === 0) throw new Error('signature without checksums');
}

/** The plugins to change, below the plugins folder. */
const PLUGINS = ['ort/libvsort.dylib', 'ov/libvsov.dylib'];

/** Applies keepBundledSymbolsPrivate to the installed vs-mlrt plugins. Safe to run again. */
export async function isolateMacModelPlugins(pluginsDir: string): Promise<void> {
  for (const relative of PLUGINS) {
    const file = path.join(pluginsDir, ...relative.split('/'));
    if (!await fs.pathExists(file)) continue;
    const temporary = `${file}.new`;
    try {
      const changed = keepBundledSymbolsPrivate(await fs.readFile(file));
      if (!changed) continue;
      // A new file, not the old one overwritten: macOS remembers the signature
      // of a file it has loaded and ends a process that finds other contents.
      await fs.writeFile(temporary, changed, { mode: (await fs.stat(file)).mode });
      await fs.rename(temporary, file);
      logger.info(`${relative} now uses only its own copy of ONNX and protobuf`);
    } catch (error) {
      await fs.remove(temporary).catch(() => {});
      logger.error(`Could not separate ${relative} from the other libraries that contain ONNX; models may crash:`, error);
    }
  }
}
