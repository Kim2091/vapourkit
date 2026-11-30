// The IPC contract (contract.ts) is the only way renderer calls reach main.
//
// Every handler is registered through handleContract (handle.ts), so its
// arguments are checked and its types come from the one table. These tests
// keep it that way: nothing outside electron/ipc registers a handler of its
// own, and the preload invokes no channel by hand.

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { ipcContract } from './contract';

const electronDir = path.resolve(__dirname, '..');
const RAW_HANDLER = /ipcMain\.(?:handle|on|once|handleOnce)\(/g;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'ipc' && dir === electronDir ? [] : sourceFiles(full);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$|TestFixture\.ts$|\.d\.ts$/.test(entry.name) ? [full] : [];
  });
}

const channels = Object.values(ipcContract).map(entry => entry.channel);

describe('the IPC contract', () => {
  it('gives every method its own channel', () => {
    expect(new Set(channels).size).toBe(channels.length);
  });

  it('is the only place handlers are registered', () => {
    const raw: Record<string, number> = {};
    for (const file of sourceFiles(electronDir)) {
      const found = fs.readFileSync(file, 'utf8').match(RAW_HANDLER)?.length ?? 0;
      if (found > 0) raw[path.relative(electronDir, file).split(path.sep).join('/')] = found;
    }
    expect(raw, 'Declare the method in ipc/contract.ts and register it with handleContract').toEqual({});
  });

  it('is the only way the preload calls main', () => {
    const preload = fs.readFileSync(path.join(electronDir, 'preload.ts'), 'utf8');
    // The contract loop itself is the one invoke and sendSync allowed.
    const calls = preload.match(/ipcRenderer\.(?:invoke|sendSync|send)\(/g) ?? [];
    expect(calls, 'preload.ts calls main outside the contract loop').toHaveLength(2);
    const handwritten = channels.filter(channel => preload.includes(`'${channel}'`));
    expect(handwritten, 'preload.ts names these contract channels by hand').toEqual([]);
  });
});
