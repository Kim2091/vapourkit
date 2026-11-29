import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  exec: vi.fn(),
  pipInstall: vi.fn(),
  pipUninstall: vi.fn(),
  pipList: vi.fn(),
  syncApi3Bridge: vi.fn(),
  save: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('child_process', () => ({ execFile: mocks.exec }));
vi.mock('./constants', async () => {
  const p = await import('path');
  const o = await import('os');
  const root = p.join(o.tmpdir(), 'vk-pypi-repo-' + process.pid);
  return {
    IS_WINDOWS: process.platform === 'win32',
    VAPOURSYNTH_VERSION: '82',
    PYPI_EXTRA_INDEX_ARGS: ['--extra-index-url', 'https://jaded-encoding-thaumaturgy.github.io/vs-wheels/simple'],
    PATHS: {
      PYTHON: 'python',
      CONFIG: p.join(root, 'config'),
      SCRIPTS: p.join(root, 'scripts'),
      PLUGINS: p.join(root, 'plugins'),
      SITE_PACKAGES: p.join(root, 'site'),
    },
  };
});
vi.mock('./pip', () => ({
  pipInstall: mocks.pipInstall,
  pipUninstall: mocks.pipUninstall,
  pipList: mocks.pipList,
  throwIfFailed: (outcome: { ok: boolean; output: string }) => {
    if (!outcome.ok) throw new Error(outcome.output || 'pip failed');
    return outcome;
  },
  withPipLock: async <T>(fn: () => Promise<T>) => fn(),
}));
vi.mock('./api3Bridge', () => ({ syncApi3Bridge: mocks.syncApi3Bridge }));
vi.mock('./utils', () => ({ setupVSEnvironment: () => ({}) }));
vi.mock('./logger', () => ({ logger: { model: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('./templateManager', () => ({
  TemplateManager: class {
    async loadTemplates() { return []; }
    saveTemplate = mocks.save;
    rollbackCreatedTemplate = mocks.remove;
  },
}));

const root = path.join(os.tmpdir(), 'vk-pypi-repo-' + process.pid);

function jsonResponse(body: unknown, status = 200, etag?: string): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: etag ? { etag } : {},
  });
}

function makePypiPayload(name: string, version = '1.2.0') {
  const wheelName = `${name.replace(/-/g, '_')}-${version}-py3-none-${process.platform === 'win32' ? 'win_amd64' : 'manylinux_2_28_x86_64'}.whl`;
  return {
    info: {
      name,
      version,
      summary: `${name} plugin for VapourSynth`,
      requires_dist: ['vapoursynth>=80'],
      project_urls: { Repository: `https://github.com/example/${name}` },
    },
    urls: [{
      filename: wheelName,
      url: `https://files.pythonhosted.org/packages/${wheelName}`,
      packagetype: 'bdist_wheel',
      size: 2048 * 1024,
      upload_time_iso_8601: '2026-10-01T00:00:00Z',
    }],
    releases: {
      '1.0.0': [{ upload_time_iso_8601: '2025-05-01T00:00:00Z' }],
      [version]: [{ upload_time_iso_8601: '2026-10-01T00:00:00Z' }],
    },
  };
}

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal('fetch', mocks.fetch);
  await fs.remove(root);

  mocks.pipList.mockReset().mockResolvedValue([
    { name: 'VapourSynth', version: '82' },
    { name: 'vapoursynth-bestsource', version: '23' },
  ]);
  mocks.pipInstall.mockReset().mockResolvedValue({ ok: true, output: '' });
  mocks.pipUninstall.mockReset().mockResolvedValue({ ok: true, output: '' });
  mocks.syncApi3Bridge.mockReset().mockResolvedValue({ wrapped: [], removedStale: [] });
  mocks.save.mockReset().mockResolvedValue(undefined);
  mocks.remove.mockReset().mockResolvedValue(undefined);

  let pluginCalls = 0;
  mocks.exec.mockReset().mockImplementation((_py, _args, _opts, done) => {
    pluginCalls++;
    const payload = pluginCalls === 1
      ? []
      : [{
          identifier: 'com.example.newblur',
          namespace: 'newblur',
          functions: [
            { name: 'Blur', signature: 'clip:vnode;radius:int:opt;', returns: 'clip:vnode;' },
            { name: 'Measure', signature: 'clip:vnode;', returns: 'value:int;' },
          ],
        }];
    done(null, JSON.stringify(payload), '');
  });

  mocks.fetch.mockReset().mockImplementation(async (url: string) => {
    if (url === 'https://pypi.org/simple/') {
      return jsonResponse({ projects: [{ name: 'vapoursynth-newblur' }, { name: 'unrelated-pkg' }] }, 200, '"simple-etag-1"');
    }
    if (url === 'https://jaded-encoding-thaumaturgy.github.io/vs-wheels/simple/') {
      return new Response('<html><body></body></html>', { status: 200 });
    }
    if (url === 'https://pypi.org/pypi/vapoursynth-newblur/json') {
      return jsonResponse(makePypiPayload('vapoursynth-newblur'), 200, '"pkg-etag-1"');
    }
    return new Response(null, { status: 404 });
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await fs.remove(root);
});

describe('PyPI filter repository', () => {
  it('fetches PEP 691 simple index with User-Agent and reuses ETags on refresh', async () => {
    const service = await import('./filterRepository');
    const first = await service.listRepository(true);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      id: 'vapoursynth-newblur',
      version: '1.2.0',
      compatible: true,
      created: '2025-05-01T00:00:00Z',
      updated: '2026-10-01T00:00:00Z',
      api: 4,
    });

    const simpleCall = mocks.fetch.mock.calls.find(c => c[0] === 'https://pypi.org/simple/')!;
    expect(simpleCall[1].headers['User-Agent']).toContain('Vapourkit/');
    expect(simpleCall[1].headers.Accept).toBe('application/vnd.pypi.simple.v1+json');

    // Second refresh sends If-None-Match and honors 304 responses.
    mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url === 'https://pypi.org/simple/') {
        expect(headers['If-None-Match']).toBe('"simple-etag-1"');
        return new Response(null, { status: 304 });
      }
      if (url === 'https://pypi.org/pypi/vapoursynth-newblur/json') {
        expect(headers['If-None-Match']).toBe('"pkg-etag-1"');
        return new Response(null, { status: 304 });
      }
      return new Response(null, { status: 404 });
    });

    const second = await service.listRepository(true);
    expect(second[0].id).toBe('vapoursynth-newblur');
  });

  it('installs via pip with constraints pinning VapourSynth + managed packages and generates single-clip templates', async () => {
    const service = await import('./filterRepository');
    await service.listRepository(true);

    mocks.pipInstall.mockImplementation(async (_pkgs, opts) => {
      const idx = opts.extraArgs.indexOf('--constraint');
      expect(idx).toBeGreaterThanOrEqual(0);
      const constraintText = await fs.readFile(opts.extraArgs[idx + 1], 'utf8');
      expect(constraintText).toContain('vapoursynth==82');
      expect(constraintText).toContain('vapoursynth-bestsource==23');
      return { ok: true, output: '' };
    });

    const res = await service.installRepositoryPackage('vapoursynth-newblur');
    expect(res.message).toContain('Installed vapoursynth-newblur 1.2.0');
    expect(res.message).toContain('1 single-clip filter template');
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({
      name: 'PyPI newblur Blur',
      category: ['PyPI'],
      code: 'clip = core.newblur.Blur(clip)',
    }));
  });

  it('rolls back generated templates if saving fails during install', async () => {
    mocks.save.mockRejectedValue(new Error('disk full'));
    const service = await import('./filterRepository');
    await service.listRepository(true);

    await expect(service.installRepositoryPackage('vapoursynth-newblur')).rejects.toThrow('disk full');
    expect(mocks.remove).toHaveBeenCalledWith('PyPI newblur Blur');
  });

  it('supports exact package lookup and rejects invalid PyPI names', async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === 'https://pypi.org/pypi/vs-custom-filter/json') {
        return jsonResponse(makePypiPayload('vs-custom-filter', '0.4.0'));
      }
      return new Response(null, { status: 404 });
    });
    const service = await import('./filterRepository');
    await expect(service.lookupRepositoryPackage('--bad-flag')).rejects.toThrow('Invalid PyPI package name');
    const found = await service.lookupRepositoryPackage('vs-custom-filter');
    expect(found.id).toBe('vs-custom-filter');
    expect(found.version).toBe('0.4.0');
  });

  it('uninstalls user packages and cleans up recorded templates while blocking managed packages', async () => {
    const service = await import('./filterRepository');
    await service.listRepository(true);
    await service.installRepositoryPackage('vapoursynth-newblur');

    await expect(service.uninstallRepositoryPackage('vapoursynth-bestsource')).rejects.toThrow('managed by Vapourkit');
    const out = await service.uninstallRepositoryPackage('vapoursynth-newblur');
    expect(mocks.pipUninstall).toHaveBeenCalledWith(['vapoursynth-newblur'], expect.any(Object));
    expect(mocks.remove).toHaveBeenCalledWith('PyPI newblur Blur');
    expect(out.message).toContain('Uninstalled vapoursynth-newblur');
  });
});
