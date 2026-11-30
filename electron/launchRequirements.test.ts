import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', async () => {
  const p = await import('path');
  const o = await import('os');
  const root = p.join(o.tmpdir(), `vk-launchreq-test-${process.pid}`);
  return {
    app: {
      isPackaged: false,
      getAppPath: () => root,
      getPath: () => root,
    },
  };
});

vi.mock('./logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { getPypiPackages } from './vendorPackages';
import { evaluatePythonVersionMarker, parseRequirement, pythonVersionFromSitePackages, readInstalledProjects, unmetRequirements } from './launchRequirements';
import { ONNXRUNTIME_PIP_SPECS } from './onnxruntimePin';

describe('launch requirements', () => {
  it('parses the spec shapes the package list uses', () => {
    expect(parseRequirement('vsjetpack[full,nvidia]')).toEqual({ spec: 'vsjetpack[full,nvidia]', project: 'vsjetpack' });
    expect(parseRequirement('vs_undistort>=2.3.1')).toMatchObject({ project: 'vs-undistort', minVersion: '2.3.1' });
    expect(parseRequirement('vsview[full]>=0.3')).toMatchObject({ project: 'vsview', minVersion: '0.3' });
    expect(parseRequirement('vapoursynth==79')).toMatchObject({ project: 'vapoursynth', exactVersion: '79' });
  });

  it('parses every spec getPypiPackages returns, for every vendor', () => {
    for (const vendor of ['nvidia', 'amd', 'intel', 'unknown'] as const) {
      for (const spec of getPypiPackages(vendor)) {
        expect(parseRequirement(spec).project, spec).toMatch(/^[a-z0-9][a-z0-9-]*$/);
      }
    }
  });

  it('asks for what a 2.0.0 environment lacks: timecube, and undistort past 2.2.0', () => {
    const installed = new Map([['vsjetpack', '1.4.0'], ['vs-undistort', '2.2.0']]);
    expect(unmetRequirements(installed, ['vsjetpack[full,nvidia]', 'vapoursynth-timecube', 'vs_undistort>=2.3.1']).map(r => r.project))
      .toEqual(['vapoursynth-timecube', 'vs-undistort']);
  });

  it('is satisfied at and above a floor, and only at a pin', () => {
    const installed = new Map([['vs-undistort', '2.3.1'], ['vapoursynth', '79']]);
    expect(unmetRequirements(installed, ['vs_undistort>=2.3.1', 'vapoursynth==79'])).toEqual([]);
    installed.set('vs-undistort', '2.4.0');
    installed.set('vapoursynth', '80');
    expect(unmetRequirements(installed, ['vs_undistort>=2.3.1', 'vapoursynth==79']).map(r => r.project)).toEqual(['vapoursynth']);
  });

  it('treats a .dev floor as its release, so a dev build satisfies it', () => {
    expect(unmetRequirements(new Map([['vs-tiletools', '1.0.0.dev3']]), ['vs_tiletools>=1.0.0.dev0'])).toEqual([]);
  });

  it('parses a python_version marker apart from the version clause', () => {
    expect(parseRequirement('onnxruntime==1.24.1; python_version >= "3.14"')).toEqual({
      spec: 'onnxruntime==1.24.1; python_version >= "3.14"',
      project: 'onnxruntime',
      exactVersion: '1.24.1',
      marker: 'python_version >= "3.14"',
    });
  });

  it('evaluates python_version markers, and gives up on anything else', () => {
    expect(evaluatePythonVersionMarker('python_version < "3.14"', '3.13')).toBe(true);
    expect(evaluatePythonVersionMarker('python_version < "3.14"', '3.14')).toBe(false);
    expect(evaluatePythonVersionMarker('python_version >= "3.14"', '3.14.0')).toBe(true);
    expect(evaluatePythonVersionMarker("python_version >= '3.12' and python_version != '3.13'", '3.13')).toBe(false);
    expect(evaluatePythonVersionMarker('sys_platform == "linux"', '3.13')).toBeNull();
    expect(evaluatePythonVersionMarker('python_version < "3.14"', undefined)).toBeNull();
  });

  it('only checks the onnxruntime pin whose marker holds for the environment', () => {
    const on314 = new Map([['onnxruntime', '1.24.1']]);
    expect(unmetRequirements(on314, ONNXRUNTIME_PIP_SPECS, '3.14')).toEqual([]);
    const on313 = new Map([['onnxruntime', '1.23.2']]);
    expect(unmetRequirements(on313, ONNXRUNTIME_PIP_SPECS, '3.13')).toEqual([]);
    expect(unmetRequirements(new Map([['onnxruntime', '1.24.1']]), ONNXRUNTIME_PIP_SPECS, '3.13').map(r => r.spec))
      .toEqual(['onnxruntime==1.23.2; python_version < "3.14"']);
    // Without a known Python, marker specs are left alone rather than retried every launch.
    expect(unmetRequirements(new Map(), ONNXRUNTIME_PIP_SPECS, undefined)).toEqual([]);
  });

  it('reads the Python version from a venv site-packages path', () => {
    expect(pythonVersionFromSitePackages('/home/u/.config/vk/data/vapoursynth-portable/lib/python3.14/site-packages')).toBe('3.14');
    expect(pythonVersionFromSitePackages('C:\\vk\\data\\vapoursynth-portable\\Lib\\site-packages')).toBeUndefined();
  });

  it('moves an install past a < cap back under it', () => {
    expect(parseRequirement('vsjetpack[full,nvidia]<3')).toMatchObject({ project: 'vsjetpack', belowVersion: '3' });
    expect(parseRequirement('foo>=1,<2')).toMatchObject({ minVersion: '1', belowVersion: '2' });
    expect(parseRequirement('foo<=2')).not.toHaveProperty('belowVersion');
    expect(unmetRequirements(new Map([['vsjetpack', '3.0.0']]), ['vsjetpack[full,nvidia]<3']).map(r => r.project)).toEqual(['vsjetpack']);
    expect(unmetRequirements(new Map([['vsjetpack', '2.2.7']]), ['vsjetpack[full,nvidia]<3'])).toEqual([]);
    expect(unmetRequirements(new Map([['foo', '0.9']]), ['foo>=1,<2']).map(r => r.project)).toEqual(['foo']);
  });

  it('leaves an unparseable version alone rather than reinstalling every launch', () => {
    expect(unmetRequirements(new Map([['vs-undistort', 'weird']]), ['vs_undistort>=2.3.1'])).toEqual([]);
  });

  it('reads projects and versions from dist-info names', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-launchreq-'));
    try {
      for (const name of ['vs_undistort-2.3.1.dist-info', 'vapoursynth_timecube-5.0.dist-info', 'vs_undistort']) {
        fs.mkdirSync(path.join(dir, name));
      }
      const installed = await readInstalledProjects(dir);
      expect(installed.get('vs-undistort')).toBe('2.3.1');
      expect(installed.get('vapoursynth-timecube')).toBe('5.0');
      expect(installed.size).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
