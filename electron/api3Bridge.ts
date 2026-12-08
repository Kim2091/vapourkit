import * as path from 'path';
import * as fs from 'fs-extra';
import { app } from 'electron';
import { fixAsarPath } from './utils';
import { logger } from './logger';
import { inspectElfVapourSynthApiFile } from './elfPluginApi';
import { HOST } from './platform/host';

export type PeVapourSynthApi = 'api4' | 'api3' | 'other';

const API4_EXPORT = 'VapourSynthPluginInit2';
const API3_EXPORTS = new Set(['VapourSynthPluginInit', '_VapourSynthPluginInit@12']);
const MAX_EXPORTS_TO_SCAN = 8192;

/** Reads up to `length` bytes at `offset`; fewer at the end of the file. */
export type RangeReader = (offset: number, length: number) => Promise<Buffer>;

/** A RangeReader over a buffer already in memory. */
export const bufferReader = (buffer: Buffer): RangeReader =>
  async (offset, length) => buffer.subarray(offset, offset + length);

const PE_HEADER_LIMIT = 64 * 1024;
const PE_EXPORT_LIMIT = 4 * 1024 * 1024;

/**
 * Inspects a Windows PE (.dll)'s export directory without spawning Python
 * to determine whether it exports VapourSynth API 4, API 3, or neither.
 * Reads only the headers and the export directory, so a multi-gigabyte
 * runtime DLL beside a plugin costs a few small reads, not the whole file.
 */
export async function inspectPeVapourSynthApi(read: RangeReader): Promise<PeVapourSynthApi> {
  const dos = await read(0, 0x40);
  if (dos.length < 0x40 || dos.readUInt16LE(0) !== 0x5a4d) {
    return 'other';
  }
  const peOffset = dos.readUInt32LE(0x3c);
  if (peOffset > PE_HEADER_LIMIT) return 'other';
  const coff = await read(peOffset, 24);
  if (coff.length < 24 || coff.readUInt32LE(0) !== 0x00004550) {
    return 'other';
  }
  const numSections = coff.readUInt16LE(6);
  const optHeaderSize = coff.readUInt16LE(20);
  if (optHeaderSize < 2) return 'other';

  const optOffset = peOffset + 24;
  const headerLength = optHeaderSize + numSections * 40;
  if (headerLength > PE_HEADER_LIMIT) return 'other';
  const header = await read(optOffset, headerLength);
  if (header.length < optHeaderSize) return 'other';

  const magic = header.readUInt16LE(0);
  let dataDirOffset: number;
  if (magic === 0x20b) {
    dataDirOffset = 112; // PE32+
  } else if (magic === 0x10b) {
    dataDirOffset = 96; // PE32
  } else {
    return 'other';
  }
  if (dataDirOffset + 8 > optHeaderSize) {
    return 'other';
  }

  const exportRva = header.readUInt32LE(dataDirOffset);
  const exportSize = header.readUInt32LE(dataDirOffset + 4);
  if (exportRva === 0 || exportSize === 0) {
    return 'other';
  }

  const sections: Array<{ vaddr: number; vsize: number; rptr: number }> = [];
  for (let i = 0; i < numSections; i++) {
    const off = optHeaderSize + i * 40;
    if (off + 40 > header.length) break;
    const vsize = header.readUInt32LE(off + 8);
    const vaddr = header.readUInt32LE(off + 12);
    const rsize = header.readUInt32LE(off + 16);
    const rptr = header.readUInt32LE(off + 20);
    sections.push({ vaddr, vsize: Math.max(vsize, rsize), rptr });
  }
  const rvaToOffset = (rva: number): number | null => {
    for (const s of sections) {
      if (rva >= s.vaddr && rva < s.vaddr + s.vsize) return s.rptr + (rva - s.vaddr);
    }
    return null;
  };

  const exportOff = rvaToOffset(exportRva);
  if (exportOff === null) return 'other';
  // The export directory, its tables and its name strings normally all lie
  // within [exportRva, exportRva + exportSize); read that span once.
  const span = await read(exportOff, Math.min(Math.max(exportSize, 40), PE_EXPORT_LIMIT));
  if (span.length < 40) return 'other';
  const at = async (rva: number, length: number): Promise<Buffer | null> => {
    const inside = rva - exportRva;
    if (inside >= 0 && inside + length <= span.length) return span.subarray(inside, inside + length);
    const off = rvaToOffset(rva);
    return off === null ? null : read(off, length);
  };

  const numNames = Math.min(span.readUInt32LE(24), MAX_EXPORTS_TO_SCAN);
  const names = await at(span.readUInt32LE(32), numNames * 4);
  if (!names) return 'other';

  let hasApi3 = false;
  for (let i = 0; i + 4 <= names.length && i < numNames * 4; i += 4) {
    const nameRva = names.readUInt32LE(i);
    const inside = nameRva - exportRva;
    let raw: Buffer | null;
    if (inside >= 0 && inside < span.length) {
      raw = span.subarray(inside, Math.min(span.length, inside + 64));
    } else {
      raw = await at(nameRva, 64);
    }
    if (!raw) continue;
    const endOff = raw.indexOf(0);
    if (endOff === -1) continue;
    const name = raw.toString('ascii', 0, endOff);
    if (name === API4_EXPORT) {
      return 'api4';
    }
    if (API3_EXPORTS.has(name)) {
      hasApi3 = true;
    }
  }

  return hasApi3 ? 'api3' : 'other';
}

export async function inspectPeVapourSynthApiFile(filePath: string): Promise<PeVapourSynthApi> {
  let handle: Awaited<ReturnType<typeof fs.promises.open>> | undefined;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const file = handle;
    return await inspectPeVapourSynthApi(async (offset, length) => {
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

export const API3_COMPAT_DIRNAME = 'api3_compat';
export const API3_TARGETS_DIRNAME = 'targets';
export const API3_TARGET_EXT = '.api3target';
export const BRIDGE_DLL_NAME = 'vs_api3_bridge.dll';
export const SHIM_DLL_NAME = 'vs_api3_shim.dll';
// Built by scripts/buildApi3Bridge.ts; absent from a checkout that has not run it.
export const BRIDGE_SO_NAME = 'vs_api3_bridge.so';
export const SHIM_SO_NAME = 'vs_api3_shim.so';

/** What differs between the Windows and Linux bridge layouts. */
interface BridgeLayout {
  ext: string;
  bridgeName: string;
  shimName: string;
  inspect: (file: string) => Promise<'api4' | 'api3' | 'other'>;
  /** Name comparison: NTFS is case-insensitive, Linux file systems are not. */
  key: (name: string) => string;
  /**
   * What happens to an API 3 plugin in a subfolder, where the wheels put
   * theirs (bm3dcuda/, bilateralgpu/, ort/). Linux moves it into targets/
   * like a root plugin. Windows bridges it where it is, through a
   * .api3target sidecar: the shim loads it with LOAD_WITH_ALTERED_SEARCH_PATH,
   * so it still finds the DLLs beside it (ort/vsort.dll needs
   * onnxruntime.dll), which a move to targets/ would leave behind.
   */
  subfolders: 'move' | 'in-place';
}

function bridgeLayout(platform: NodeJS.Platform): BridgeLayout | null {
  if (platform === 'win32') {
    return {
      ext: '.dll', bridgeName: BRIDGE_DLL_NAME, shimName: SHIM_DLL_NAME,
      inspect: inspectPeVapourSynthApiFile, key: name => name.toLowerCase(), subfolders: 'in-place',
    };
  }
  if (platform === 'linux') {
    return {
      ext: '.so', bridgeName: BRIDGE_SO_NAME, shimName: SHIM_SO_NAME,
      inspect: inspectElfVapourSynthApiFile, key: name => name, subfolders: 'move',
    };
  }
  return null;
}

/** The library stems a manifest.vs lists, or null when the folder has none. */
async function readManifestStems(dir: string): Promise<string[] | null> {
  let content: string;
  try {
    content = await fs.readFile(path.join(dir, 'manifest.vs'), 'utf8');
  } catch {
    return null;
  }
  return content.split(/\r?\n/).slice(1).map(line => line.trim()).filter(Boolean);
}

/**
 * Takes a moved plugin out of its subfolder's manifest.vs. A manifest naming a
 * file that is gone makes the core print "Failed to load ... No such file" on
 * every start. The plugins root's own manifest is left alone.
 */
export async function dropFromManifest(dir: string, pluginsDir: string, stem: string): Promise<void> {
  if (path.resolve(dir) === path.resolve(pluginsDir)) return;
  const stems = await readManifestStems(dir);
  if (!stems || !stems.includes(stem)) return;
  const kept = stems.filter(entry => entry !== stem);
  await fs.writeFile(path.join(dir, 'manifest.vs'), ['[VapourSynth Manifest V1]', ...kept].join('\n') + '\n', 'utf8');
}

/**
 * Hands a plugin bridged in place back to the autoloader once it no longer
 * needs the bridge: a native API 4 build replaced it, in a folder whose
 * manifest.vs the bridge took it out of. A pip upgrade rewrites the wheel's
 * own manifest; this covers one it does not (one the bridge wrote, or
 * migx/ after a release whose vsmigx.dll is API 4).
 */
async function restoreToAutoload(dir: string, pluginsDir: string, fileName: string, layout: BridgeLayout): Promise<void> {
  if (path.resolve(dir) === path.resolve(pluginsDir)) return;
  if (!fileName.toLowerCase().endsWith(layout.ext)) return;
  if (await layout.inspect(path.join(dir, fileName)) !== 'api4') return;
  const stem = fileName.slice(0, -layout.ext.length);
  const stems = await readManifestStems(dir);
  if (!stems || stems.some(entry => layout.key(entry) === layout.key(stem))) return;
  await fs.writeFile(path.join(dir, 'manifest.vs'), ['[VapourSynth Manifest V1]', ...stems, stem].join('\n') + '\n', 'utf8');
}

/**
 * The plugin files VapourSynth's autoloader would load: every library in the
 * plugins root and in each subfolder - only the ones its manifest.vs lists,
 * when it has one. bm3dcpu/ carries libbm3dcpu.so and
 * libbm3dcpu.zn4.so and lists only the first; wrapping both would register
 * the namespace twice.
 */
async function listLoadablePlugins(pluginsDir: string, layout: BridgeLayout): Promise<string[]> {
  const found: string[] = [];
  const isLibrary = (name: string) => name.toLowerCase().endsWith(layout.ext);
  for (const entry of await fs.readdir(pluginsDir, { withFileTypes: true })) {
    const full = path.join(pluginsDir, entry.name);
    if (entry.isFile() && isLibrary(entry.name)) {
      found.push(full);
    } else if (entry.isDirectory() && entry.name !== API3_COMPAT_DIRNAME) {
      const listed = await readManifestStems(full);
      const names = listed
        ? listed.map(stem => `${stem}${layout.ext}`)
        : (await fs.readdir(full)).filter(isLibrary);
      for (const name of names) {
        if (await fs.pathExists(path.join(full, name))) found.push(path.join(full, name));
      }
    }
  }
  return found;
}

export function defaultBridgeSourceDir(): string {
  try {
    return path.join(fixAsarPath(app.getAppPath()), 'include', 'plugins', 'api3_bridge');
  } catch {
    return '';
  }
}

export interface SyncApi3BridgeOptions {
  bridgeSourceDir?: string;
  platform?: NodeJS.Platform;
  crashingFiles?: readonly string[];
}

export interface SyncApi3BridgeResult {
  wrapped: string[];
  removedStale: string[];
}

async function copyIfDifferent(src: string, dest: string): Promise<void> {
  const srcBuf = await fs.readFile(src);
  const destBuf = await fs.readFile(dest).catch(() => null);
  if (destBuf && srcBuf.equals(destBuf)) {
    return;
  }
  await fs.writeFile(dest, srcBuf);
}

async function writeManifest(compatDir: string, shimStems: string[]): Promise<void> {
  const sorted = [...new Set(shimStems)].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  const content = ['[VapourSynth Manifest V1]', ...sorted].join('\n') + '\n';
  await fs.writeFile(path.join(compatDir, 'manifest.vs'), content, 'utf8');
}

/**
 * Keeps VapourSynth R80+ compatible with legacy API 3 plugins by moving API 3
 * plugins into `api3_compat/targets/` and placing a tiny API 4 shim
 * (`vs_api3_shim.dll` / `.so`) + `manifest.vs` in `api3_compat/`. Plugins in
 * subfolders, where the wheels put them, are moved too on Linux and bridged
 * in place through a sidecar on Windows (BridgeLayout.subfolders).
 *
 * Also reconciles external `.api3target` references (such as Windows MIGraphX)
 * and deletes stale bridged copies whenever a native API 4 replacement arrives.
 */
export async function syncApi3Bridge(
  pluginsDir: string,
  options: SyncApi3BridgeOptions = {},
): Promise<SyncApi3BridgeResult> {
  const platform = options.platform ?? HOST;
  const layout = bridgeLayout(platform);
  if (!layout || !await fs.pathExists(pluginsDir)) {
    return { wrapped: [], removedStale: [] };
  }

  const bridgeSourceDir = options.bridgeSourceDir ?? defaultBridgeSourceDir();
  const srcBridge = path.join(bridgeSourceDir, layout.bridgeName);
  const srcShim = path.join(bridgeSourceDir, layout.shimName);
  if (!await fs.pathExists(srcBridge) || !await fs.pathExists(srcShim)) {
    return { wrapped: [], removedStale: [] };
  }

  const compatDir = path.join(pluginsDir, API3_COMPAT_DIRNAME);
  const targetsDir = path.join(compatDir, API3_TARGETS_DIRNAME);
  const crashing = new Set((options.crashingFiles ?? []).map(layout.key));
  const api4Names = new Set<string>();
  const api4Paths: string[] = [];
  const pendingMoves: string[] = [];
  const removedStale: string[] = [];

  for (const fullPath of await listLoadablePlugins(pluginsDir, layout)) {
    const name = path.basename(fullPath);
    if (crashing.has(layout.key(name))) continue;

    const kind = await layout.inspect(fullPath);
    if (kind === 'api4') {
      api4Names.add(layout.key(name));
      api4Paths.push(fullPath);
    } else if (kind === 'api3') {
      pendingMoves.push(fullPath);
    }
  }

  const compatExists = await fs.pathExists(compatDir);
  if (pendingMoves.length === 0 && !compatExists) {
    return { wrapped: [], removedStale: [] };
  }

  const inPlace = layout.subfolders === 'in-place'
    ? pendingMoves.filter(src => path.dirname(src) !== pluginsDir)
    : [];
  // One shim per stem: a root plugin bridged through targets/ or another
  // folder's plugin may already hold it. Replacing that sidecar would unload
  // the plugin it points at, so the newcomer stays unbridged instead.
  const takenStems = new Set<string>();
  for (const src of pendingMoves.filter(file => !inPlace.includes(file))) {
    takenStems.add(layout.key(path.basename(src).slice(0, -layout.ext.length)));
  }
  if (await fs.pathExists(targetsDir)) {
    for (const name of await fs.readdir(targetsDir)) {
      if (name.toLowerCase().endsWith(layout.ext)) takenStems.add(layout.key(name.slice(0, -layout.ext.length)));
    }
  }
  const unbridged: string[] = [];
  for (const src of inPlace) {
    const fileName = path.basename(src);
    const stem = fileName.slice(0, -layout.ext.length);
    const rel = path.relative(compatDir, src).split(path.sep).join('/');
    const sidecarPath = path.join(compatDir, `${stem}${API3_TARGET_EXT}`);
    const existing = (await fs.readFile(sidecarPath, 'utf8').catch(() => '')).trim();
    if (takenStems.has(layout.key(stem)) || (existing && layout.key(existing) !== layout.key(rel))) {
      unbridged.push(path.relative(pluginsDir, src));
      continue;
    }
    takenStems.add(layout.key(stem));
    await fs.ensureDir(compatDir);
    if (existing !== rel) {
      await fs.writeFile(sidecarPath, `${rel}\n`, 'utf8');
      logger.info(`Bridging API 3 plugin ${path.relative(pluginsDir, src)} in place through ${API3_COMPAT_DIRNAME}`);
    }
    const dir = path.dirname(src);
    if (await readManifestStems(dir) === null) {
      // Without a manifest the core tries every DLL here, the API 3 one too
      // ("uses API 3, which is no longer supported" on every run). List the
      // folder's API 4 plugins instead, as migx/ does with none.
      const keep = api4Paths.filter(file => path.dirname(file) === dir)
        .map(file => path.basename(file).slice(0, -layout.ext.length));
      await fs.writeFile(path.join(dir, 'manifest.vs'), ['[VapourSynth Manifest V1]', ...keep, ''].join('\n'), 'utf8');
    } else {
      await dropFromManifest(dir, pluginsDir, stem);
    }
  }
  if (unbridged.length > 0) {
    logger.warn(`Not bridging API 3 plugin(s) whose name a bridged plugin already uses: ${unbridged.join(', ')}. ` +
      'VapourSynth skips them; only scripts that use them are affected.');
  }
  const toMove = pendingMoves.filter(src => !inPlace.includes(src));

  if (toMove.length > 0) {
    await fs.ensureDir(targetsDir);
    for (const src of toMove) {
      const fileName = path.basename(src);
      const dest = path.join(targetsDir, fileName);
      await fs.move(src, dest, { overwrite: true });
      logger.info(`Moved API 3 plugin ${path.relative(pluginsDir, src)} into ${API3_COMPAT_DIRNAME}/${API3_TARGETS_DIRNAME}`);
      await dropFromManifest(path.dirname(src), pluginsDir, fileName.slice(0, -layout.ext.length));
    }
  }

  const activeStems: string[] = [];

  // Reconcile targets/ entries
  if (await fs.pathExists(targetsDir)) {
    const targetEntries = await fs.readdir(targetsDir, { withFileTypes: true });
    for (const entry of targetEntries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(layout.ext)) continue;
      const stem = entry.name.slice(0, -layout.ext.length);
      const targetPath = path.join(targetsDir, entry.name);
      const shimPath = path.join(compatDir, entry.name);

      if (api4Names.has(layout.key(entry.name)) || await layout.inspect(targetPath) !== 'api3') {
        await fs.remove(targetPath).catch(() => {});
        await fs.remove(shimPath).catch(() => {});
        removedStale.push(entry.name);
        continue;
      }

      await copyIfDifferent(srcShim, shimPath);
      activeStems.push(stem);
    }
  }

  // Reconcile external .api3target entries (e.g., ../migx/vsmigx.dll)
  if (await fs.pathExists(compatDir)) {
    const compatEntries = await fs.readdir(compatDir, { withFileTypes: true });
    for (const entry of compatEntries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(API3_TARGET_EXT)) continue;
      const stem = entry.name.slice(0, -API3_TARGET_EXT.length);
      const sidecarPath = path.join(compatDir, entry.name);
      const shimPath = path.join(compatDir, `${stem}${layout.ext}`);
      const targetRel = (await fs.readFile(sidecarPath, 'utf8')).trim();
      const resolvedTarget = path.resolve(compatDir, targetRel);

      if (!targetRel || await layout.inspect(resolvedTarget) !== 'api3') {
        await fs.remove(sidecarPath).catch(() => {});
        await fs.remove(shimPath).catch(() => {});
        if (targetRel) await restoreToAutoload(path.dirname(resolvedTarget), pluginsDir, path.basename(resolvedTarget), layout);
        removedStale.push(`${stem}${layout.ext}`);
        continue;
      }

      await copyIfDifferent(srcShim, shimPath);
      activeStems.push(stem);
    }
  }

  if (activeStems.length === 0) {
    await fs.remove(compatDir).catch(() => {});
    return { wrapped: [], removedStale };
  }

  await copyIfDifferent(srcBridge, path.join(compatDir, layout.bridgeName));
  await writeManifest(compatDir, activeStems);

  return {
    wrapped: activeStems.map(stem => `${stem}${layout.ext}`),
    removedStale,
  };
}

/**
 * Bridges (or unbridges) an out-of-place plugin DLL such as `plugins/migx/vsmigx.dll`
 * using a `.api3target` sidecar in `api3_compat/`.
 */
export async function syncExternalApi3Plugin(
  pluginsDir: string,
  targetDllPath: string,
  shimStem: string,
  options: SyncApi3BridgeOptions = {},
): Promise<'bridged' | 'native' | 'skipped'> {
  const platform = options.platform ?? HOST;
  if (platform !== 'win32') return 'skipped';

  const bridgeSourceDir = options.bridgeSourceDir ?? defaultBridgeSourceDir();
  const srcBridge = path.join(bridgeSourceDir, BRIDGE_DLL_NAME);
  const srcShim = path.join(bridgeSourceDir, SHIM_DLL_NAME);
  const compatDir = path.join(pluginsDir, API3_COMPAT_DIRNAME);
  const sidecarPath = path.join(compatDir, `${shimStem}${API3_TARGET_EXT}`);
  const shimPath = path.join(compatDir, `${shimStem}.dll`);

  const kind = await inspectPeVapourSynthApiFile(targetDllPath);
  if (kind === 'api3' && await fs.pathExists(srcBridge) && await fs.pathExists(srcShim)) {
    await fs.ensureDir(compatDir);
    const rel = path.relative(compatDir, targetDllPath).replace(/\\/g, '/');
    await fs.writeFile(sidecarPath, `${rel}\n`, 'utf8');
    await syncApi3Bridge(pluginsDir, options);
    return 'bridged';
  }

  await fs.remove(sidecarPath).catch(() => {});
  await fs.remove(shimPath).catch(() => {});
  if (await fs.pathExists(compatDir)) {
    await syncApi3Bridge(pluginsDir, options);
  }
  return kind === 'api4' ? 'native' : 'skipped';
}
