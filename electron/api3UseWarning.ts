import type { Api3PluginUse } from './ipc/types';

// Logged by the API 3 bridge (warnApi3Use in native/vs_api3_bridge) the first
// time a script calls a bridged plugin: "Warning: " prefixed through vspipe,
// bare through the preview's Python. Keep in step with the wording there.
const API3_USE = /API 3 plugin in use: (\w+)(?: \((.*?)\))?\. It runs through/g;

/** The bridged plugins a script used, once each, in the order they were first used. */
export function parseApi3PluginUses(text: string): Api3PluginUse[] {
  const uses = new Map<string, Api3PluginUse>();
  for (const match of text.matchAll(API3_USE)) {
    const [, namespace, name] = match;
    if (!uses.has(namespace)) uses.set(namespace, name ? { namespace, name } : { namespace });
  }
  return [...uses.values()];
}

/**
 * Watches a stream of stderr chunks for bridged plugin use. A line can arrive
 * split across chunks, so only complete lines are read.
 */
export function createApi3UseWatcher(onUse: (use: Api3PluginUse) => void): { push(chunk: string): void } {
  const seen = new Set<string>();
  let partial = '';
  return {
    push(chunk: string) {
      const text = partial + chunk;
      const end = text.lastIndexOf('\n');
      // A line with no end yet is bounded, so a stream with no newlines cannot grow it forever.
      partial = (end === -1 ? text : text.slice(end + 1)).slice(-4096);
      if (end === -1) return;
      for (const use of parseApi3PluginUses(text.slice(0, end))) {
        if (seen.has(use.namespace)) continue;
        seen.add(use.namespace);
        onUse(use);
      }
    },
  };
}
