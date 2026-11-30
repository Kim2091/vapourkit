// The IPC contract (contract.ts) is the only way renderer and main talk.
//
// Every handler is registered through handleContract (handle.ts), so its
// arguments are checked and its types come from the one table; every event
// goes out through sendEvent (send.ts), typed by the event table. These
// tests keep it that way: nothing outside electron/ipc registers a handler or
// sends an event of its own, and the preload names no channel by hand.

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { ipcContract, ipcEvents } from './contract';

const electronDir = path.resolve(__dirname, '..');
const RAW_HANDLER = /ipcMain\.(?:handle|on|once|handleOnce)\(/g;
const RAW_SEND = /(?:webContents|sender|contents)\.send\(/g;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'ipc' && dir === electronDir ? [] : sourceFiles(full);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$|TestFixture\.ts$|\.d\.ts$/.test(entry.name) ? [full] : [];
  });
}

const channels = Object.values(ipcContract).map(entry => entry.channel);
const eventChannels = Object.values(ipcEvents).map(entry => entry.channel);

function countIn(pattern: RegExp): Record<string, number> {
  const found: Record<string, number> = {};
  for (const file of sourceFiles(electronDir)) {
    const count = fs.readFileSync(file, 'utf8').match(pattern)?.length ?? 0;
    if (count > 0) found[path.relative(electronDir, file).split(path.sep).join('/')] = count;
  }
  return found;
}

describe('the IPC contract', () => {
  it('gives every method and event its own channel', () => {
    const all = [...channels, ...eventChannels];
    expect(new Set(all).size).toBe(all.length);
  });

  it('is the only place handlers are registered', () => {
    expect(countIn(RAW_HANDLER), 'Declare the method in ipc/contract.ts and register it with handleContract').toEqual({});
  });

  it('is the only way events are sent', () => {
    expect(countIn(RAW_SEND), 'Declare the event in ipcEvents and send it with sendEvent').toEqual({});
  });

  it('is the only way the preload calls main', () => {
    const preload = fs.readFileSync(path.join(electronDir, 'preload.ts'), 'utf8');
    // The contract loop itself is the one invoke and sendSync allowed.
    const calls = preload.match(/ipcRenderer\.(?:invoke|sendSync|send)\(/g) ?? [];
    expect(calls, 'preload.ts calls main outside the contract loop').toHaveLength(2);
    const handwritten = [...channels, ...eventChannels].filter(channel => preload.includes(`'${channel}'`));
    expect(handwritten, 'preload.ts names these contract channels by hand').toEqual([]);
    // The event loop's subscription, and the preview's MessagePort hand-off,
    // which carries a port and so cannot be an ordinary event.
    expect(preload.match(/ipcRenderer\.on\(/g) ?? []).toHaveLength(2);
  });
});
