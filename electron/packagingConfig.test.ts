// What electron-builder puts in the Windows build and the AppImage: every
// file in include/models, contracts included. Without a model's
// .onnx.contract.json the TensorRT loader does not pad a size the model
// can't take (1080 for FDAT), and the run fails.

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const root = path.join(__dirname, '..');
const build = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).build as {
  files: string[];
  asarUnpack: string[];
};

/** The "include/models/**\/*<suffix>" patterns, as a test for one file name. */
function matchedBy(patterns: string[]): (file: string) => boolean {
  const suffixes = patterns
    .filter(pattern => pattern.startsWith('include/models/**/*'))
    .map(pattern => pattern.slice('include/models/**/*'.length));
  return file => suffixes.some(suffix => !/[*?[{]/.test(suffix) && file.endsWith(suffix));
}

describe('the packaged models', () => {
  const shipped = fs.readdirSync(path.join(root, 'include', 'models'));

  it('include every shipped model and its contract, unpacked from the asar', () => {
    expect(shipped.some(file => file.endsWith('.onnx.contract.json'))).toBe(true);
    for (const list of [build.files, build.asarUnpack]) {
      const packaged = matchedBy(list);
      for (const file of shipped) expect(packaged(file), file).toBe(true);
    }
  });
});
