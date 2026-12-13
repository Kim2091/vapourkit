// electron/diffusionInstaller.ts
//
// Installs, lists and deletes diffusion models (diffusionModels.ts). Each is
// `<models>/diffusion/<id>-<version>/`: the manifest, the weights, and the
// engines vk_diffusion.py builds on the first run.

import * as fs from 'fs-extra';
import * as path from 'path';
import { statfs } from 'fs/promises';
import type { CatalogInstallProgress, ComponentEntry } from './componentCatalog';
import { DIFFUSION_EXTENSION, DIFFUSION_FOLDER, isDiffusionModel } from './diffusionModels';
import { downloadToFile } from './download';

/** Beside the download, the engines and the export they are built from: about as much as the weights again. */
const SPACE_FACTOR = 2;

const folderName = (entry: ComponentEntry) => `${entry.id}-${entry.version}`;

/**
 * Downloads a diffusion model and puts it in place once every file matches
 * its hash. An interrupted download is kept and goes on from where it
 * stopped the next time. Returns its files, relative to the models folder.
 */
export async function installDiffusionModel(
  entry: ComponentEntry,
  modelsRoot: string,
  options: { signal?: AbortSignal; onProgress?: (progress: CatalogInstallProgress) => void } = {},
): Promise<{ folder: string; files: Array<{ path: string; sha256: string; bytes: number }> }> {
  if (!entry.diffusion) throw new Error('Not a diffusion model.');
  const root = path.join(modelsRoot, DIFFUSION_FOLDER);
  const target = path.join(root, folderName(entry));
  const stage = `${target}.staging-download`;
  if (await fs.pathExists(target)) throw new Error(`${entry.name} is already in ${target}. Delete it in the model picker first to install it again.`);
  await fs.ensureDir(stage);

  const total = entry.files.reduce((sum, file) => sum + file.bytes, 0);
  const sizeOf = async (file: string) => (await fs.stat(file).catch(() => null))?.size ?? 0;
  let have = 0;
  for (const asset of entry.files) {
    const file = path.join(stage, asset.path);
    have += await sizeOf(file) || await sizeOf(`${file}.part`);
  }
  const disk = await statfs(root);
  const free = Number(disk.bavail) * Number(disk.bsize);
  const needed = total * SPACE_FACTOR - have;
  if (free < needed) throw new Error(`Not enough free space: ${entry.name} needs about ${Math.ceil(needed / 1e9)} GB at ${root}, and ${Math.floor(free / 1e9)} GB is free.`);

  let done = 0;
  for (const asset of entry.files) {
    const file = path.join(stage, asset.path);
    // Only a file whose hash matched gets its name; anything less is still a .part.
    if (await sizeOf(file) !== asset.bytes) {
      await fs.ensureDir(path.dirname(file));
      await downloadToFile(asset.url, file, {
        expectedSha256: asset.sha256, minBytes: asset.bytes, resume: true, retries: 5,
        label: `${entry.name} (${asset.path})`, signal: options.signal,
        onProgress: ({ received }) => options.onProgress?.({ id: entry.id, received: done + received, total }),
      });
    }
    done += asset.bytes;
    options.onProgress?.({ id: entry.id, received: done, total });
  }
  await fs.writeJson(path.join(stage, `${entry.name}${DIFFUSION_EXTENSION}`), {
    schema: 1, id: entry.id, version: entry.version, name: entry.name, runner: entry.diffusion.runner, weights: entry.diffusion.weights,
    author: entry.author, source: entry.source, license: entry.license, licenseUrl: entry.licenseUrl,
  }, { spaces: 2 });
  await fs.move(stage, target, { overwrite: false });
  return {
    folder: target,
    files: entry.files.map(asset => ({ path: `${DIFFUSION_FOLDER}/${folderName(entry)}/${asset.path}`, sha256: asset.sha256, bytes: asset.bytes })),
  };
}

/** The manifests of the installed diffusion models, as full paths. */
export async function listDiffusionModels(modelsRoot: string): Promise<string[]> {
  const root = path.join(modelsRoot, DIFFUSION_FOLDER);
  const found: string[] = [];
  for (const folder of await fs.readdir(root).catch(() => [] as string[])) {
    if (folder.includes('.staging-')) continue;
    for (const file of await fs.readdir(path.join(root, folder)).catch(() => [] as string[])) {
      if (isDiffusionModel(file)) found.push(path.join(root, folder, file));
    }
  }
  return found.sort();
}

/** Deletes an installed model's whole folder: weights, engines and manifest. */
export async function deleteDiffusionModel(manifest: string, modelsRoot: string): Promise<void> {
  const folder = path.resolve(path.dirname(manifest));
  if (!isDiffusionModel(manifest) || path.dirname(folder) !== path.resolve(modelsRoot, DIFFUSION_FOLDER)) throw new Error(`Not an installed diffusion model: ${manifest}`);
  await fs.remove(folder);
}
