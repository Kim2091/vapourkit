import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs-extra';
import * as path from 'path';
import * as os from 'os';
vi.mock('./logger', () => ({ logger: { model: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { inspectOnnxGraph } from './onnxGraphInspector';
import { deleteEngineFiles, deleteModelFile, hasBuiltEngine, importModelPackage, listEngineFiles, modelPackageFiles, listModelFiles, pairEnginesWithSources, removeImportedPackage, undoImport } from './modelPackage';
const varint = (n: number): Buffer => { const b: number[] = []; do { b.push((n & 127) | (n > 127 ? 128 : 0)); n = Math.floor(n / 128); } while (n); return Buffer.from(b); };
const field = (n: number, b: Buffer) => Buffer.concat([varint(n * 8 + 2), varint(b.length), b]);
const str = (n: number, s: string) => field(n, Buffer.from(s));
const num = (n: number, v: number) => Buffer.concat([varint(n * 8), varint(v)]);
const binding = (name: string, channels: number) => Buffer.concat([str(1, name), field(2, field(1, Buffer.concat([num(1, 1), field(2, Buffer.concat([1, channels, 'h', 'w'].map(d => field(1, typeof d === 'number' ? num(1, d) : str(2, d)))))])))]);
const fixture = (location: string) => field(7, Buffer.concat([
  field(5, Buffer.concat([str(8, 'weights'), num(2, 1), field(13, Buffer.concat([str(1, 'location'), str(2, location)]))])),
  field(11, binding('weights', 3)), field(11, binding('pixels', 3)), field(12, binding('result', 3)),
]));
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await fs.remove(dir); });
async function setup(location = 'weights.bin') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-model-package-')); dirs.push(dir);
  await fs.writeFile(path.join(dir, 'model.onnx'), fixture(location));
  await fs.writeFile(path.join(dir, 'weights.bin'), Buffer.from([0, 0, 128, 63])); return dir;
}
describe('complete ONNX packages', () => {
  it('retains all data inputs/outputs and excludes initializer inputs', async () => {
    const dir = await setup(); const info = inspectOnnxGraph(path.join(dir, 'model.onnx'))!;
    expect(info.inputs.map(i => i.name)).toEqual(['pixels']); expect(info.outputs[0].name).toBe('result');
    expect(info.externalData).toEqual(['weights.bin']);
  });
  it('imports weights without collisions and keeps earlier versions unchanged', async () => {
    const dir = await setup(); const root = path.join(dir, 'installed');
    const a = await importModelPackage(path.join(dir, 'model.onnx'), root, 'Example');
    await fs.writeFile(path.join(dir, 'weights.bin'), Buffer.from([0, 0, 0, 64]));
    const b = await importModelPackage(path.join(dir, 'model.onnx'), root, 'Example');
    expect(a).not.toBe(b);
    expect(await fs.readFile(path.join(path.dirname(a), 'weights.bin'))).toEqual(Buffer.from([0, 0, 128, 63]));
    expect(await fs.readFile(path.join(path.dirname(b), 'weights.bin'))).toEqual(Buffer.from([0, 0, 0, 64]));
    await fs.ensureDir(path.join(path.dirname(b), 'engines'));
    await fs.writeFile(path.join(path.dirname(b), 'engines', 'cached.engine'), 'cache');
    expect((await listModelFiles(root)).some(f => f.endsWith('cached.engine'))).toBe(false);
  });
  it('keeps the size rules of a model that comes with a contract', async () => {
    const dir = await setup(); const root = path.join(dir, 'installed');
    const plain = await importModelPackage(path.join(dir, 'model.onnx'), root, 'Plain');
    expect((await fs.readJson(`${plain}.contract.json`)).spatialMultiple).toBe(1);
    await fs.writeFile(path.join(dir, 'model.onnx.contract.json'), '\uFEFF{ "spatialMultiple": 16, "scale": 2 }');
    const fdat = await importModelPackage(path.join(dir, 'model.onnx'), root, 'FDAT_fp16');
    const contract = await fs.readJson(`${fdat}.contract.json`);
    expect(contract.spatialMultiple).toBe(16);
    expect(contract.scale).toBe(2);
    expect(contract.inputs[0].name).toBe('pixels');
  });
  it('rejects incomplete and escaping packages before copying', async () => {
    const dir = await setup('../outside.bin');
    await expect(modelPackageFiles(path.join(dir, 'model.onnx'))).rejects.toThrow('inside');
    await fs.writeFile(path.join(dir, 'model.onnx'), fixture('missing.bin'));
    await expect(modelPackageFiles(path.join(dir, 'model.onnx'))).rejects.toThrow('Missing external weights');
  });
});
describe('built engine pairing', () => {
  it('pairs an ONNX with an engine of the same stem or with a precision suffix', () => {
    expect(hasBuiltEngine('m_fp16.onnx', ['m_fp16.engine'])).toBe(true);
    expect(hasBuiltEngine('packages\\cat-1-abc\\cat-1.onnx', ['packages/cat-1-abc/cat-1_fp16.engine'])).toBe(true);
    expect(hasBuiltEngine('packages/cat-1-abc/cat-1.onnx', ['packages/cat-1-abc/cat-1_bf16.engine'])).toBe(true);
    expect(hasBuiltEngine('packages/cat-1-abc/cat-1.onnx', ['cat-1_fp16.engine', 'packages/other/cat-1_fp16.engine'])).toBe(false);
    expect(hasBuiltEngine('m.onnx', [])).toBe(false);
  });
  it('pairs engines named with their size too', () => {
    expect(hasBuiltEngine('m.onnx', ['m_fp16_1080p.engine'])).toBe(true);
    expect(hasBuiltEngine('m_fp16.onnx', ['m_fp16_4k.engine'])).toBe(true);
    expect(hasBuiltEngine('m_fp32.onnx', ['m_fp32_fp16_720p-static.engine'])).toBe(true);
    expect(hasBuiltEngine('m.onnx', ['m_bf16_480x480-2560x1440.engine'])).toBe(true);
    expect(hasBuiltEngine('m.onnx', ['other_fp16_1080p.engine', 'sub/m_fp16_1080p.engine'])).toBe(false);
  });
});
describe('deleting a model', () => {
  it('takes an engine with the sidecars it owns, and leaves its ONNX', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-delete-')); dirs.push(root);
    const pkg = path.join(root, 'packages', 'net-0123456789abcdef');
    const files = ['net.onnx', 'net.onnx.contract.json', 'weights.bin', 'net_fp16_1080p.engine', 'net_fp16_1080p.engine.json',
      'net_fp16_1080p.engine.validation-report.json', 'net_fp16_1080p.engine.vk-integrity.json', 'net_fp16_1080p.engine.prepare.lock',
      'net_fp16_4k.engine', 'net_fp16_4k.engine.json'];
    for (const file of files) await fs.outputFile(path.join(pkg, file), 'x');
    expect(await deleteModelFile(root, path.join(pkg, 'net_fp16_1080p.engine'))).toEqual({ removedPackage: false });
    expect((await fs.readdir(pkg)).sort()).toEqual(['net.onnx', 'net.onnx.contract.json', 'net_fp16_4k.engine', 'net_fp16_4k.engine.json', 'weights.bin']);
  });
  it('removes an imported package with its last model, and keeps one that still has an engine', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-delete-')); dirs.push(root);
    const pkg = path.join(root, 'packages', 'net-0123456789abcdef');
    for (const file of ['net.onnx', 'net.onnx.contract.json', 'weights.bin', 'net_fp16.engine']) await fs.outputFile(path.join(pkg, file), 'x');
    expect(await deleteModelFile(root, path.join(pkg, 'net.onnx'))).toEqual({ removedPackage: false });
    expect((await fs.readdir(pkg)).sort()).toEqual(['net_fp16.engine', 'weights.bin']);
    expect(await deleteModelFile(root, path.join(pkg, 'net_fp16.engine'))).toEqual({ removedPackage: false });
    await fs.outputFile(path.join(pkg, 'net.onnx'), 'x');
    expect(await deleteModelFile(root, path.join(pkg, 'net.onnx'))).toEqual({ removedPackage: true });
    expect(await fs.pathExists(pkg)).toBe(false);
    // A model at the top of the models folder never takes the folder with it.
    for (const file of ['top.onnx', 'top.onnx.contract.json', 'keep.bin']) await fs.outputFile(path.join(root, file), 'x');
    expect(await deleteModelFile(root, path.join(root, 'top.onnx'))).toEqual({ removedPackage: false });
    expect(await fs.readdir(root)).toEqual(expect.arrayContaining(['keep.bin', 'packages']));
  });
});
describe('pairing engines with their ONNX', () => {
  it('trusts the build record, and pairs older engines by name', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-pair-')); dirs.push(root);
    for (const file of ['net.onnx', 'net_fp16.onnx', 'net_fp16_1080p.engine', 'net_bf16.engine', 'lost_fp16.engine', 'packages/p-1/net.onnx', 'packages/p-1/net_fp32_4k.engine']) {
      await fs.outputFile(path.join(root, file), 'x');
    }
    // The record says this one came from net.onnx, which a name alone could not tell from net_fp16.onnx.
    await fs.writeJson(path.join(root, 'net_fp16_1080p.engine.json'), { schema: 1, sourceRelative: 'net.onnx', precision: 'fp16' });
    const files = await listModelFiles(root);
    const pairs = await pairEnginesWithSources(root, files);
    expect(pairs.get('net_fp16_1080p.engine')).toMatchObject({ source: 'net.onnx', manifest: { precision: 'fp16' } });
    expect(pairs.get('net_bf16.engine')).toEqual({ source: 'net.onnx', manifest: null });
    expect(pairs.get('lost_fp16.engine')).toEqual({ source: undefined, manifest: null });
    expect(pairs.get(path.join('packages', 'p-1', 'net_fp32_4k.engine'))?.source).toBe(path.join('packages', 'p-1', 'net.onnx'));
  });
});
describe('engine files', () => {
  it('finds and clears engines in imported packages, leaving other files', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-engines-')); dirs.push(root);
    const pkg = path.join(root, 'packages', 'net-0123456789abcdef');
    await fs.ensureDir(pkg); await fs.ensureDir(path.join(root, 'packages', 'net-1.staging-1-2'));
    for (const file of ['top.onnx', 'top_fp16.engine', 'top_fp16.engine.json', 'notes.json', 'packages/net-0123456789abcdef/model.onnx',
      'packages/net-0123456789abcdef/weights.bin', 'packages/net-0123456789abcdef/model_fp16.engine', 'packages/net-0123456789abcdef/model_fp16.engine.json',
      'packages/net-1.staging-1-2/model.engine']) await fs.writeFile(path.join(root, file), 'x');
    await fs.ensureDir(path.join(root, 'odd.engine'));
    expect((await listEngineFiles(root)).map(f => f.replace(/\\/g, '/'))).toEqual(['packages/net-0123456789abcdef/model_fp16.engine', 'top_fp16.engine']);
    expect(await deleteEngineFiles(root)).toBe(2);
    expect(await listEngineFiles(root)).toEqual([]);
    for (const kept of ['top.onnx', 'notes.json', 'packages/net-0123456789abcdef/model.onnx', 'packages/net-0123456789abcdef/weights.bin', 'packages/net-1.staging-1-2/model.engine', 'odd.engine'])
      expect(await fs.pathExists(path.join(root, kept))).toBe(true);
    for (const gone of ['top_fp16.engine.json', 'packages/net-0123456789abcdef/model_fp16.engine.json'])
      expect(await fs.pathExists(path.join(root, gone))).toBe(false);
    expect(await listEngineFiles(path.join(root, 'missing'))).toEqual([]);
  });
});
describe('a failed import', () => {
  const noLog = () => undefined;
  it('removes the package it copied and its settings, so it does not show up as a model', async () => {
    const dir = await setup(); const root = path.join(dir, 'installed');
    const copied: { created?: boolean } = {};
    const onnx = await importModelPackage(path.join(dir, 'model.onnx'), root, 'celformer_fp32_fp16', copied);
    expect(copied.created).toBe(true);
    const deleted: string[] = [];
    await undoImport({ onnxPath: onnx, created: true, metadataId: 'id', metadataBefore: null }, {
      remove: file => removeImportedPackage(file, root),
      deleteMetadata: async id => { deleted.push(id); },
      restoreMetadata: async () => { throw new Error('nothing to restore'); },
      log: noLog,
    });
    expect(await fs.pathExists(path.dirname(onnx))).toBe(false);
    expect(await listModelFiles(root)).toEqual([]);
    expect(deleted).toEqual(['id']);
  });

  it('never deletes a model that was there before, and puts its settings back', async () => {
    const dir = await setup(); const root = path.join(dir, 'installed');
    const first = await importModelPackage(path.join(dir, 'model.onnx'), root, 'Example');
    const again: { created?: boolean } = {};
    const onnx = await importModelPackage(path.join(dir, 'model.onnx'), root, 'Example', again);
    expect(onnx).toBe(first);
    expect(again.created).toBe(false);
    const restored: unknown[] = [];
    const before = { useFp32: true, modelType: 'image' };
    await undoImport({ onnxPath: onnx, created: false, metadataId: 'id', metadataBefore: before }, {
      remove: async () => { throw new Error('must not remove'); },
      deleteMetadata: async () => { throw new Error('must not delete'); },
      restoreMetadata: async (id, metadata) => { restored.push([id, metadata]); },
      log: noLog,
    });
    expect(await fs.pathExists(onnx)).toBe(true);
    expect(restored).toEqual([['id', before]]);
  });

  it('removes only a folder directly in packages', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-remove-')); dirs.push(root);
    await fs.writeFile(path.join(root, 'top.onnx'), 'x');
    await expect(removeImportedPackage(path.join(root, 'top.onnx'), root)).rejects.toThrow('Not an imported model package');
    await expect(removeImportedPackage(path.join(root, 'packages', 'a', 'b', 'm.onnx'), root)).rejects.toThrow('Not an imported model package');
    expect(await fs.pathExists(path.join(root, 'top.onnx'))).toBe(true);
  });
});
