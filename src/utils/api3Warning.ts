import type { Api3PluginUse } from '../electron.d';
import { notify } from './notifications';

// Once per plugin for the whole app session: the preview reopens on every edit
// and a queue runs the same chain many times, and the point is made the first time.
const warned = new Set<string>();

/** The warning for bridged plugins not yet warned about, or null when there are none. */
export function api3WarningFor(uses: readonly Api3PluginUse[] | undefined): { title: string; message: string } | null {
  const fresh = (uses ?? []).filter(use => !warned.has(use.namespace));
  if (fresh.length === 0) return null;
  for (const use of fresh) warned.add(use.namespace);
  const names = fresh.map(use => (use.name ? `${use.name} (${use.namespace})` : use.namespace)).join(', ');
  const one = fresh.length === 1;
  return {
    title: one ? 'API 3 plugin in use' : 'API 3 plugins in use',
    message: `${names} ${one ? 'is an API 3 plugin' : 'are API 3 plugins'}, which Vapourkit runs through a compatibility bridge. `
      + `${one ? 'It' : 'They'} may not work correctly. If the output looks wrong, look for an API 4 build.`,
  };
}

export function warnApi3Plugins(uses: readonly Api3PluginUse[] | undefined): void {
  const warning = api3WarningFor(uses);
  if (warning) notify.warning(warning.title, warning.message);
}

/** For tests. */
export function resetApi3Warnings(): void {
  warned.clear();
}
