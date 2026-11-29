import { describe, expect, it } from 'vitest';
import {
  RepositoryBlock,
  buildConstraintLines,
  checkCoreCompatibility,
  checkedPyPiPackage,
  evaluatePyPiPackage,
  isManagedPackage,
  isValidPyPiPackageName,
  pypiPackageRecordSchema,
  selectCompatibleWheel,
} from './filterRepositoryPolicy';

const makeRecord = (overrides: Record<string, unknown> = {}) => pypiPackageRecordSchema.parse({
  id: 'vapoursynth-bm3dvk2',
  name: 'vapoursynth-bm3dvk2',
  version: '3.0',
  summary: 'BM3D Vulkan plugin for VapourSynth',
  requiresDist: ['vapoursynth>=80'],
  created: '2025-01-01T00:00:00Z',
  updated: '2026-09-01T00:00:00Z',
  website: 'https://github.com/example/bm3dvk2',
  urls: [
    {
      filename: 'vapoursynth_bm3dvk2-3.0-py3-none-win_amd64.whl',
      url: 'https://files.pythonhosted.org/packages/xx/vapoursynth_bm3dvk2-3.0-py3-none-win_amd64.whl',
      packagetype: 'bdist_wheel',
      size: 1024 * 512,
    },
    {
      filename: 'vapoursynth_bm3dvk2-3.0-py3-none-manylinux_2_28_x86_64.whl',
      url: 'https://files.pythonhosted.org/packages/xx/vapoursynth_bm3dvk2-3.0-py3-none-manylinux_2_28_x86_64.whl',
      packagetype: 'bdist_wheel',
      size: 1024 * 600,
    },
  ],
  ...overrides,
});

const blockOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error as RepositoryBlock;
  }
  throw new Error('expected a RepositoryBlock');
};

describe('PyPI package naming and managed protection', () => {
  it('validates PEP 508 names and rejects pip flag/path injection', () => {
    expect(isValidPyPiPackageName('vapoursynth-akarin')).toBe(true);
    expect(isValidPyPiPackageName('vs_placebo')).toBe(true);
    expect(isValidPyPiPackageName('a')).toBe(true);
    for (const bad of ['', '--index-url=https://evil', '../pkg', 'pkg;rm', 'pkg with spaces', '-flag']) {
      expect(isValidPyPiPackageName(bad)).toBe(false);
    }
  });

  it('protects Vapourkit-managed runtime and inference packages', () => {
    expect(isManagedPackage('VapourSynth')).toBe(true);
    expect(isManagedPackage('vapoursynth_bestsource')).toBe(true);
    expect(isManagedPackage('vapoursynth-mlrt-trt')).toBe(true);
    expect(isManagedPackage('tensorrt-cu13-libs')).toBe(true);
    expect(isManagedPackage('nvidia-cudnn-cu13')).toBe(true);
    expect(isManagedPackage('vsjetpack')).toBe(true);
    expect(isManagedPackage('vapoursynth-bm3dvk2')).toBe(false);
    expect(isManagedPackage('vs-placebo')).toBe(false);
  });
});

describe('PyPI wheel & VapourSynth core compatibility', () => {
  it('selects platform-matching wheels and pure-Python wheels, rejecting sdist-only packages', () => {
    const rec = makeRecord();
    expect(selectCompatibleWheel(rec.urls, 'win32', 'x64')?.filename).toContain('win_amd64');
    expect(selectCompatibleWheel(rec.urls, 'linux', 'x64')?.filename).toContain('manylinux_2_28_x86_64');
    expect(selectCompatibleWheel(rec.urls, 'win32', 'arm64')).toBeNull();
    expect(selectCompatibleWheel(rec.urls, 'darwin', 'arm64')).toBeNull();

    const pure = makeRecord({
      id: 'vs-placebo',
      name: 'vs-placebo',
      urls: [{ filename: 'vs_placebo-2.0.2-py3-none-any.whl', url: 'https://files.pythonhosted.org/x.whl', packagetype: 'bdist_wheel' }],
    });
    expect(selectCompatibleWheel(pure.urls, 'win32', 'x64')?.filename).toContain('none-any');
    expect(selectCompatibleWheel(pure.urls, 'linux', 'x64')?.filename).toContain('none-any');

    const sdistOnly = makeRecord({
      urls: [{ filename: 'foo-1.0.tar.gz', url: 'https://files.pythonhosted.org/foo.tar.gz', packagetype: 'sdist' }],
    });
    expect(blockOf(() => checkedPyPiPackage(sdistOnly, 'win32', 'x64', '82')).blocker).toBe('platform');
  });

  it('checks Requires-Dist vapoursynth floors and ceilings against the pinned core', () => {
    expect(checkCoreCompatibility(['vapoursynth>=80'], '82')).toEqual({ compatible: true });
    expect(checkCoreCompatibility(['VapourSynth>=83'], '82').compatible).toBe(false);
    expect(checkCoreCompatibility(['vapoursynth<82'], '82').compatible).toBe(false);
    expect(checkCoreCompatibility(['vapoursynth>=99; extra == "dev"'], '82')).toEqual({ compatible: true });
    expect(checkCoreCompatibility(['vapoursynth-bestsource>=99'], '82')).toEqual({ compatible: true });
  });

  it('evaluates managed, incompatible, and installed PyPI entries cleanly', () => {
    const managed = makeRecord({ id: 'vapoursynth-bestsource', name: 'vapoursynth-bestsource' });
    const managedEntry = evaluatePyPiPackage(managed, new Set(['vapoursynth-bestsource']), 'win32', 'x64', '82');
    expect(managedEntry.compatible).toBe(false);
    expect(managedEntry.blocker).toBe('managed');
    expect(managedEntry.canUninstall).toBe(false);

    const userPlugin = makeRecord();
    const avail = evaluatePyPiPackage(userPlugin, new Set(), 'win32', 'x64', '82');
    expect(avail.compatible).toBe(true);
    expect(avail.kind).toBe('VSPlugin');
    expect(avail.api).toBe(4);
    expect(avail.canUninstall).toBe(false);

    const installed = evaluatePyPiPackage(userPlugin, new Set(['vapoursynth-bm3dvk2']), 'win32', 'x64', '82');
    expect(installed.installed).toBe(true);
    expect(installed.canUninstall).toBe(true);
  });

  it('builds pip constraints pinning VapourSynth and installed managed packages', () => {
    const lines = buildConstraintLines('82', [
      { name: 'VapourSynth', version: '82' },
      { name: 'vapoursynth_bestsource', version: '23' },
      { name: 'torch', version: '2.9.0+cu130' },
      { name: 'vapoursynth-bm3dvk2', version: '3.0' },
    ]);
    expect(lines).toEqual([
      'vapoursynth==82',
      'vapoursynth-bestsource==23',
      'torch==2.9.0+cu130',
    ]);
  });
});
