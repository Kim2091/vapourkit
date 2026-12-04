import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertFileInsideDir,
  assertSafeBasename,
  authorizePath,
  clearAuthorizedPaths,
  isAuthorizedPath,
  isPathInside,
} from './pathSecurity';

describe('pathSecurity', () => {
  const root = path.join(os.tmpdir(), `vk-path-security-${process.pid}`);
  const modelsDir = path.join(root, 'models');
  const outsideDir = path.join(root, 'outside');

  beforeAll(async () => {
    await fs.ensureDir(modelsDir);
    await fs.ensureDir(outsideDir);
    await fs.writeFile(path.join(modelsDir, 'ok.onnx'), 'model');
    await fs.writeFile(path.join(modelsDir, 'notes.txt'), 'text');
    await fs.ensureDir(path.join(modelsDir, 'nested.onnx'));
    await fs.writeFile(path.join(outsideDir, 'secret.onnx'), 'outside');
  });

  afterAll(async () => {
    clearAuthorizedPaths();
    await fs.remove(root);
  });

  it('allows regular files with allowed extensions strictly inside rootDir', async () => {
    const resolved = await assertFileInsideDir(modelsDir, path.join(modelsDir, 'ok.onnx'), ['.onnx', '.engine'], {
      mustBeExistingFile: true,
    });
    expect(resolved).toBe(path.resolve(modelsDir, 'ok.onnx'));
  });

  it('rejects traversal outside rootDir, wrong extensions, and directories masquerading as files', async () => {
    await expect(
      assertFileInsideDir(modelsDir, path.join(modelsDir, '..', 'outside', 'secret.onnx'), ['.onnx'], { mustBeExistingFile: true }),
    ).rejects.toThrow(/outside its managed directory/);

    await expect(
      assertFileInsideDir(modelsDir, path.join(modelsDir, 'notes.txt'), ['.onnx', '.engine'], { mustBeExistingFile: true }),
    ).rejects.toThrow(/Unsupported/);

    await expect(
      assertFileInsideDir(modelsDir, path.join(modelsDir, 'nested.onnx'), ['.onnx'], { mustBeExistingFile: true }),
    ).rejects.toThrow(/non-file/);
  });

  it('rejects symlinks escaping rootDir', async () => {
    if (process.platform === 'win32') return;
    const link = path.join(modelsDir, 'escape.onnx');
    await fs.symlink(path.join(outsideDir, 'secret.onnx'), link);
    expect(await isPathInside(modelsDir, link)).toBe(false);
    await expect(
      assertFileInsideDir(modelsDir, link, ['.onnx'], { mustBeExistingFile: true }),
    ).rejects.toThrow(/outside its managed directory/);
  });

  it('rejects path separators and dot segments in basenames', () => {
    expect(() => assertSafeBasename('RealESRGAN_x2')).not.toThrow();
    expect(() => assertSafeBasename('../evil')).toThrow(/Invalid/);
    expect(() => assertSafeBasename('a\\b')).toThrow(/Invalid/);
    expect(() => assertSafeBasename('..')).toThrow(/Invalid/);
  });

  it('tracks per-scope dialog path authorizations', () => {
    const sample = path.join(outsideDir, 'sample.vkworkflow');
    expect(isAuthorizedPath('workflow-read', sample)).toBe(false);
    authorizePath('workflow-read', sample);
    expect(isAuthorizedPath('workflow-read', sample)).toBe(true);
    expect(isAuthorizedPath('workflow-write', sample)).toBe(false);
  });
});
