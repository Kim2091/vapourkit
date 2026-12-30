import * as fs from 'fs';
import * as path from 'path';
import TOML from '@iarna/toml';
import { describe, expect, it } from 'vitest';
import {
  LINUX_PLUGIN_FILTERS,
  hasPluginFilterTemplates,
  LINUX_PLUGIN_FILTER_CATALOG_REVISION,
  needsLinuxPluginFilterCatalogSync,
  selectPluginFilterTemplates,
} from './pluginFilterCatalog';

describe('plugin filter catalog policy', () => {
  const sourceFiles = [
    'Crop.vkfilter',
    'QTGMC _New_.vkfilter',
    'Undistort _Pytorch_.vkfilter',
    'Undistort _TensorRT_.vkfilter',
    'Deep Deinterlace.vkfilter',
    'CQTGMC.vkfilter',
    'Custom.vkfilter',
  ];

  it('keeps the complete catalog on Windows', () => {
    expect(selectPluginFilterTemplates(sourceFiles, 'win32')).toEqual(sourceFiles);
  });

  it('only admits verified PyPI-backed templates on Linux', () => {
    expect(selectPluginFilterTemplates(sourceFiles, 'linux')).toEqual([
      'Crop.vkfilter',
      'QTGMC _New_.vkfilter',
      'Undistort _Pytorch_.vkfilter',
      'Undistort _TensorRT_.vkfilter',
      'Deep Deinterlace.vkfilter',
    ]);
  });

  it('does not expose a plugin-filter catalog on unsupported platforms', () => {
    expect(selectPluginFilterTemplates(sourceFiles, 'freebsd')).toEqual([]);
    expect(hasPluginFilterTemplates('freebsd')).toBe(false);
    expect(hasPluginFilterTemplates('darwin')).toBe(true);
    // vs_grain has no Mac build
    expect(selectPluginFilterTemplates(['FGrain.vkfilter', 'RIFE.vkfilter'], 'darwin')).toEqual(['RIFE.vkfilter']);
    expect(hasPluginFilterTemplates('linux')).toBe(true);
  });

  it('keeps the allowlist free of duplicate filenames', () => {
    const names = Object.values(LINUX_PLUGIN_FILTERS).flat();
    expect(new Set(names).size).toBe(names.length);
  });

  it('synchronizes a changed Linux catalog even when the app version is unchanged', () => {
    expect(needsLinuxPluginFilterCatalogSync(undefined, 'linux')).toBe(true);
    expect(needsLinuxPluginFilterCatalogSync(LINUX_PLUGIN_FILTER_CATALOG_REVISION - 1, 'linux')).toBe(true);
    expect(needsLinuxPluginFilterCatalogSync(LINUX_PLUGIN_FILTER_CATALOG_REVISION, 'linux')).toBe(false);
    expect(needsLinuxPluginFilterCatalogSync(undefined, 'win32')).toBe(false);
  });

  it('uses CPU fallbacks for Linux-capable AI templates outside TensorRT', () => {
    const filtersDir = path.join(process.cwd(), 'include', 'plugins', 'plugin_filters');
    const undistort = fs.readFileSync(path.join(filtersDir, 'Undistort _Pytorch_.vkfilter'), 'utf8');
    const deepDeinterlace = fs.readFileSync(path.join(filtersDir, 'Deep Deinterlace.vkfilter'), 'utf8');

    expect(undistort).toContain('backend       = "auto"');
    expect(undistort).toContain('backend = ("cuda" if VK_BACKEND == "tensorrt" else "cpu") if backend == "auto" else backend');
    expect(deepDeinterlace).toContain('device="cuda" if use_cuda else "cpu", fp16=use_cuda');
  });

  it('lets configurable backend filters inherit the global backend or use an explicit override', () => {
    const filtersDir = path.join(process.cwd(), 'include', 'plugins', 'plugin_filters');
    const configurableFilters = [
      'DPIR Denoise_Deblock.vkfilter',
      'RIFE.vkfilter',
      'TemporalFix _AI_.vkfilter',
      'Undistort.vkfilter',
      'Undistort _Pytorch_.vkfilter',
      'Undistort _TensorRT_.vkfilter',
      'Wavelet Color Fix.vkfilter',
      'Wavelet Color Fix from Step.vkfilter',
    ];

    for (const filename of configurableFilters) {
      const filter = fs.readFileSync(path.join(filtersDir, filename), 'utf8');
      expect(filter).toMatch(/backend\s*=\s*"auto"/);
    }

    const dpir = fs.readFileSync(path.join(filtersDir, 'DPIR Denoise_Deblock.vkfilter'), 'utf8');
    const rife = fs.readFileSync(path.join(filtersDir, 'RIFE.vkfilter'), 'utf8');
    expect(dpir).toContain('vk_backend(backend,');
    expect(rife).toContain('vk_backend(backend,');

    const wavelet = fs.readFileSync(path.join(filtersDir, 'Wavelet Color Fix.vkfilter'), 'utf8');
    expect(wavelet).toContain('backend = VK_BACKEND if backend == "auto" else backend');

    // The stage-referencing twin differs from the original in one line, and
    // only that line. If it ever drifts on backend handling it stops being a
    // second version of the same filter and becomes a second filter.
    const fromStep = fs.readFileSync(path.join(filtersDir, 'Wavelet Color Fix from Step.vkfilter'), 'utf8');
    expect(fromStep).toContain('backend = VK_BACKEND if backend == "auto" else backend');
    expect(fromStep).toContain('reference    = {{stage:source_id}}');
    expect(fromStep).toContain('type = "stageSource"');

    const temporalFix = fs.readFileSync(path.join(filtersDir, 'TemporalFix _AI_.vkfilter'), 'utf8');
    expect(temporalFix).toContain('("tensorrt" if VK_BACKEND == "tensorrt" else "cpu")');
  });

  it('passes each Pad edge amount directly to TileTools before later filter stages', () => {
    const filtersDir = path.join(process.cwd(), 'include', 'plugins', 'plugin_filters');
    const padRaw = fs.readFileSync(path.join(filtersDir, 'Pad.vkfilter'), 'utf8');
    const padTemplate = TOML.parse(padRaw) as {
      code: string;
      variables?: Record<string, { default?: unknown }>;
    };
    const rendered = padTemplate.code.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (match, key: string) => {
      const value = padTemplate.variables?.[key]?.default;
      if (typeof value === 'string') return JSON.stringify(value);
      if (typeof value === 'number') return String(value);
      if (typeof value === 'boolean') return value ? 'True' : 'False';
      return match;
    });

    expect(rendered).toContain('left   = 0');
    expect(rendered).toContain('right  = 0');
    expect(rendered).toContain('top    = 0');
    expect(rendered).toContain('bottom = 0');
    expect(rendered).toContain('vs_tiletools.pad(clip, left=left, right=right, top=top, bottom=bottom, mode=mode)');
  });
});
