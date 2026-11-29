import * as path from 'path';
import * as fs from 'fs-extra';
import { execFile } from 'child_process';
import { shell } from 'electron';
import { IS_WINDOWS, PATHS } from './constants';
import { setupVSEnvironment } from './utils';
import { TemplateManager } from './templateManager';
import type { AvsPluginEntry, AvsPluginsState } from './avsPluginsTypes';

export type { AvsPluginEntry, AvsPluginsState };

export interface AvsProbeFunction {
  name: string;
  signature: string;
  returns: string;
}

interface AvsTemplateLedger {
  [filenameLower: string]: string[];
}

export function isSafeAvsFilename(filename: string): boolean {
  if (!filename || filename !== path.basename(filename)) return false;
  if (filename.includes('/') || filename.includes('\\') || filename === '.' || filename === '..') return false;
  return /\.dll$/i.test(filename) && /^[A-Za-z0-9._ -]+\.dll$/i.test(filename);
}

function ledgerPath(): string {
  return path.join(PATHS.CONFIG, 'avs-installed-templates.json');
}

async function readLedger(): Promise<AvsTemplateLedger> {
  const data = await fs.readJson(ledgerPath()).catch(() => null);
  return data && typeof data === 'object' ? (data as AvsTemplateLedger) : {};
}

async function writeLedger(ledger: AvsTemplateLedger): Promise<void> {
  await fs.ensureDir(PATHS.CONFIG);
  await fs.writeJson(ledgerPath(), ledger);
}

export function parseAvsProbeOutput(stdout: string): AvsProbeFunction[] {
  const parsed = JSON.parse(stdout) as AvsProbeFunction[];
  if (!Array.isArray(parsed)) {
    throw new Error('Unexpected AviSynth probe output');
  }
  return parsed;
}

export function isSingleClipOptionalAvsFunction(fn: AvsProbeFunction): boolean {
  if (!/^\w+$/.test(fn.name)) return false;
  if (fn.name === 'LoadPlugin') return false;
  // core.avs exposes clip args as vnode (or any/clip depending on build); require first arg to be vnode/clip
  const args = fn.signature.split(';').filter(Boolean);
  if (args.length === 0) return false;
  const firstParts = args[0].split(':');
  if (firstParts[1] !== 'vnode' && firstParts[1] !== 'clip') return false;
  return args.slice(1).every(arg => arg.split(':').includes('opt'));
}

function probeAvsDll(dllPath: string): Promise<AvsProbeFunction[]> {
  return new Promise((resolve, reject) => {
    const code = `import json, sys, vapoursynth as vs
core = vs.core
if not hasattr(core, 'avs'):
  raise RuntimeError('VapourSynth core.avs (avscompat) is unavailable on this runtime.')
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

export async function listAvsPlugins(platform: NodeJS.Platform = process.platform): Promise<AvsPluginsState> {
  if (platform !== 'win32') {
    return { supported: false, pluginsDir: PATHS.AVS_PLUGINS, plugins: [] };
  }
  if (!await fs.pathExists(PATHS.AVS_PLUGINS)) {
    return { supported: true, pluginsDir: PATHS.AVS_PLUGINS, plugins: [] };
  }
  const ledger = await readLedger();
  const entries = await fs.readdir(PATHS.AVS_PLUGINS, { withFileTypes: true });
  const plugins: AvsPluginEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !isSafeAvsFilename(entry.name)) continue;
    const stat = await fs.stat(path.join(PATHS.AVS_PLUGINS, entry.name)).catch(() => null);
    if (!stat) continue;
    plugins.push({
      filename: entry.name,
      sizeBytes: stat.size,
      templates: ledger[entry.name.toLowerCase()] ?? [],
    });
  }
  plugins.sort((a, b) => a.filename.localeCompare(b.filename, undefined, { sensitivity: 'base' }));
  return { supported: true, pluginsDir: PATHS.AVS_PLUGINS, plugins };
}

export async function importAvsPlugin(
  sourcePath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ filename: string; functions: number; templates: string[]; message: string }> {
  if (platform !== 'win32' && !IS_WINDOWS) {
    throw new Error('AviSynth plugins (core.avs) are only supported on Windows.');
  }
  if (!sourcePath || !await fs.pathExists(sourcePath)) {
    throw new Error('Selected AviSynth DLL file does not exist.');
  }
  const filename = path.basename(sourcePath);
  if (!isSafeAvsFilename(filename)) {
    throw new Error('Invalid AviSynth plugin filename; expected a .dll file without special characters.');
  }

  const funcs = await probeAvsDll(sourcePath);
  if (funcs.length === 0) {
    throw new Error(`${filename} loaded without exposing any core.avs functions.`);
  }

  await fs.ensureDir(PATHS.AVS_PLUGINS);
  const destPath = path.join(PATHS.AVS_PLUGINS, filename);
  await fs.copy(sourcePath, destPath, { overwrite: true });

  const manager = new TemplateManager();
  const existing = new Set((await manager.loadTemplates()).map(t => t.name));
  const createdTemplates: string[] = [];

  try {
    for (const fn of funcs) {
      if (!isSingleClipOptionalAvsFunction(fn)) continue;
      const name = `AVS ${path.parse(filename).name} ${fn.name}`;
      if (existing.has(name)) continue;
      createdTemplates.push(name);
      await manager.saveTemplate({
        name,
        category: ['AviSynth'],
        description: `AviSynth plugin function ${fn.name} from ${filename} (via core.avs).`,
        code: `vk_avs_load(${JSON.stringify(filename)})\n# Pass depth=8 if this plugin only supports 8-bit input.\nclip = vk_avs_call(clip, ${JSON.stringify(fn.name)})`,
      });
      existing.add(name);
    }

    if (createdTemplates.length > 0) {
      const ledger = await readLedger();
      ledger[filename.toLowerCase()] = [...new Set([...(ledger[filename.toLowerCase()] ?? []), ...createdTemplates])];
      await writeLedger(ledger);
    }
  } catch (error) {
    for (const name of createdTemplates) {
      await manager.rollbackCreatedTemplate(name).catch(() => {});
    }
    throw error;
  }

  return {
    filename,
    functions: funcs.length,
    templates: createdTemplates,
    message: `Imported ${filename} (${funcs.length} AviSynth function(s), ${createdTemplates.length} single-clip template(s) added).`,
  };
}

export async function removeAvsPlugin(
  filename: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ message: string }> {
  if (platform !== 'win32') {
    throw new Error('AviSynth plugins (core.avs) are only supported on Windows.');
  }
  if (!isSafeAvsFilename(filename)) {
    throw new Error(`Invalid AviSynth plugin filename: ${filename}`);
  }
  const target = path.join(PATHS.AVS_PLUGINS, filename);
  await fs.remove(target);

  const ledger = await readLedger();
  const key = filename.toLowerCase();
  const templates = ledger[key] ?? [];
  const manager = new TemplateManager();
  for (const name of templates) {
    await manager.rollbackCreatedTemplate(name).catch(() => {});
  }
  if (templates.length > 0) {
    delete ledger[key];
    await writeLedger(ledger);
  }

  return {
    message: `Removed ${filename}${templates.length > 0 ? ` and ${templates.length} generated filter template(s)` : ''}.`,
  };
}

export async function openAvsPluginsFolder(platform: NodeJS.Platform = process.platform): Promise<string> {
  if (platform !== 'win32') {
    throw new Error('AviSynth plugins (core.avs) are only supported on Windows.');
  }
  await fs.ensureDir(PATHS.AVS_PLUGINS);
  const err = await shell.openPath(PATHS.AVS_PLUGINS);
  if (err) throw new Error(err);
  return PATHS.AVS_PLUGINS;
}
