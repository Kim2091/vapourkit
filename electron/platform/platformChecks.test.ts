// A ratchet on platform checks outside electron/platform/.
//
// Every `process.platform` or `IS_WINDOWS` outside this folder is a branch
// that only the host it runs on exercises. New code takes a Platform
// parameter (or asks this module) instead, so both platforms' behaviour can
// be tested on either OS. platformChecks.baseline.json records what is left
// per file; this fails when a count goes up or a new file starts checking,
// and also when one goes down, so the baseline is lowered with the change and
// the list can only shrink.
//
// A default parameter (`platform: NodeJS.Platform = process.platform`) counts
// too: it is the right shape, but each one is a place a caller can forget to
// pass the target.

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const electronDir = path.resolve(__dirname, '..');
const baselinePath = path.join(__dirname, 'platformChecks.baseline.json');
const CHECK = /process\.platform|\bIS_WINDOWS\b/g;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'platform' && dir === electronDir ? [] : sourceFiles(full);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$|TestFixture\.ts$|\.d\.ts$/.test(entry.name) ? [full] : [];
  });
}

describe('platform checks outside electron/platform/', () => {
  it('only shrink', () => {
    const counts: Record<string, number> = {};
    for (const file of sourceFiles(electronDir)) {
      const found = fs.readFileSync(file, 'utf8').match(CHECK)?.length ?? 0;
      if (found > 0) counts[path.relative(electronDir, file).split(path.sep).join('/')] = found;
    }
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as Record<string, number>;
    const sorted = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
    expect(sorted(counts), 'Update platformChecks.baseline.json only to lower a count, never to raise one').toEqual(sorted(baseline));
  });
});
