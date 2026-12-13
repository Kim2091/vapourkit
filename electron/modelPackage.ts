import * as fs from 'fs-extra';
import * as path from 'path';
import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { describeModel, parseModelDescriptor } from './modelContract';
import { inspectOnnxGraph } from './onnxGraphInspector';
import { inspectResolvedOnnxGraph } from './modelGraphResolver';
import { onnxStemCandidates } from './engineCatalog';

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
 * Files an engine owns beside it: its build record, contract, the last failed
 * validation's report, the checksum cache a render keeps
 * (vk_model_runtime.cached_digest) and a build lock a crashed build left.
 */
export const ENGINE_SIDECARS = ['.json', '.contract.json', '.validation-report.json', '.vk-integrity.json', '.prepare.lock'] as const;

async function removeIfFile(file: string): Promise<void> {
  if ((await fs.lstat(file).catch(() => null))?.isFile()) await fs.remove(file);
}

/** Deletes one engine file and the sidecars it owns. Never touches its ONNX. */
export async function deleteEngineFile(enginePath: string): Promise<void> {
  await fs.unlink(enginePath);
  for (const suffix of ENGINE_SIDECARS) await removeIfFile(enginePath + suffix);
}

/**
 * Deletes every engine listEngineFiles finds, with the sidecars beside it
 * (`<engine>.json` and the rest). Leaves ONNX files, weights and everything
 * else alone.
 */
export async function deleteEngineFiles(root: string, onDeleted?: (file: string) => void): Promise<number> {
  const engines = await listEngineFiles(root);
  for (const file of engines) {
    await deleteEngineFile(path.join(root, file));
    onDeleted?.(file);
  }
  return engines.length;
}

/**
 * Deletes a model file the user chose to delete. An engine goes with its
 * sidecars and nothing else. An ONNX goes with its contract; when it was the
 * last model in an imported package (`packages/<name>-<id>/`), the package
 * folder (its weights) goes too. Returns whether the package was removed.
 * `file` must already be checked to be inside root (assertFileInsideDir).
 */
export async function deleteModelFile(root: string, file: string): Promise<{ removedPackage: boolean }> {
  if (/\.engine$/i.test(file)) {
    await deleteEngineFile(file);
    return { removedPackage: false };
  }
  await fs.unlink(file);
  await removeIfFile(file + '.contract.json');
  const dir = path.resolve(path.dirname(file));
  if (path.dirname(dir) === path.resolve(root, 'packages') && (await listModelFiles(dir)).length === 0) {
    await removeImportedPackage(file, root);
    return { removedPackage: true };
  }
  return { removedPackage: false };
}

/**
 * True when an ONNX has a built engine beside it, by name: `<stem>.engine`,
 * `<stem>_<precision>.engine` or `<stem>_<precision>_<size>.engine`
 * (engineCatalog.ts). Engines with a build record are paired by it instead
 * (pairEnginesWithSources).
 */
export function hasBuiltEngine(onnxFile: string, engineFiles: readonly string[]): boolean {
  const stem = onnxFile.replace(/\\/g, '/').replace(/\.onnx$/i, '');
  return engineFiles.some(file => {
    const engine = file.replace(/\\/g, '/').replace(/\.engine$/i, '');
    const slash = engine.lastIndexOf('/');
    const dir = engine.slice(0, slash + 1);
    return onnxStemCandidates(engine.slice(slash + 1)).some(candidate => dir + candidate === stem);
  });
}

/** An engine's build record and the ONNX it came from, as found by pairEnginesWithSources. */
export interface EngineSource {
  /** The ONNX, relative to root like the engine; undefined when none is found. */
  source?: string;
  /** The engine's `<engine>.json` build record, or null without one. */
  manifest: Record<string, unknown> | null;
}

/**
 * The ONNX each engine was built from, for the model files under root
 * (listModelFiles): the source its build record names when that ONNX is
 * there, else the first ONNX in the same folder its name pairs with.
 */
export async function pairEnginesWithSources(root: string, files: readonly string[]): Promise<Map<string, EngineSource>> {
  const norm = (file: string) => file.replace(/\\/g, '/');
  const onnx = new Map(files.filter(file => /\.onnx$/i.test(file)).map(file => [norm(file), file]));
  const result = new Map<string, EngineSource>();
  for (const engine of files.filter(file => /\.engine$/i.test(file))) {
    const raw: unknown = await fs.readJson(path.join(root, engine + '.json')).catch(() => null);
    const manifest = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
    let source: string | undefined;
    if (typeof manifest?.sourceRelative === 'string') {
      const relative = norm(path.relative(root, path.resolve(root, path.dirname(engine), manifest.sourceRelative)));
      source = onnx.get(relative);
    }
    if (!source) {
      const stem = norm(engine).replace(/\.engine$/i, '');
      const slash = stem.lastIndexOf('/');
      for (const candidate of onnxStemCandidates(stem.slice(slash + 1))) {
        source = onnx.get(`${stem.slice(0, slash + 1)}${candidate}.onnx`);
        if (source) break;
      }
    }
    result.set(engine, { source, manifest });
  }
  return result;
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
