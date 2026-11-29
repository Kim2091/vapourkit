import { afterAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs-extra';
import * as path from 'path';

const environment = vi.hoisted(() => ({
  python: process.env.VK_PYPI_PYTHON,
  root: process.env.VK_PYPI_ROOT,
  plugins: process.env.VK_PYPI_PLUGINS,
}));

vi.mock('./constants', async () => {
  const p = await import('path');
  const o = await import('os');
  const root = environment.root ?? p.join(o.tmpdir(), 'vk-pypi-inactive');
  return {
    IS_WINDOWS: process.platform === 'win32',
    VAPOURSYNTH_VERSION: '82',
    PIP_NETWORK_ARGS: ['--retries', '2', '--timeout', '15', '--progress-bar', 'off'],
    PYPI_EXTRA_INDEX_ARGS: ['--extra-index-url', 'https://jaded-encoding-thaumaturgy.github.io/vs-wheels/simple'],
    PATHS: {
      PYTHON: environment.python,
      APP_DATA: root,
      VS: root,
      CONFIG: p.join(root, 'config'),
      SCRIPTS: p.join(root, 'scripts'),
      PLUGINS: environment.plugins,
      PIP_CACHE: p.join(root, 'pip-cache'),
      SITE_PACKAGES: p.dirname(p.dirname(environment.plugins ?? root)),
    },
  };
});
vi.mock('./utils', () => ({ setupVSEnvironment: () => ({ ...process.env }) }));
vi.mock('./logger', () => ({ logger: { model: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('./templateManager', () => ({
  TemplateManager: class {
    async loadTemplates() { return []; }
    async saveTemplate() {}
    async rollbackCreatedTemplate() {}
  },
}));

import { listRepository, installRepositoryPackage, uninstallRepositoryPackage } from './filterRepository';

afterAll(async () => {
  if (environment.root) await fs.remove(path.join(environment.root, 'config'));
});

describe.skipIf(!environment.python)('PyPI real plugin installation', () => {
  it('lists PyPI VapourSynth packages and installs/uninstalls an API 4 wheel', async () => {
    const rows = await listRepository(true);
    const target = rows.find(p => p.id === 'vapoursynth-cas' && p.compatible && !p.installed);
    expect(target, 'PyPI catalog must expose vapoursynth-cas as compatible').toBeDefined();
    const result = await installRepositoryPackage(target!.id);
    expect(result.message).toContain('Installed');
    const afterInstall = await listRepository(false);
    expect(afterInstall.find(p => p.id === target!.id)?.installed).toBe(true);
    await uninstallRepositoryPackage(target!.id);
    const afterUninstall = await listRepository(false);
    expect(afterUninstall.find(p => p.id === target!.id)?.installed).toBe(false);
  }, 180000);
});
