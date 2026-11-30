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

/**
 * Inspects a Windows PE (.dll) buffer's export directory without spawning Python
 * to determine whether it exports VapourSynth API 4, API 3, or neither.
 */
export function inspectPeVapourSynthApi(buffer: Buffer): PeVapourSynthApi {
  if (buffer.length < 0x40 || buffer.readUInt16LE(0) !== 0x5a4d) {
    return 'other';
  }
  const peOffset = buffer.readUInt32LE(0x3c);
  if (peOffset + 24 > buffer.length || buffer.readUInt32LE(peOffset) !== 0x00004550) {
    return 'other';
  }

  const numSections = buffer.readUInt16LE(peOffset + 6);
  const optHeaderSize = buffer.readUInt16LE(peOffset + 20);
  const optOffset = peOffset + 24;
  if (optOffset + optHeaderSize > buffer.length || optHeaderSize < 2) {
    return 'other';
  }

  const magic = buffer.readUInt16LE(optOffset);
  let dataDirOffset: number;
  if (magic === 0x20b) {
    dataDirOffset = optOffset + 112; // PE32+
  } else if (magic === 0x10b) {
    dataDirOffset = optOffset + 96; // PE32
  } else {
    return 'other';
  }

  if (dataDirOffset + 8 > optOffset + optHeaderSize || dataDirOffset + 8 > buffer.length) {
    return 'other';
  }

  const exportRva = buffer.readUInt32LE(dataDirOffset);
  const exportSize = buffer.readUInt32LE(dataDirOffset + 4);
  if (exportRva === 0 || exportSize === 0) {
    return 'other';
  }

  const sectionTableOffset = optOffset + optHeaderSize;
  const sections: Array<{ vaddr: number; vsize: number; rptr: number }> = [];
  for (let i = 0; i < numSections; i++) {
    const off = sectionTableOffset + i * 40;
    if (off + 40 > buffer.length) break;
    const vsize = buffer.readUInt32LE(off + 8);
    const vaddr = buffer.readUInt32LE(off + 12);
    const rsize = buffer.readUInt32LE(off + 16);
    const rptr = buffer.readUInt32LE(off + 20);
    sections.push({ vaddr, vsize: Math.max(vsize, rsize), rptr });
  }

  const rvaToOffset = (rva: number): number | null => {
    for (const s of sections) {
      if (rva >= s.vaddr && rva < s.vaddr + s.vsize) {
        const fileOff = s.rptr + (rva - s.vaddr);
        return fileOff < buffer.length ? fileOff : null;
      }
    }
    return null;
  };

  const exportOff = rvaToOffset(exportRva);
  if (exportOff === null || exportOff + 36 > buffer.length) {
    return 'other';
  }

  const numNames = Math.min(buffer.readUInt32LE(exportOff + 24), MAX_EXPORTS_TO_SCAN);
  const namesRva = buffer.readUInt32LE(exportOff + 32);
  const namesOff = rvaToOffset(namesRva);
  if (namesOff === null) {
    return 'other';
  }

  let hasApi3 = false;
  for (let i = 0; i < numNames; i++) {
    const entryOff = namesOff + i * 4;
    if (entryOff + 4 > buffer.length) break;
    const nameRva = buffer.readUInt32LE(entryOff);
    const nameOff = rvaToOffset(nameRva);
    if (nameOff === null) continue;
    const endOff = buffer.indexOf(0, nameOff);
    if (endOff === -1) continue;
    const name = buffer.toString('ascii', nameOff, endOff);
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
  try {
    const buf = await fs.readFile(filePath);
    return inspectPeVapourSynthApi(buf);
  } catch {
    return 'other';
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
   * Windows only bridges plugins in the plugins root, where the bundled
   * archives put them. Linux wheels put theirs in subfolders (bm3dcuda/,
   * bilateralgpu/), so those are scanned too.
   */
  scanSubfolders: boolean;
}

function bridgeLayout(platform: NodeJS.Platform): BridgeLayout | null {
  if (platform === 'win32') {
    return {
      ext: '.dll', bridgeName: BRIDGE_DLL_NAME, shimName: SHIM_DLL_NAME,
      inspect: inspectPeVapourSynthApiFile, key: name => name.toLowerCase(), scanSubfolders: false,
    };
  }
  if (platform === 'linux') {
    return {
      ext: '.so', bridgeName: BRIDGE_SO_NAME, shimName: SHIM_SO_NAME,
      inspect: inspectElfVapourSynthApiFile, key: name => name, scanSubfolders: true,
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
 * The plugin files VapourSynth's autoloader would load: every library in the
 * plugins root, and on Linux in each subfolder too - only the ones its
 * manifest.vs lists, when it has one. bm3dcpu/ carries libbm3dcpu.so and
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
    } else if (layout.scanSubfolders && entry.isDirectory() && entry.name !== API3_COMPAT_DIRNAME) {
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
 * (`vs_api3_shim.dll` / `.so`) + `manifest.vs` in `api3_compat/`. Windows
 * bridges plugins in the plugins root; Linux also those in subfolders, which
 * is where its wheels put them.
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
  const pendingMoves: string[] = [];
  const removedStale: string[] = [];

  for (const fullPath of await listLoadablePlugins(pluginsDir, layout)) {
    const name = path.basename(fullPath);
    if (crashing.has(layout.key(name))) continue;

    const kind = await layout.inspect(fullPath);
    if (kind === 'api4') {
      api4Names.add(layout.key(name));
    } else if (kind === 'api3') {
      pendingMoves.push(fullPath);
    }
  }

  const compatExists = await fs.pathExists(compatDir);
  if (pendingMoves.length === 0 && !compatExists) {
    return { wrapped: [], removedStale: [] };
  }

  if (pendingMoves.length > 0) {
    await fs.ensureDir(targetsDir);
    for (const src of pendingMoves) {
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
