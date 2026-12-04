import * as path from 'path';
import * as fs from 'fs-extra';
import { execFile } from 'child_process';
import { shell } from 'electron';
import { PATHS } from './constants';
import { setupVSEnvironment } from './utils';
import { TemplateManager, type FilterTemplate } from './templateManager';
import type { AvsImportResult, AvsPluginEntry, AvsPluginsState } from './avsPluginsTypes';
import { HOST } from './platform/host';

export type { AvsImportResult, AvsPluginEntry, AvsPluginsState };

export interface AvsProbeFunction {
  name: string;
  signature: string;
  returns: string;
}

/** Plugin filename (lower case) -> the templates its import generated. A key means the DLL was probed. */
interface AvsTemplateLedger {
  [filenameLower: string]: string[];
}

/** Plugin filename (lower case) -> the helper DLLs copied in beside it. */
interface AvsCompanionLedger {
  [filenameLower: string]: string[];
}

/**
 * DLLs plugins load with LoadLibrary at run time, so they are missing from
 * the import table: FFT3DFilter, DFTTest and friends load FFTW this way.
 */
const RUNTIME_LOADED_DLLS = ['libfftw3f-3.dll', 'libfftw3-3.dll', 'libfftw3f_threads-3.dll', 'fftw3.dll'];

const UNSUPPORTED = 'AviSynth plugins (core.avs) are only supported on Windows.';

export function isSafeAvsFilename(filename: string): boolean {
  if (!filename || filename !== path.basename(filename)) return false;
  if (filename.includes('/') || filename.includes('\\') || filename === '.' || filename === '..') return false;
  return /\.dll$/i.test(filename) && /^[A-Za-z0-9._ -]+\.dll$/i.test(filename);
}

function ledgerPath(): string {
  return path.join(PATHS.CONFIG, 'avs-installed-templates.json');
}

function companionLedgerPath(): string {
  return path.join(PATHS.CONFIG, 'avs-companion-dlls.json');
}

async function readJsonRecord<T>(file: string): Promise<Record<string, T>> {
  const data = await fs.readJson(file).catch(() => null);
  return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, T>) : {};
}

async function writeJsonRecord(file: string, value: object): Promise<void> {
  await fs.ensureDir(PATHS.CONFIG);
  await fs.writeJson(file, value);
}

const readLedger = (): Promise<AvsTemplateLedger> => readJsonRecord<string[]>(ledgerPath());
const writeLedger = (ledger: AvsTemplateLedger) => writeJsonRecord(ledgerPath(), ledger);
const readCompanions = (): Promise<AvsCompanionLedger> => readJsonRecord<string[]>(companionLedgerPath());
const writeCompanions = (ledger: AvsCompanionLedger) => writeJsonRecord(companionLedgerPath(), ledger);

export function parseAvsProbeOutput(stdout: string): AvsProbeFunction[] {
  const parsed = JSON.parse(stdout) as AvsProbeFunction[];
  if (!Array.isArray(parsed)) {
    throw new Error('Unexpected AviSynth probe output');
  }
  return parsed;
}

/** One argument of a core.avs signature, "name:type[:opt]". */
interface AvsArgument {
  name: string;
  type: string;
  optional: boolean;
}

function parseAvsSignature(signature: string): AvsArgument[] {
  return signature.split(';').filter(Boolean).map(arg => {
    const [name = '', type = '', ...flags] = arg.split(':');
    return { name, type, optional: flags.includes('opt') };
  });
}

const isClipType = (type: string) => type === 'vnode' || type === 'clip';

export function isSingleClipOptionalAvsFunction(fn: AvsProbeFunction): boolean {
  if (!/^\w+$/.test(fn.name)) return false;
  if (fn.name === 'LoadPlugin') return false;
  // core.avs exposes clip args as vnode (or clip on some builds); the first must be one.
  const args = parseAvsSignature(fn.signature);
  if (args.length === 0 || !isClipType(args[0].type)) return false;
  return args.slice(1).every(arg => arg.optional);
}

/** Argument types a template can offer as a setting; arrays, clips and functions stay in code. */
const SETTING_TYPES: Record<string, string> = {
  int: 'Whole number, or true/false for a switch.',
  float: 'Number.',
  data: 'Text.',
};

/**
 * The filter template for one single-clip AviSynth function.
 *
 * Each optional argument becomes a text setting that starts empty: the
 * signature does not carry the plugin's defaults, and empty means "leave the
 * argument out", so an untouched step runs with the plugin's own defaults.
 * vk_avs_args turns the text into the type the signature names.
 */
export function avsTemplateFor(filename: string, fn: AvsProbeFunction): FilterTemplate {
  const settings = parseAvsSignature(fn.signature).slice(1)
    .filter(arg => arg.name !== 'compatpack' && SETTING_TYPES[arg.type] && /^[A-Za-z_][A-Za-z0-9_]*$/.test(arg.name));
  const variables: NonNullable<FilterTemplate['variables']> = {};
  for (const arg of settings) {
    variables[arg.name] = {
      type: 'string',
      default: '',
      label: arg.name,
      description: `${SETTING_TYPES[arg.type]} Leave empty for the plugin's default.`,
    };
  }
  const call = settings.length === 0
    ? `clip = vk_avs_call(clip, ${JSON.stringify(fn.name)})`
    : [
      '# Empty settings use the plugin\'s defaults. Clips the plugin cannot take',
      '# in their format are converted for it and back.',
      `clip = vk_avs_call(clip, ${JSON.stringify(fn.name)}, avs_args=vk_avs_args({`,
      ...settings.map(arg => `    ${JSON.stringify(arg.name)}: (${JSON.stringify(arg.type)}, {{${arg.name}}}),`),
      '}))',
    ].join('\n');
  return {
    name: `AVS ${path.parse(filename).name} ${fn.name}`,
    category: ['AviSynth'],
    description: `AviSynth plugin function ${fn.name} from ${filename} (via core.avs).`,
    code: `vk_avs_load(${JSON.stringify(filename)})\n${call}`,
    ...(settings.length > 0 ? { variables } : {}),
  };
}

/** What a PE file's headers say about it: its machine and the DLLs it imports. */
export interface PeInfo {
  machine: number;
  imports: string[];
}

export const PE_MACHINE_X64 = 0x8664;
export const PE_MACHINE_I386 = 0x14c;

/**
 * Reads the machine type and the import and delay-import tables of a PE
 * file. Returns null when the buffer is not a PE file or a table points
 * outside it; this is only ever a hint, the probe has the final say.
 */
export function readPeInfo(buf: Buffer): PeInfo | null {
  try {
    if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) return null;
    const pe = buf.readUInt32LE(0x3c);
    if (pe + 24 > buf.length || buf.readUInt32LE(pe) !== 0x00004550) return null;
    const machine = buf.readUInt16LE(pe + 4);
    const sectionCount = buf.readUInt16LE(pe + 6);
    const optionalSize = buf.readUInt16LE(pe + 20);
    const optional = pe + 24;
    const magic = buf.readUInt16LE(optional);
    const directories = optional + (magic === 0x20b ? 112 : 96);
    const sections: Array<{ va: number; size: number; raw: number }> = [];
    for (let i = 0, at = optional + optionalSize; i < sectionCount; i += 1, at += 40) {
      sections.push({ size: Math.max(buf.readUInt32LE(at + 8), buf.readUInt32LE(at + 16)), va: buf.readUInt32LE(at + 12), raw: buf.readUInt32LE(at + 20) });
    }
    const offset = (rva: number): number => {
      const s = sections.find(sec => rva >= sec.va && rva < sec.va + sec.size);
      if (!s) throw new Error('RVA outside sections');
      return rva - s.va + s.raw;
    };
    const cString = (rva: number): string => {
      const start = offset(rva);
      const end = buf.indexOf(0, start);
      if (end < 0 || end - start > 260) throw new Error('bad name');
      return buf.toString('latin1', start, end);
    };
    const imports = new Set<string>();
    const directory = (index: number) => ({ rva: buf.readUInt32LE(directories + index * 8), size: buf.readUInt32LE(directories + index * 8 + 4) });
    const table = (index: number, entrySize: number, nameAt: number) => {
      const { rva, size } = directory(index);
      if (!rva || !size) return;
      for (let at = offset(rva); at + entrySize <= buf.length; at += entrySize) {
        const nameRva = buf.readUInt32LE(at + nameAt);
        if (!nameRva) break;
        imports.add(cString(nameRva));
      }
    };
    table(1, 20, 12); // IMAGE_DIRECTORY_ENTRY_IMPORT: Name at +12
    table(13, 32, 4); // IMAGE_DIRECTORY_ENTRY_DELAY_IMPORT: DllNameRVA at +4
    return { machine, imports: [...imports] };
  } catch {
    return null;
  }
}

/**
 * Helper DLLs sitting beside a plugin that it needs: the ones its import
 * tables name, plus FFTW, which plugins load at run time. Only files that
 * are actually there are returned, so system DLLs drop out on their own.
 */
export async function findCompanionDlls(dllPath: string, info: PeInfo | null): Promise<string[]> {
  const dir = path.dirname(dllPath);
  const self = path.basename(dllPath).toLowerCase();
  const wanted = new Set([...(info?.imports ?? []), ...RUNTIME_LOADED_DLLS].map(n => n.toLowerCase()));
  const entries = await fs.readdir(dir).catch(() => [] as string[]);
  return entries
    .filter(name => name.toLowerCase() !== self && wanted.has(name.toLowerCase()) && isSafeAvsFilename(name))
    .sort((a, b) => a.localeCompare(b));
}

function probeAvsDll(dllPath: string): Promise<AvsProbeFunction[]> {
  return new Promise((resolve, reject) => {
    const code = `import json, os, sys, vapoursynth as vs
core = vs.core
if not hasattr(core, 'avs'):
  raise RuntimeError('VapourSynth core.avs (avscompat) is unavailable on this runtime.')
folder = os.path.dirname(os.path.abspath(sys.argv[1]))
os.environ['PATH'] = folder + os.pathsep + os.environ.get('PATH', '')
avs = core.avs
before = {f.name: f.signature for f in avs.functions()}
avs.LoadPlugin(path=sys.argv[1])
added = []
for f in avs.functions():
  if f.name not in before or f.signature != before[f.name]:
    added.append({'name': f.name, 'signature': f.signature, 'returns': f.return_signature})
print(json.dumps(added))`;
    execFile(
      PATHS.PYTHON,
      ['-I', '-c', code, dllPath],
      { env: setupVSEnvironment(PATHS.PYTHON), windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const msg = (stderr || error.message || '').trim();
          if (/193|not a valid Win32 application/i.test(msg)) {
            reject(new Error('This DLL could not be loaded: Vapourkit requires 64-bit (x64) C++ AviSynth/AviSynth+ plugins (AvisynthPluginInit2/3).'));
            return;
          }
          if (/no entry point found|AvisynthPluginInit|avisynth_c_plugin_init/i.test(msg)) {
            reject(new Error('This DLL has no supported AviSynth entry point: VapourSynth core.avs requires 64-bit C++ AviSynth/AviSynth+ plugins (AvisynthPluginInit2/3); AviSynth C plugins (avisynth_c_plugin_init) and plain DLLs are not supported.'));
            return;
          }
          if (/\b126\b|module could not be found/i.test(msg)) {
            reject(new Error(`This plugin needs a DLL that is not installed: ${msg.split('\n').pop()}. Put the DLLs it ships with (the plugin's readme lists them) in the same folder as the plugin and import it again, or install the Microsoft Visual C++ runtime it needs.`));
            return;
          }
          reject(new Error(msg || 'Failed to probe AviSynth plugin DLL.'));
          return;
        }
        try {
          resolve(parseAvsProbeOutput(stdout));
        } catch (parseErr) {
          reject(parseErr);
        }
      },
    );
  });
}

/** Writes a template for every single-clip function and records the DLL as probed. */
async function generateTemplates(filename: string, funcs: AvsProbeFunction[]): Promise<{ templates: string[]; skipped: string[] }> {
  const manager = new TemplateManager();
  const existing = new Set((await manager.loadTemplates()).map(t => t.name));
  const created: string[] = [];
  const skipped: string[] = [];
  try {
    for (const fn of funcs) {
      if (!isSingleClipOptionalAvsFunction(fn)) {
        if (fn.name !== 'LoadPlugin') skipped.push(fn.name);
        continue;
      }
      const template = avsTemplateFor(filename, fn);
      if (existing.has(template.name)) continue;
      created.push(template.name);
      await manager.saveTemplate(template);
      existing.add(template.name);
    }
    const ledger = await readLedger();
    const key = filename.toLowerCase();
    ledger[key] = [...new Set([...(ledger[key] ?? []), ...created])];
    await writeLedger(ledger);
  } catch (error) {
    for (const name of created) {
      await manager.rollbackCreatedTemplate(name).catch(() => {});
    }
    throw error;
  }
  return { templates: created, skipped };
}

function importMessage(filename: string, functions: number, templates: string[], skipped: string[], companions: string[]): string {
  const lines = [`Imported ${filename}: ${functions} AviSynth function(s), ${templates.length} filter template(s) added under AviSynth.`];
  if (companions.length > 0) lines.push(`Copied the DLLs it uses: ${companions.join(', ')}.`);
  if (skipped.length > 0) {
    lines.push(`No template for ${skipped.join(', ')}: ${skipped.length === 1 ? 'it takes' : 'they take'} a second clip or a required setting. Call ${skipped.length === 1 ? 'it' : 'them'} from a custom filter with vk_avs_call(clip, "${skipped[0]}", ...).`);
  }
  return lines.join('\n');
}

export async function listAvsPlugins(platform: NodeJS.Platform = HOST): Promise<AvsPluginsState> {
  if (platform !== 'win32') {
    return { supported: false, pluginsDir: PATHS.AVS_PLUGINS, plugins: [] };
  }
  if (!await fs.pathExists(PATHS.AVS_PLUGINS)) {
    return { supported: true, pluginsDir: PATHS.AVS_PLUGINS, plugins: [] };
  }
  const ledger = await readLedger();
  const companionLedger = await readCompanions();
  const companionNames = new Set(Object.values(companionLedger).flat().map(n => n.toLowerCase()));
  const entries = await fs.readdir(PATHS.AVS_PLUGINS, { withFileTypes: true });
  const plugins: AvsPluginEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !isSafeAvsFilename(entry.name)) continue;
    const key = entry.name.toLowerCase();
    if (companionNames.has(key) && !(key in ledger)) continue;
    const stat = await fs.stat(path.join(PATHS.AVS_PLUGINS, entry.name)).catch(() => null);
    if (!stat) continue;
    plugins.push({
      filename: entry.name,
      sizeBytes: stat.size,
      templates: ledger[key] ?? [],
      companions: companionLedger[key] ?? [],
      tracked: key in ledger,
    });
  }
  plugins.sort((a, b) => a.filename.localeCompare(b.filename, undefined, { sensitivity: 'base' }));
  return { supported: true, pluginsDir: PATHS.AVS_PLUGINS, plugins };
}

/**
 * Imports a plugin. It goes into a staging folder with the DLLs it uses and
 * is probed there, so a plugin that only loads thanks to a DLL left behind
 * in its download folder fails here instead of at render.
 */
export async function importAvsPlugin(
  sourcePath: string,
  platform: NodeJS.Platform = HOST,
): Promise<AvsImportResult> {
  if (platform !== 'win32') throw new Error(UNSUPPORTED);
  if (!sourcePath || !await fs.pathExists(sourcePath)) {
    throw new Error('Selected AviSynth DLL file does not exist.');
  }
  const filename = path.basename(sourcePath);
  if (!isSafeAvsFilename(filename)) {
    throw new Error('Invalid AviSynth plugin filename; expected a .dll file without special characters.');
  }

  const info = readPeInfo(await fs.readFile(sourcePath));
  if (info?.machine === PE_MACHINE_I386) {
    throw new Error(`${filename} is a 32-bit DLL. Vapourkit requires 64-bit (x64) C++ AviSynth/AviSynth+ plugins (AvisynthPluginInit2/3); most plugins ship an x64 build in a separate folder of the download.`);
  }
  const companions = await findCompanionDlls(sourcePath, info);

  await fs.ensureDir(PATHS.AVS_PLUGINS);
  const staging = path.join(PATHS.AVS_PLUGINS, `.import-${process.pid}-${Date.now()}`);
  let funcs: AvsProbeFunction[];
  const installedCompanions: string[] = [];
  try {
    await fs.ensureDir(staging);
    await fs.copy(sourcePath, path.join(staging, filename));
    for (const name of companions) await fs.copy(path.join(path.dirname(sourcePath), name), path.join(staging, name));
    funcs = await probeAvsDll(path.join(staging, filename));
    if (funcs.length === 0) {
      throw new Error(`${filename} loaded without exposing any core.avs functions.`);
    }
    await fs.move(path.join(staging, filename), path.join(PATHS.AVS_PLUGINS, filename), { overwrite: true });
    const broughtByOthers = new Set(Object.values(await readCompanions()).flat().map(n => n.toLowerCase()));
    for (const name of companions) {
      // A helper already in the folder stays as it is: another plugin may need
      // that version. It is shared only if an import brought it; one put there
      // by hand is not ours to remove later.
      const dest = path.join(PATHS.AVS_PLUGINS, name);
      if (!await fs.pathExists(dest)) {
        await fs.move(path.join(staging, name), dest);
        installedCompanions.push(name);
      } else if (broughtByOthers.has(name.toLowerCase())) {
        installedCompanions.push(name);
      }
    }
  } finally {
    await fs.remove(staging).catch(() => {});
  }

  if (installedCompanions.length > 0) {
    const ledger = await readCompanions();
    ledger[filename.toLowerCase()] = installedCompanions;
    await writeCompanions(ledger);
  }
  const { templates, skipped } = await generateTemplates(filename, funcs);
  return {
    filename,
    functions: funcs.length,
    templates,
    skipped,
    companions: installedCompanions,
    message: importMessage(filename, funcs.length, templates, skipped, installedCompanions),
  };
}

/** Probes a DLL someone put in the plugins folder by hand and makes its templates. */
export async function scanAvsPlugin(
  filename: string,
  platform: NodeJS.Platform = HOST,
): Promise<AvsImportResult> {
  if (platform !== 'win32') throw new Error(UNSUPPORTED);
  if (!isSafeAvsFilename(filename)) throw new Error(`Invalid AviSynth plugin filename: ${filename}`);
  const target = path.join(PATHS.AVS_PLUGINS, filename);
  if (!await fs.pathExists(target)) throw new Error(`${filename} is no longer in the AviSynth plugins folder.`);
  const funcs = await probeAvsDll(target);
  const { templates, skipped } = await generateTemplates(filename, funcs);
  return {
    filename,
    functions: funcs.length,
    templates,
    skipped,
    companions: [],
    message: importMessage(filename, funcs.length, templates, skipped, []).replace(/^Imported/, 'Scanned'),
  };
}

export async function removeAvsPlugin(
  filename: string,
  platform: NodeJS.Platform = HOST,
): Promise<{ message: string }> {
  if (platform !== 'win32') throw new Error(UNSUPPORTED);
  if (!isSafeAvsFilename(filename)) {
    throw new Error(`Invalid AviSynth plugin filename: ${filename}`);
  }
  const key = filename.toLowerCase();
  await fs.remove(path.join(PATHS.AVS_PLUGINS, filename));

  const companionLedger = await readCompanions();
  const companions = companionLedger[key] ?? [];
  if (key in companionLedger) {
    delete companionLedger[key];
    const stillUsed = new Set(Object.values(companionLedger).flat().map(n => n.toLowerCase()));
    for (const name of companions) {
      if (!stillUsed.has(name.toLowerCase()) && isSafeAvsFilename(name)) {
        await fs.remove(path.join(PATHS.AVS_PLUGINS, name)).catch(() => {});
      }
    }
    await writeCompanions(companionLedger);
  }

  const ledger = await readLedger();
  const templates = ledger[key] ?? [];
  const manager = new TemplateManager();
  for (const name of templates) {
    await manager.rollbackCreatedTemplate(name).catch(() => {});
  }
  if (key in ledger) {
    delete ledger[key];
    await writeLedger(ledger);
  }

  return {
    message: `Removed ${filename}${templates.length > 0 ? ` and ${templates.length} generated filter template(s)` : ''}.`,
  };
}

export async function openAvsPluginsFolder(platform: NodeJS.Platform = HOST): Promise<string> {
  if (platform !== 'win32') throw new Error(UNSUPPORTED);
  await fs.ensureDir(PATHS.AVS_PLUGINS);
  const err = await shell.openPath(PATHS.AVS_PLUGINS);
  if (err) throw new Error(err);
  return PATHS.AVS_PLUGINS;
}
