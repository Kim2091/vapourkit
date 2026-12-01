import { describe, it, expect } from 'vitest';
import { createApi3UseWatcher, parseApi3PluginUses } from './api3UseWarning';
import type { Api3PluginUse } from './ipc/types';

// As vs_api3_bridge logs it (warnApi3Use).
const line = (namespace: string, name?: string) =>
  `API 3 plugin in use: ${namespace}${name ? ` (${name})` : ''}. It runs through Vapourkit's compatibility bridge and may not work correctly; an API 4 build of the plugin is safer.`;

describe('parseApi3PluginUses', () => {
  it('reads vspipe and Python output, each plugin once', () => {
    const text = [
      'Warning: probe',
      `Warning: ${line('depan', 'DePan')}`,
      line('mv'),
      `Warning: ${line('depan', 'DePan')}`,
    ].join('\n');
    expect(parseApi3PluginUses(text)).toEqual([
      { namespace: 'depan', name: 'DePan' },
      { namespace: 'mv' },
    ]);
  });

  it('keeps a plugin name with parentheses', () => {
    expect(parseApi3PluginUses(line('ftf', 'FixTelecinedFades (old)'))).toEqual([
      { namespace: 'ftf', name: 'FixTelecinedFades (old)' },
    ]);
  });

  it('ignores the core refusing an API 3 plugin', () => {
    expect(parseApi3PluginUses('Warning: Plugin /x/libdepan.so uses API 3, which is no longer supported.')).toEqual([]);
  });
});

describe('createApi3UseWatcher', () => {
  it('reads a line split across chunks, and reports each plugin once', () => {
    const uses: Api3PluginUse[] = [];
    const watcher = createApi3UseWatcher(use => uses.push(use));
    const text = `Warning: ${line('depan', 'DePan')}\n`;
    watcher.push(text.slice(0, 30));
    expect(uses).toEqual([]);
    watcher.push(text.slice(30));
    watcher.push(`Warning: ${line('depan', 'DePan')}\nWarning: ${line('mv')}\n`);
    expect(uses).toEqual([{ namespace: 'depan', name: 'DePan' }, { namespace: 'mv' }]);
  });
});
