// No platform checks outside electron/platform/.
//
// The host's platform is read in one place, platform/host.ts (HOST, and the
// build's capabilities as HOST_CAPABILITIES). Everything else takes a
// Platform parameter defaulting to HOST, or asks this module, so both
// platforms' behaviour can be tested on either OS. A `process.platform`
// anywhere else is a branch only the machine it runs on exercises; this
// fails on one.

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const electronDir = path.resolve(__dirname, '..');
const CHECK = /process\.platform|\bIS_WINDOWS\b/g;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'platform' && dir === electronDir ? [] : sourceFiles(full);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$|TestFixture\.ts$|\.d\.ts$/.test(entry.name) ? [full] : [];
  });
}

describe('platform checks outside electron/platform/', () => {
  it('are none', () => {
    const counts: Record<string, number> = {};
    for (const file of sourceFiles(electronDir)) {
      const found = fs.readFileSync(file, 'utf8').match(CHECK)?.length ?? 0;
      if (found > 0) counts[path.relative(electronDir, file).split(path.sep).join('/')] = found;
    }
    expect(counts, 'Take a Platform parameter defaulting to HOST (platform/host.ts), or ask the platform module').toEqual({});
  });
});
