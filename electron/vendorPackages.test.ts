import { describe, it, expect, vi } from 'vitest';

// vendorPackages transitively imports constants.ts (directly and through the
// provider registry), which reads app paths at module scope.
vi.mock('electron', async () => {
  const p = await import('path');
  const o = await import('os');
  const root = p.join(o.tmpdir(), `vk-vendorpkg-test-${process.pid}`);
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

import { PYPI_EXTRA_INDEX_ARGS, VAPOURSYNTH_PIP_SPEC } from './constants';
import type { GpuVendor } from './gpuDetection';
import { ONNXRUNTIME_PIP_SPECS } from './onnxruntimePin';
import { evaluatePythonVersionMarker, parseRequirement } from './launchRequirements';
import {
  computeVendorPurge,
  evaluateInstallState,
  getBackendPipPackages,
  getBackendsForVendor,
  getCheckPackageNames,
  getPypiPackages,
  getTorchInstall,
  getNoDepsPackages,
  getPluginInstallSteps,
  UNINSTALL_PACKAGE_NAMES,
} from './vendorPackages';

const NON_NVIDIA: GpuVendor[] = ['amd', 'intel', 'unknown'];

describe('getBackendsForVendor', () => {
  it('gives Windows NVIDIA TensorRT, DirectML, and NCNN', () => {
    expect(getBackendsForVendor('nvidia', 'win32')).toEqual(['tensorrt', 'directml', 'ncnn']);
  });

  it('gives Windows AMD DirectML and NCNN, without MIGraphX (Linux-only since #20)', () => {
    expect(getBackendsForVendor('amd', 'win32')).toEqual(['directml', 'ncnn']);
  });

  it.each(['intel', 'unknown'] as GpuVendor[])('gives Windows %s DirectML and NCNN', (vendor) => {
    expect(getBackendsForVendor(vendor, 'win32')).toEqual(['directml', 'ncnn']);
  });

  it('defaults Linux NVIDIA to TensorRT (NCNN as option), and everything else to NCNN, with MIGraphX on AMD as an option', () => {
    expect(getBackendsForVendor('nvidia', 'linux')).toEqual(['tensorrt', 'ncnn']);
    expect(getBackendsForVendor('amd', 'linux')).toEqual(['ncnn', 'migraphx']);
    for (const vendor of ['intel', 'unknown'] as GpuVendor[]) {
      expect(getBackendsForVendor(vendor, 'linux')).toEqual(['ncnn']);
    }
  });

  it('gives Macs CoreML without the NCNN plugin that crashes it, and only packages with a Mac build', () => {
    expect(getBackendsForVendor('apple', 'darwin')).toEqual(['coreml']);
    const all = getPluginInstallSteps('apple', 'darwin').flatMap(step => step.packages);
    expect(all.filter(name => /ncnn|\[[^\]]*vulkan/.test(name))).toEqual([]);
    const packages = getPypiPackages('apple', 'darwin');
    for (const missing of ['vs_grain', 'vapoursynth-timecube', 'vapoursynth-wnnm']) expect(packages).not.toContain(missing);
  });

  it('does not treat unsupported platforms as Linux', () => {
    expect(getBackendsForVendor('nvidia', 'freebsd')).toEqual([]);
    expect(getBackendsForVendor('amd', 'freebsd')).toEqual([]);
  });

  it('uses the current platform when none is supplied', () => {
    for (const vendor of ['nvidia', ...NON_NVIDIA] as GpuVendor[]) {
      expect(getBackendsForVendor(vendor)).toEqual(getBackendsForVendor(vendor, process.platform));
    }
  });
});

describe('getBackendPipPackages', () => {
  it('includes the mlrt-ort pin for every Windows vendor', () => {
    for (const vendor of ['nvidia', ...NON_NVIDIA] as GpuVendor[]) {
      expect(getBackendPipPackages(vendor, 'win32').some(spec => /^vapoursynth-mlrt-ort==/.test(spec))).toBe(true);
    }
  });

  it('includes the mlrt-trt pin only on Windows NVIDIA', () => {
    const nvidia = getBackendPipPackages('nvidia', 'win32');
    expect(nvidia.some(spec => spec.startsWith('vapoursynth-mlrt-trt=='))).toBe(true);
    expect(nvidia).toContain('tensorrt-cu13');
    for (const vendor of NON_NVIDIA) {
      expect(getBackendPipPackages(vendor, 'win32').some(spec => spec.startsWith('vapoursynth-mlrt-trt'))).toBe(false);
      expect(getBackendPipPackages(vendor, 'win32')).not.toContain('tensorrt-cu13');
    }
  });

  it('asks pip for MIGraphX on Linux AMD only; Windows gets it from the GitHub release', () => {
    expect(getBackendPipPackages('amd', 'win32').some(spec => spec.startsWith('vapoursynth-mlrt-migx'))).toBe(false);
    expect(getBackendPipPackages('amd', 'linux').some(spec => spec.startsWith('vapoursynth-mlrt-migx==')))
      .toBe(process.arch === 'x64');
    for (const vendor of ['nvidia', 'intel', 'unknown'] as GpuVendor[]) {
      expect(getBackendPipPackages(vendor, 'linux').some(spec => spec.startsWith('vapoursynth-mlrt-migx'))).toBe(false);
    }
  });

  it('includes the NCNN wheel on every supported platform', () => {
    for (const vendor of ['nvidia', ...NON_NVIDIA] as GpuVendor[]) {
      expect(getBackendPipPackages(vendor, 'win32')).toContain('vapoursynth-mlrt-ncnn==17.1.1');
      expect(getBackendPipPackages(vendor, 'linux')).toContain('vapoursynth-mlrt-ncnn==17.1.1');
    }
  });
});

describe('getPypiPackages', () => {
  it('installs the NVIDIA vsjetpack extras and the CUDA-only extras on NVIDIA', () => {
    const packages = getPypiPackages('nvidia', 'win32');
    expect(packages).toContain('vsjetpack[full,nvidia]<3');
    expect(packages).toContain('vs_colorfix[tensorrt]');
    expect(packages).toContain('vapoursynth-nlm-cuda');
  });

  it('installs the AMD vsjetpack extras and no TensorRT/CUDA entries on AMD', () => {
    const packages = getPypiPackages('amd');
    expect(packages).toContain('vsjetpack[full,amd]<3');
    expect(packages).toContain('vs_colorfix');
    expect(packages).not.toContain('vs_colorfix[tensorrt]');
    expect(packages).not.toContain('vapoursynth-nlm-cuda');
    expect(packages.some(spec => /tensorrt|cuda|nvidia/i.test(spec))).toBe(false);
  });

  it.each<GpuVendor>(['intel', 'unknown'])('uses the vendor-neutral vsjetpack extras on %s', (vendor) => {
    const packages = getPypiPackages(vendor);
    expect(packages).toContain('vsjetpack[full,cl,vulkan]<3');
    expect(packages).toContain('vs_colorfix');
    expect(packages).not.toContain('vapoursynth-nlm-cuda');
  });

  it('keeps the vendor-neutral packages for every vendor', () => {
    for (const vendor of ['nvidia', ...NON_NVIDIA] as GpuVendor[]) {
      const packages = getPypiPackages(vendor);
      // Pinned, never bare: an unpinned name here would let the plugin
      // install pull the core forward past the version the filters are
      // verified against.
      expect(packages).toContain(VAPOURSYNTH_PIP_SPEC);
      expect(packages).not.toContain('vapoursynth');
      expect(packages).toContain('vs_temporalfix');
      expect(packages).toContain('vs_grain');
      expect(packages).toContain('vapoursynth-mvtools');
      expect(packages).toContain('positional-encodings');
      expect(packages).toContain('einops');
      expect(packages).toContain('timm');
      // Backend wheels come from the providers, never from this list
      expect(packages.some(spec => spec.startsWith('vapoursynth-mlrt'))).toBe(false);
    }
  });

  // Floored, not bare: 2.2.0 cannot build an Undistort TensorRT engine on a
  // 50-series GPU, so an install sitting on it has to be moved forward.
  it('installs vs_undistort with its TensorRT dependencies only on NVIDIA', () => {
    expect(getPypiPackages('nvidia')).toContain('vs_undistort>=2.3.1');
    expect(getNoDepsPackages('nvidia')).toEqual([]);
    for (const vendor of NON_NVIDIA) {
      expect(getPypiPackages(vendor).some(spec => spec.startsWith('vs_undistort'))).toBe(false);
      expect(getNoDepsPackages(vendor)).toEqual(['vs_undistort>=2.3.1']);
    }
  });
});

describe('getTorchInstall', () => {
  it('uses the CUDA wheel index on NVIDIA', () => {
    const install = getTorchInstall('nvidia');
    expect(install.packages).toEqual(['torch', 'torchvision']);
    expect(install.extraArgs).toEqual(['--index-url', 'https://download.pytorch.org/whl/cu130']);
  });

  it.each(NON_NVIDIA)('uses the default PyPI index (CPU wheels) on Windows %s', (vendor) => {
    const install = getTorchInstall(vendor, 'win32');
    expect(install.packages).toEqual(['torch', 'torchvision']);
    expect(install.extraArgs).toEqual([]);
  });

  // Plain PyPI torch on Linux is the CUDA build, with ~2 GB of nvidia-* wheels
  it.each(NON_NVIDIA)('uses the CPU wheel index on Linux %s', (vendor) => {
    expect(getTorchInstall(vendor, 'linux').extraArgs)
      .toEqual(['--index-url', 'https://download.pytorch.org/whl/cpu']);
  });

  it('uses the CUDA wheel index on Linux NVIDIA too', () => {
    expect(getTorchInstall('nvidia', 'linux').extraArgs)
      .toEqual(['--index-url', 'https://download.pytorch.org/whl/cu130']);
  });
});

describe('getPluginInstallSteps', () => {
  it.each(['win32', 'linux'] as const)('on %s NVIDIA: torch, then the ecosystem with the backends, no --no-deps step', (platform) => {
    const steps = getPluginInstallSteps('nvidia', platform);
    expect(steps.map(s => s.id)).toEqual(['torch', 'ecosystem']);
    expect(steps[0]).toEqual({ id: 'torch', packages: ['torch', 'torchvision'], args: getTorchInstall('nvidia', platform).extraArgs });
    expect(steps[1].packages).toEqual([...getPypiPackages('nvidia', platform), ...getBackendPipPackages('nvidia', platform)]);
    expect(steps[1].args).toEqual(['--upgrade', ...PYPI_EXTRA_INDEX_ARGS]);
  });

  it.each(NON_NVIDIA)('on %s ends with the --no-deps step', (vendor) => {
    const steps = getPluginInstallSteps(vendor, 'linux');
    expect(steps.map(s => s.id)).toEqual(['torch', 'ecosystem', 'no-deps']);
    expect(steps[2]).toEqual({ id: 'no-deps', packages: getNoDepsPackages(vendor), args: ['--upgrade', '--no-deps', ...PYPI_EXTRA_INDEX_ARGS] });
  });
});

describe('getCheckPackageNames', () => {
  it('requires all Windows NVIDIA backend wheels', () => {
    const names = getCheckPackageNames('nvidia', 'win32');
    expect(names).toContain('vapoursynth-mlrt-trt');
    expect(names).toContain('vapoursynth-mlrt-ort');
    expect(names).toContain('vapoursynth');
    expect(names).toContain('torch');
  });

  it.each(NON_NVIDIA)('requires the Windows ORT wheel, but not TensorRT, on %s', (vendor) => {
    const names = getCheckPackageNames(vendor, 'win32');
    expect(names).toContain('vapoursynth-mlrt-ort');
    expect(names).not.toContain('vapoursynth-mlrt-trt');
  });

  it.each([...NON_NVIDIA, 'nvidia'] as GpuVendor[])('names every package the %s install asks pip for, once', (vendor) => {
    const names = getCheckPackageNames(vendor, 'win32');
    expect(new Set(names).size).toBe(names.length);
    for (const name of ['vapoursynth', 'torch', 'vsjetpack', 'vsview', 'vs-temporalfix', 'vs-undistort',
      'vs-colorfix', 'vs-grain', 'vs-tiletools', 'vapoursynth-mvtools', 'vapoursynth-timecube', 'timm']) {
      expect(names).toContain(name);
    }
    expect(names.includes('vapoursynth-nlm-cuda')).toBe(vendor === 'nvidia');
  });

  it('returns PEP 503-normalized names', () => {
    for (const name of getCheckPackageNames('nvidia', 'win32')) {
      expect(name).toBe(name.toLowerCase());
      expect(name).not.toContain('_');
      expect(name).not.toMatch(/[[=<>]/);
    }
  });
});

describe('UNINSTALL_PACKAGE_NAMES', () => {
  it('lists vendor-neutral dist names only (no extras, no pins)', () => {
    expect(UNINSTALL_PACKAGE_NAMES).toContain('torch');
    expect(UNINSTALL_PACKAGE_NAMES).toContain('vsjetpack');
    for (const name of UNINSTALL_PACKAGE_NAMES) {
      expect(name).not.toMatch(/[[=<>]/);
    }
  });
});

describe('evaluateInstallState', () => {
  it('reports not installed when packages are missing', () => {
    expect(evaluateInstallState('nvidia', 'nvidia', ['vsjetpack'])).toEqual({
      installed: false,
      reason: 'missing-packages',
    });
  });

  it('reports a vendor mismatch when the installed set targets another vendor', () => {
    expect(evaluateInstallState('nvidia', 'amd', [])).toEqual({
      installed: false,
      reason: 'vendor-mismatch',
    });
    expect(evaluateInstallState('amd', 'nvidia', [])).toEqual({
      installed: false,
      reason: 'vendor-mismatch',
    });
  });

  it('backfills NVIDIA for installs predating vendor tracking', () => {
    expect(evaluateInstallState('nvidia', undefined, [])).toEqual({
      installed: true,
      backfillVendor: 'nvidia',
      reason: 'ok',
    });
  });

  it.each(NON_NVIDIA)('reports legacy installs on %s as not installed (no backfill)', (vendor) => {
    const state = evaluateInstallState(vendor, undefined, []);
    expect(state.installed).toBe(false);
    expect(state.reason).toBe('legacy-non-nvidia');
    expect(state.backfillVendor).toBeUndefined();
  });

  it('reports a matching, complete install as installed', () => {
    for (const vendor of ['nvidia', ...NON_NVIDIA] as GpuVendor[]) {
      expect(evaluateInstallState(vendor, vendor, [])).toEqual({ installed: true, reason: 'ok' });
    }
  });

  it('prefers the missing-packages reason over a vendor mismatch', () => {
    expect(evaluateInstallState('amd', 'nvidia', ['vsjetpack']).reason).toBe('missing-packages');
  });
});

describe('computeVendorPurge', () => {
  const cudaStack = [
    { name: 'tensorrt', version: '10.13.0' },
    { name: 'tensorrt-cu13', version: '10.13.0' },
    { name: 'tensorrt-rtx-cu13', version: '10.13.0' },
    { name: 'nvidia-cudnn-cu13', version: '9.8.0' },
    { name: 'vapoursynth-mlrt-trt', version: '16.1' },
    { name: 'vapoursynth-mlrt-ort-cuda', version: '16.1' },
    { name: 'vapoursynth-mlrt-ort', version: '16.1' },
    { name: 'vapoursynth-nlm-cuda', version: '1.0' },
    { name: 'vapoursynth', version: '79' },
  ];

  it('purges the CUDA/TensorRT stack on AMD but never the plain ORT wheel', () => {
    const purge = computeVendorPurge('amd', cudaStack);
    expect(purge).toContain('tensorrt-cu13');
    expect(purge).toContain('tensorrt-rtx-cu13');
    expect(purge).toContain('nvidia-cudnn-cu13');
    expect(purge).toContain('vapoursynth-mlrt-trt');
    expect(purge).toContain('vapoursynth-mlrt-ort-cuda');
    expect(purge).toContain('vapoursynth-nlm-cuda');
    expect(purge).not.toContain('vapoursynth-mlrt-ort');
    expect(purge).not.toContain('vapoursynth');
  });

  it('keeps the CUDA stack on NVIDIA', () => {
    expect(computeVendorPurge('nvidia', cudaStack)).toEqual([]);
  });

  it('purges the HIP plugins off AMD (including the hiprtc variant)', () => {
    const hipStack = [
      { name: 'vapoursynth-bm3dhip', version: '1.0' },
      { name: 'vapoursynth-dfttest2-hip', version: '1.0' },
      { name: 'vapoursynth-dfttest2-hiprtc', version: '1.0' },
      { name: 'vapoursynth-mlrt-migx', version: '16.1' },
    ];
    const purge = computeVendorPurge('nvidia', hipStack);
    expect(purge).toEqual([
      'vapoursynth-bm3dhip',
      'vapoursynth-dfttest2-hip',
      'vapoursynth-dfttest2-hiprtc',
      'vapoursynth-mlrt-migx',
    ]);
    expect(computeVendorPurge('amd', hipStack)).toEqual([]);
  });

  it('normalizes installed names before matching', () => {
    expect(computeVendorPurge('amd', [{ name: 'NVIDIA_cuDNN_cu13', version: '9.8.0' }]))
      .toEqual(['nvidia-cudnn-cu13']);
  });

  it('purges a CUDA torch on a non-NVIDIA machine', () => {
    const purge = computeVendorPurge('amd', [
      { name: 'torch', version: '2.9.0+cu130' },
      { name: 'torchvision', version: '0.24.0+cu130' },
    ]);
    expect(purge).toContain('torch');
    expect(purge).toContain('torchvision');
  });

  it('purges a CPU torch on an NVIDIA machine', () => {
    const purge = computeVendorPurge('nvidia', [
      { name: 'torch', version: '2.9.0' },
      { name: 'torchvision', version: '0.24.0' },
    ], 'win32');
    expect(purge).toEqual(['torch', 'torchvision']);
  });

  it('leaves a matching torch flavor alone in both directions', () => {
    expect(computeVendorPurge('nvidia', [{ name: 'torch', version: '2.9.0+cu130' }], 'win32')).toEqual([]);
    expect(computeVendorPurge('amd', [{ name: 'torch', version: '2.9.0' }], 'win32')).toEqual([]);
  });

  it('treats an untagged torch as the CUDA build on Linux', () => {
    // What plain PyPI installed for a Linux AMD user, with triton beside it
    expect(computeVendorPurge('amd', [
      { name: 'torch', version: '2.14.1' },
      { name: 'torchvision', version: '0.29.1' },
      { name: 'triton', version: '3.8.0' },
    ], 'linux')).toEqual(['triton', 'torch', 'torchvision']);
    expect(computeVendorPurge('amd', [{ name: 'torch', version: '2.14.1+cpu' }], 'linux')).toEqual([]);
    expect(computeVendorPurge('nvidia', [{ name: 'torch', version: '2.14.1+cpu' }], 'linux')).toEqual(['torch', 'torchvision']);
  });

  it("purges vs_undistort's CUDA bindings off NVIDIA", () => {
    expect(computeVendorPurge('amd', [
      { name: 'cuda-python', version: '13.0.0' },
      { name: 'cuda-bindings', version: '13.0.0' },
      { name: 'vs-undistort', version: '2.3.1' },
    ], 'win32')).toEqual(['cuda-python', 'cuda-bindings']);
  });

  it('returns nothing for an empty environment', () => {
    expect(computeVendorPurge('unknown', [])).toEqual([]);
  });

  it('never lists the same package twice', () => {
    const purge = computeVendorPurge('intel', [
      { name: 'torch', version: '2.9.0+cu130' },
      { name: 'torchvision', version: '0.24.0+cu130' },
      { name: 'tensorrt-cu13', version: '10.13.0' },
    ]);
    expect(new Set(purge).size).toBe(purge.length);
  });
});

it('reconciles the pinned CPU reference runtime for NVIDIA installations', () => {
  for (const spec of ONNXRUNTIME_PIP_SPECS) {
    expect(getPypiPackages('nvidia')).toContain(spec);
    expect(getPypiPackages('amd')).not.toContain(spec);
  }
});

it('pins an onnxruntime with wheels for every supported Python, exactly one per version', () => {
  for (const python of ['3.12', '3.13', '3.14']) {
    const applicable = ONNXRUNTIME_PIP_SPECS.filter(spec =>
      evaluatePythonVersionMarker(parseRequirement(spec).marker ?? '', python) === true);
    expect(applicable, python).toHaveLength(1);
  }
  // 1.23.2 has no cp314 wheels; 1.24.1 is the first release that does.
  expect(ONNXRUNTIME_PIP_SPECS).toContain('onnxruntime==1.24.1; python_version >= "3.14"');
});

it('caps vsjetpack below 3.0 for every vendor', () => {
  for (const vendor of ['nvidia', 'amd', 'intel', 'unknown'] as const) {
    expect(getPypiPackages(vendor).filter(spec => spec.startsWith('vsjetpack[')).every(spec => spec.endsWith('<3'))).toBe(true);
  }
});

it('leaves the API 3-only wnnm and nlm-cuda wheels out on Linux only', () => {
  expect(getPypiPackages('nvidia', 'linux')).not.toContain('vapoursynth-wnnm');
  expect(getPypiPackages('nvidia', 'linux')).not.toContain('vapoursynth-nlm-cuda');
  expect(getPypiPackages('nvidia', 'win32')).toContain('vapoursynth-wnnm');
  expect(getPypiPackages('nvidia', 'win32')).toContain('vapoursynth-nlm-cuda');
});
