import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { ipcContract } from './contract';

// openReleaseUrl only takes Vapourkit's own release pages. Any other site a
// button links to goes through openExternal, or every click is refused.
describe('links to other sites', () => {
  const packagePage = 'https://pypi.org/project/vsjetpack/';

  it('openExternal takes any web page; openReleaseUrl only Vapourkit releases', () => {
    expect(ipcContract.openExternal.args.safeParse([packagePage]).success).toBe(true);
    expect(ipcContract.openExternal.args.safeParse(['file:///etc/passwd']).success).toBe(false);
    expect(ipcContract.openReleaseUrl.args.safeParse([packagePage]).success).toBe(false);
    expect(ipcContract.openReleaseUrl.args.safeParse(['https://github.com/Kim2091/vapourkit/releases/tag/v2.2.0']).success).toBe(true);
  });

  it('only the update dialog opens release pages', () => {
    const srcDir = path.join(__dirname, '..', '..', 'src');
    const callers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name) && !entry.name.includes('.test.')
          && fs.readFileSync(full, 'utf8').includes('electronAPI.openReleaseUrl(')) {
          callers.push(path.relative(srcDir, full).split(path.sep).join('/'));
        }
      }
    };
    walk(srcDir);
    expect(callers).toEqual(['components/UpdateNotificationModal.tsx']);
  });
});
