import * as fs from 'fs-extra';
import * as path from 'path';
import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { describeModel, parseModelDescriptor } from './modelContract';
import { inspectOnnxGraph } from './onnxGraphInspector';
import { inspectResolvedOnnxGraph } from './modelGraphResolver';

export async function fileDigest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
export async function modelPackageFiles(source: string): Promise<string[]> {
  const graph = inspectOnnxGraph(source);
  if (!graph) throw new Error('Cannot inspect this ONNX package. Repair or re-export the model.');
  const root = await fs.realpath(path.dirname(source));
  const files: string[] = [];
  for (const location of graph.externalData) {
    if (!location || path.isAbsolute(location) || path.win32.isAbsolute(location) || location.split(/[\\/]/).includes('..')) throw new Error(`External weight location must stay inside the model folder: ${location}`);
    const resolved = await fs.realpath(path.join(root, location)).catch(() => { throw new Error(`Missing external weights: ${location}. Select the ONNX alongside all its weight files.`); });
    if (!resolved.startsWith(root + path.sep) || !(await fs.stat(resolved)).isFile()) throw new Error(`External weight file is outside the model folder: ${location}`);
    files.push(location);
  }
  return files.sort();
}
export async function packageIdentity(source: string): Promise<string> {
  const files = await modelPackageFiles(source);
  const parts = [['model', await fileDigest(source)]];
  for (const file of files) parts.push([file, await fileDigest(path.join(path.dirname(source), file))]);
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
/** Immutable package folders prevent external-data collisions and preserve old workflows. */
/**
 * Copies an ONNX package into `<modelsRoot>/packages/<name>-<id>/`, and
 * returns the installed ONNX. The same package imported again is reused.
 * `result.created` says whether this call put it there, so an import that
 * fails afterwards removes only what it added (removeImportedPackage).
 */
export async function importModelPackage(source: string, modelsRoot: string, name: string, result?: { created?: boolean }): Promise<string> {
  if (!/^[^<>:"/\\|?*\x00-\x1f]+$/.test(name) || name === '.' || name === '..') throw new Error('Choose a model name without path separators or reserved characters.');
  const files = await modelPackageFiles(source);
  const identity = await packageIdentity(source);
  const targetDir = path.join(modelsRoot, 'packages', `${name}-${identity.slice(0, 16)}`);
  const target = path.join(targetDir, `${name}.onnx`);
  if (await fs.pathExists(target)) {
    if (await packageIdentity(target) !== identity) throw new Error('The installed model package was modified. Restore it before reimporting.');
    if (result) result.created = false;
    return target;
  }
  const stage = `${targetDir}.staging-${process.pid}-${Date.now()}`;
  try {
    await fs.ensureDir(stage);
    await fs.copy(source, path.join(stage, `${name}.onnx`));
    for (const file of files) {
      if (file === `${name}.onnx`) throw new Error('External weights collide with the ONNX filename. Rename the model.');
      await fs.copy(path.join(path.dirname(source), file), path.join(stage, file));
    }
    const graph = await inspectResolvedOnnxGraph(path.join(stage, `${name}.onnx`));
    if (!graph) throw new Error('Cannot inspect imported graph.');
    // A model that comes with a contract (the shipped ones do) keeps its
    // size rules: without its spatial multiple, a size the model can't take
    // (1080 for a multiple of 16) is not padded, and the run fails.
    const descriptor = parseModelDescriptor(await fs.readFile(`${source}.contract.json`, 'utf8').catch(() => ''));
    await fs.writeJson(path.join(stage, `${name}.onnx.contract.json`), {
      ...describeModel(graph, { spatialMultiple: descriptor.spatialMultiple }),
      ...(descriptor.scale ? { scale: descriptor.scale } : {}),
    });
    if (await packageIdentity(path.join(stage, `${name}.onnx`)) !== identity) throw new Error('Model files changed during import; retry after the download finishes.');
    await fs.move(stage, targetDir, { overwrite: false });
    if (result) result.created = true;
    return target;
  } finally { await fs.remove(stage); }
}

/**
 * Removes a package importModelPackage created, for an import that then
 * failed (its engine build, say), so it does not stay behind as a model of
 * its own. Only ever a folder directly in `<modelsRoot>/packages`; call it
 * only when `created` was true, so a model that was there before stays.
 */
export async function removeImportedPackage(target: string, modelsRoot: string): Promise<void> {
  const dir = path.resolve(path.dirname(target));
  if (path.dirname(dir) !== path.resolve(modelsRoot, 'packages')) {
    throw new Error(`Not an imported model package: ${dir}`);
  }
  await fs.remove(dir);
}
export async function listModelFiles(root: string): Promise<string[]> {
  const files = await fs.readdir(root, { recursive: true, encoding: 'utf8' }) as string[];
  return files.filter(file => !file.includes('.staging-') && !file.split(/[\\/]/).includes('engines') && /\.(onnx|engine)$/.test(file));
}
/**
 * Every built TensorRT engine under the models folder, at any depth (imported
 * packages live in `packages/<name>-<id>/`), as paths relative to root. Skips
 * imports still being staged and anything that is not a regular `.engine` file.
 */
export async function listEngineFiles(root: string): Promise<string[]> {
  if (!await fs.pathExists(root)) return [];
  const files = await fs.readdir(root, { recursive: true, encoding: 'utf8' }) as string[];
  const engines: string[] = [];
  for (const file of files) {
    if (!/\.engine$/i.test(file) || file.includes('.staging-')) continue;
    const stat = await fs.lstat(path.join(root, file)).catch(() => null);
    if (stat?.isFile()) engines.push(file);
  }
  return engines.sort();
}

/**
 * Deletes every engine listEngineFiles finds, with the build manifest beside
 * it (`<engine>.json`). Leaves ONNX files, weights and everything else alone.
 */
export async function deleteEngineFiles(root: string, onDeleted?: (file: string) => void): Promise<number> {
  const engines = await listEngineFiles(root);
  for (const file of engines) {
    const enginePath = path.join(root, file);
    await fs.remove(enginePath);
    const manifest = `${enginePath}.json`;
    if ((await fs.lstat(manifest).catch(() => null))?.isFile()) await fs.remove(manifest);
    onDeleted?.(file);
  }
  return engines.length;
}
/** True when an ONNX has a built engine beside it, named `<stem>.engine` or `<stem>_<precision>.engine`. */
export function hasBuiltEngine(onnxFile: string, engineFiles: readonly string[]): boolean {
  const stem = onnxFile.replace(/\\/g, '/').replace(/\.onnx$/i, '');
  const engines = new Set(engineFiles.map(file => file.replace(/\\/g, '/')));
  return ['', '_fp16', '_fp32', '_bf16'].some(suffix => engines.has(`${stem}${suffix}.engine`));
}

/** What an import added before its engine build, so a failed one can take it back. */
export interface ImportedModel<M extends object = Record<string, unknown>> {
  onnxPath: string;
  /** This import copied the package in; false when the same package was already installed */
  created: boolean;
  metadataId: string;
  /** The model's settings before this import changed them; null when it had none */
  metadataBefore: M | null;
}

/**
 * Takes back what a failed or cancelled import added: the package it copied
 * (which would otherwise show up in the DirectML and other ONNX model lists)
 * and the settings it wrote. A package that was already installed stays, with
 * its settings as they were.
 */
export async function undoImport<M extends object>(
  imported: ImportedModel<M> | null,
  ops: {
    remove: (onnxPath: string) => Promise<void>;
    deleteMetadata: (id: string) => Promise<void>;
    restoreMetadata: (id: string, metadata: M) => Promise<void>;
    log: (message: string) => void;
  },
): Promise<void> {
  if (!imported) return;
  try {
    if (imported.created) {
      await ops.remove(imported.onnxPath);
      ops.log(`Removed the copy of the model the failed import made: ${path.dirname(imported.onnxPath)}`);
    }
    if (imported.metadataBefore) await ops.restoreMetadata(imported.metadataId, imported.metadataBefore);
    else await ops.deleteMetadata(imported.metadataId);
  } catch (error) {
    ops.log(`Could not take back what the failed import added: ${error instanceof Error ? error.message : String(error)}`);
  }
}
