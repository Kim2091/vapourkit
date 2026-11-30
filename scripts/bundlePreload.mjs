// scripts/bundlePreload.mjs
//
// Bundles electron/preload.ts into dist/electron/preload.js, over the copy tsc
// writes. The window's preload runs sandboxed (Electron's default), where
// require() reaches only 'electron' and a few built-ins, so it cannot load
// the app's own modules - and it imports the IPC contract (electron/ipc/
// contract.ts) and zod. Bundling puts them inside the one file.

import { build } from 'esbuild';
import { fileURLToPath } from 'url';
import * as path from 'path';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

await build({
  entryPoints: [path.join(repo, 'electron', 'preload.ts')],
  outfile: path.join(repo, 'dist', 'electron', 'preload.js'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  minify: true,
  logLevel: 'warning',
});
console.log('bundled dist/electron/preload.js');
