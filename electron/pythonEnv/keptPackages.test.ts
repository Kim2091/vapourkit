import * as fs from 'fs-extra';
import * as path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { dir, state } = vi.hoisted(() => {
  const nodePath = require('path') as typeof import('path');
  const nodeOs = require('os') as typeof import('os');
  return { dir: nodePath.join(nodeOs.tmpdir(), `vk-kept-packages-${process.pid}`), state: { keep: false, vendor: 'nvidia' as string | undefined } };
});

vi.mock('../constants', () => ({ PATHS: { SITE_PACKAGES: path.join(dir, 'site-packages'), CONFIG: path.join(dir, 'config') }, VAPOURSYNTH_VERSION: '82' }));
vi.mock('../logger', () => ({ logger: new Proxy({}, { get: () => vi.fn() }) }));
vi.mock('../configManager', () => ({ configManager: { getKeepChangedPackages: () => state.keep, getPluginsGpuVendor: () => state.vendor } }));
vi.mock('./version', () => ({ lockForEnvironment: () => ({ pythonVersion: '3.13', lockFile: path.join(dir, 'lock.txt') }) }));

import { describeChangedPackages, heldVapourSynthVersion, keptPackages, packageVersions } from './keptPackages';

/** Installed packages as pip leaves them: a dist-info folder each. */
async function install(packages: Record<string, string>): Promise<void> {
  await fs.emptyDir(path.join(dir, 'site-packages'));
  for (const [name, version] of Object.entries(packages)) {
    await fs.outputFile(path.join(dir, 'site-packages', `${name}-${version}.dist-info`, 'METADATA'), `Name: ${name}\nVersion: ${version}\n`);
  }
}

const TESTED = { vapoursynth: '82', vsjetpack: '2.2.7', jetpytools: '3.2.0' };

describe('kept packages', () => {
  beforeEach(async () => {
    state.keep = false;
    state.vendor = 'nvidia';
    await fs.outputFile(path.join(dir, 'lock.txt'), 'vapoursynth==82\nvsjetpack==2.2.7\njetpytools==3.2.0\nvsscale==1.0\n');
    await fs.outputJson(path.join(dir, 'config', 'installed-components.json'), { schema: 1, packageVersions: TESTED });
    await install({ ...TESTED, vsjetpack: '3.0.0' });
  });
  afterAll(() => fs.remove(dir));

  it('keeps nothing while the setting is off, and says what the next start puts back', async () => {
    expect(await keptPackages()).toEqual(new Set());
    expect(await packageVersions()).toEqual({ keep: false, changed: [{ name: 'vsjetpack', installed: '3.0.0', tested: '2.2.7' }] });
  });

  it('keeps what the user changed while it is on; a missing package is not theirs', async () => {
    state.keep = true;
    expect(await keptPackages()).toEqual(new Set(['vsjetpack']));
    const { changed } = await packageVersions();
    expect(describeChangedPackages(changed)).toBe('vsjetpack 3.0.0 (tested: 2.2.7)');
  });

  it('does not list a version an app update left behind as kept', async () => {
    state.keep = true;
    await fs.outputFile(path.join(dir, 'lock.txt'), 'vapoursynth==82\nvsjetpack==2.2.7\njetpytools==3.3.0\n');
    expect((await packageVersions()).changed.map(change => change.name)).toEqual(['vsjetpack']);
  });

  it('holds a newer VapourSynth only while it is on', async () => {
    await install({ ...TESTED, vapoursynth: '83' });
    expect(await heldVapourSynthVersion()).toBe('82');
    state.keep = true;
    expect(await heldVapourSynthVersion()).toBe('83');
  });

  it('has nothing to say before the plugin packages are installed', async () => {
    state.keep = true;
    state.vendor = undefined;
    expect(await keptPackages()).toEqual(new Set());
    expect(await packageVersions()).toEqual({ keep: true, changed: [] });
  });
});
