// The IPC contract (contract.ts) and the handlers not on it yet.
//
// Handlers move onto the contract one file at a time. Until they all have,
// uncontracted.baseline.json records how many each file still registers by
// hand (ipcMain.handle/on, handleValidated); this fails when a count goes up
// or a new file starts, and when one goes down, so the baseline is lowered
// with the migration and can only shrink.

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { ipcContract } from './contract';

const electronDir = path.resolve(__dirname, '..');
const RAW_HANDLER = /ipcMain\.(?:handle|on|handleOnce)\(|handleValidated\(/g;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'ipc' && dir === electronDir ? [] : sourceFiles(full);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$|TestFixture\.ts$|\.d\.ts$/.test(entry.name) && entry.name !== 'ipcValidation.ts' ? [full] : [];
  });
}

const channels = Object.values(ipcContract).map(entry => entry.channel);

describe('the IPC contract', () => {
  it('gives every method its own channel', () => {
    expect(new Set(channels).size).toBe(channels.length);
  });

  it('is the only place its channels are wired', () => {
    const preload = fs.readFileSync(path.join(electronDir, 'preload.ts'), 'utf8');
    const handwritten = channels.filter(channel => preload.includes(`'${channel}'`));
    expect(handwritten, 'preload.ts still invokes these by hand').toEqual([]);
    for (const file of sourceFiles(electronDir)) {
      const text = fs.readFileSync(file, 'utf8');
      const registered = channels.filter(channel => new RegExp(`(?:ipcMain\\.handle|handleValidated)\\(\\s*'${channel}'`).test(text));
      expect(registered, `${path.basename(file)} registers these outside handleContract`).toEqual([]);
    }
  });

  it('only gains handlers: the uncontracted ones only shrink', () => {
    const counts: Record<string, number> = {};
    for (const file of sourceFiles(electronDir)) {
      const found = fs.readFileSync(file, 'utf8').match(RAW_HANDLER)?.length ?? 0;
      if (found > 0) counts[path.relative(electronDir, file).split(path.sep).join('/')] = found;
    }
    const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, 'uncontracted.baseline.json'), 'utf8')) as Record<string, number>;
    const sorted = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
    expect(sorted(counts), 'Lower uncontracted.baseline.json as handlers move onto the contract; never raise it').toEqual(sorted(baseline));
  });
});
