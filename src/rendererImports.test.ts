// src/rendererImports.test.ts
//
// The renderer shares types and pure helpers with the main process by
// importing from electron/. Whatever it reaches there joins the root `tsc`
// (which `npm run build` runs, with noUnusedLocals) and Vite's bundle, so it
// must not lead on into main-process code. A type-only import of
// electron/profileReport.ts that went on through scriptRenderer.ts pulled in
// logger.ts, utils.ts and most of electron/, and an unused symbol there
// failed the 2026-12-08 nightly's renderer build.
//
// This walks every import (type-only ones too, since tsc follows them) from
// src/ into electron/ and fails if a module reached there imports Node,
// Electron or any package outside RENDERER_SAFE_PACKAGES. Keep the shared
// module pure: move what the renderer needs into one with no main-process
// imports (as profileTypes.ts does for the profile report), rather than
// adding to the list.
import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const ELECTRON = path.join(ROOT, 'electron');

/** Packages a shared electron/ module may import: they run in the browser. */
const RENDERER_SAFE_PACKAGES = new Set(['zod']);

const EXTENSIONS = ['.ts', '.tsx', '.d.ts', '/index.ts', '/index.tsx'];

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

function importsOf(file: string): string[] {
  const info = ts.preProcessFile(fs.readFileSync(file, 'utf8'), true, true);
  return info.importedFiles.map(ref => ref.fileName);
}

function resolveRelative(from: string, specifier: string): string | null {
  const base = path.resolve(path.dirname(from), specifier);
  if (/\.(ts|tsx)$/.test(base) && fs.existsSync(base)) return base;
  for (const ext of EXTENSIONS) {
    if (fs.existsSync(base + ext)) return base + ext;
  }
  return null;
}

const inElectron = (file: string) => file.startsWith(ELECTRON + path.sep);
const rel = (file: string) => path.relative(ROOT, file).split(path.sep).join('/');

/** Each main-process import the renderer reaches, with the chain that reaches it. */
function rendererLeaks(): string[] {
  const leaks: string[] = [];
  const chainTo = new Map<string, string[]>();
  const queue: string[] = [];

  for (const file of sourceFiles(SRC)) {
    for (const specifier of importsOf(file)) {
      if (!specifier.startsWith('.')) continue;
      const target = resolveRelative(file, specifier);
      if (target && inElectron(target) && !chainTo.has(target)) {
        chainTo.set(target, [rel(file), rel(target)]);
        queue.push(target);
      }
    }
  }

  while (queue.length > 0) {
    const file = queue.shift()!;
    const chain = chainTo.get(file)!;
    for (const specifier of importsOf(file)) {
      if (specifier.startsWith('.')) {
        const target = resolveRelative(file, specifier);
        if (!target) continue;
        if (!inElectron(target)) {
          leaks.push(`${chain.join(' -> ')} -> ${rel(target)} (outside electron/)`);
        } else if (!chainTo.has(target)) {
          chainTo.set(target, [...chain, rel(target)]);
          queue.push(target);
        }
        continue;
      }
      const pkg = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
      if (!RENDERER_SAFE_PACKAGES.has(pkg)) {
        leaks.push(`${chain.join(' -> ')} imports '${specifier}'`);
      }
    }
  }
  return leaks;
}

describe('renderer imports from electron/', () => {
  it('reach only modules free of Node, Electron and main-process code', () => {
    expect(rendererLeaks()).toEqual([]);
  });

  it('would catch a shared module that leads into main-process code', () => {
    // electron/logger.ts is the main process's own: it must show up as a leak
    // when reached, or the walk above proves nothing.
    expect(importsOf(path.join(ELECTRON, 'logger.ts')).some(specifier => !specifier.startsWith('.')
      && !RENDERER_SAFE_PACKAGES.has(specifier))).toBe(true);
  });
});
