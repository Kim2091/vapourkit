import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  pipInstall: vi.fn(),
  lockForEnvironment: vi.fn(),
  applyPluginCompatibilityFixes: vi.fn(),
  readInstalledProjects: vi.fn(),
  torchClosure: vi.fn(),
  constraints: [] as string[],
}));

vi.mock('./constants', () => ({
  VS_MLRT_VERSION: '17.1.1',
  PYPI_EXTRA_INDEX_ARGS: ['--extra-index-url', 'https://example.invalid/simple'],
  PATHS: { SITE_PACKAGES: '/env/site-packages' },
}));
vi.mock('./pip', () => ({
  pipInstall: mocks.pipInstall,
  throwIfFailed: (outcome: { ok: boolean; output: string }) => {
    if (!outcome.ok) throw new Error(outcome.output || 'pip failed');
    return outcome;
  },
  withPipLock: <T>(fn: () => Promise<T>) => fn(),
}));
vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('./legacyCleanup', () => ({ applyPluginCompatibilityFixes: mocks.applyPluginCompatibilityFixes }));
vi.mock('./configManager', () => ({
  configManager: { getPluginsGpuVendor: () => 'nvidia', getGpuVendor: () => 'nvidia' },
}));
vi.mock('./providers/registry', () => ({
  getProvider: () => ({ pipPackages: () => ['vapoursynth-mlrt-trt==17.1.1', 'tensorrt-cu13', 'onnxslim'] }),
}));
vi.mock('./pythonEnv/version', () => ({ lockForEnvironment: mocks.lockForEnvironment }));
vi.mock('./launchRequirements', () => ({ readInstalledProjects: mocks.readInstalledProjects }));
vi.mock('./lockReconcile', async (importOriginal) => ({
  ...await importOriginal<typeof import('./lockReconcile')>(),
  torchClosure: mocks.torchClosure,
}));
vi.mock('./vendorPackages', () => ({
  getTorchInstall: () => ({ packages: ['torch', 'torchvision'], extraArgs: ['--index-url', 'https://torch.invalid/cu130'] }),
}));
vi.mock('./ipc/send', () => ({ sendEvent: vi.fn() }));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { VsMlrtManager, vsMlrtConstraints, vsMlrtInstallArgs, vsMlrtNeedsNotification } from './vsMlrtManager';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-vsmlrt-test-'));
afterAll(() => fs.rmSync(work, { recursive: true, force: true }));
const LOCK = [
  '# win32-nvidia-py3.13',
  'nvidia-modelopt==0.46.1',
  'setuptools==84.2.1',
  'sympy==1.14.0',
  'tensorrt-cu13==11.5.0.63',
  'torch==2.14.1+cu130',
  'torchvision==0.29.1+cu130',
  '',
].join('\n');
const lockPath = path.join(work, 'win32-nvidia-py3.13.txt');
fs.writeFileSync(lockPath, LOCK);

describe('vsMlrtInstallArgs', () => {
  it('constrains the install and never upgrades', () => {
    const args = vsMlrtInstallArgs('/tmp/constraints.txt');
    expect(args[args.indexOf('-c') + 1]).toBe('/tmp/constraints.txt');
    expect(args).not.toContain('--upgrade');
    expect(args).not.toContain('-U');
  });

  it("searches torch's own index as an extra one, as launch reconciliation does", () => {
    // Without it a missing torch, which nvidia-modelopt requires, could not
    // be found at its locked +cu130 version.
    const args = vsMlrtInstallArgs('/tmp/constraints.txt', ['--index-url', 'T']);
    expect(args).toEqual(expect.arrayContaining(['--extra-index-url', 'T']));
    expect(args).not.toContain('--index-url');
  });

  it('installs unconstrained, still without --upgrade, when no lock ships', () => {
    const args = vsMlrtInstallArgs(null);
    expect(args).not.toContain('-c');
    expect(args).not.toContain('--upgrade');
  });
});

describe('vsMlrtConstraints', () => {
  it("drops the pins of packages left as installed, whatever their spelling, and keeps the rest", () => {
    const out = vsMlrtConstraints(LOCK.replace('setuptools==', 'SetupTools==').replace(/\n/g, '\r\n'), new Set(['torch', 'torchvision', 'setuptools', 'sympy']));
    expect(out.split(/\r?\n/)).toEqual(['# win32-nvidia-py3.13', 'nvidia-modelopt==0.46.1', 'tensorrt-cu13==11.5.0.63', '']);
  });

  it('keeps the lock whole when nothing is left as installed', () => {
    expect(vsMlrtConstraints(LOCK, new Set())).toBe(LOCK);
  });
});

describe('VsMlrtManager.downloadAndInstall', () => {
  beforeEach(() => {
    mocks.constraints = [];
    mocks.pipInstall.mockReset().mockImplementation(async (_requirements: string[], options: { extraArgs: string[] }) => {
      const at = options.extraArgs.indexOf('-c');
      if (at >= 0) mocks.constraints.push(fs.readFileSync(options.extraArgs[at + 1], 'utf8'));
      return { ok: true, output: '' };
    });
    mocks.applyPluginCompatibilityFixes.mockReset().mockResolvedValue(undefined);
    mocks.lockForEnvironment.mockReset();
    mocks.readInstalledProjects.mockReset().mockResolvedValue(new Map());
    mocks.torchClosure.mockReset().mockResolvedValue(new Set());
  });

  it('passes the environment lock to pip as constraints, from a temporary copy it removes after', async () => {
    mocks.lockForEnvironment.mockReturnValue({ pythonVersion: '3.13', lockFile: lockPath });
    await VsMlrtManager.downloadAndInstall('tensorrt');

    expect(mocks.lockForEnvironment).toHaveBeenCalledWith('nvidia', '/env/site-packages');
    const [requirements, options] = mocks.pipInstall.mock.calls[0];
    expect(requirements).toEqual(['vapoursynth-mlrt-trt==17.1.1', 'tensorrt-cu13', 'onnxslim']);
    const constraintsFile = options.extraArgs[options.extraArgs.indexOf('-c') + 1];
    expect(constraintsFile).not.toBe(lockPath);
    expect(fs.existsSync(constraintsFile)).toBe(false);
    // torch is not installed: it keeps its pin, and its index is searched.
    expect(mocks.constraints[0]).toBe(LOCK);
    expect(options.extraArgs).toEqual(expect.arrayContaining(['--extra-index-url', 'https://torch.invalid/cu130']));
    expect(options.extraArgs).not.toContain('--upgrade');
    expect(mocks.applyPluginCompatibilityFixes).toHaveBeenCalledWith('nvidia');
  });

  it("leaves an installed torch and its installed requirements unconstrained, as launch does", async () => {
    // The 2.1.0 install from the field: torch at an older build, so the
    // lock's torch==2.14.1+cu130 made modelopt's torch>=2.8 unresolvable.
    mocks.lockForEnvironment.mockReturnValue({ pythonVersion: '3.13', lockFile: lockPath });
    mocks.readInstalledProjects.mockResolvedValue(new Map([
      ['torch', '2.9.1+cu130'], ['torchvision', '0.24.1+cu130'], ['setuptools', '70.2.0'], ['nvidia-modelopt', '0.46.1'],
    ]));
    // sympy is required by torch but not installed: it keeps its pin.
    mocks.torchClosure.mockResolvedValue(new Set(['torch', 'torchvision', 'setuptools', 'sympy']));
    await VsMlrtManager.downloadAndInstall('tensorrt');

    const lines = mocks.constraints[0].split('\n');
    expect(lines).not.toContain('torch==2.14.1+cu130');
    expect(lines).not.toContain('torchvision==0.29.1+cu130');
    expect(lines).not.toContain('setuptools==84.2.1');
    expect(lines).toEqual(expect.arrayContaining(['sympy==1.14.0', 'nvidia-modelopt==0.46.1', 'tensorrt-cu13==11.5.0.63']));
  });

  it('removes the temporary constraints when pip fails', async () => {
    mocks.lockForEnvironment.mockReturnValue({ pythonVersion: '3.13', lockFile: lockPath });
    mocks.pipInstall.mockResolvedValue({ ok: false, output: 'ResolutionImpossible' });
    await expect(VsMlrtManager.downloadAndInstall('tensorrt')).rejects.toThrow('ResolutionImpossible');
    const options = mocks.pipInstall.mock.calls[0][1];
    expect(fs.existsSync(options.extraArgs[options.extraArgs.indexOf('-c') + 1])).toBe(false);
  });

  it('installs unconstrained when no lock ships', async () => {
    mocks.lockForEnvironment.mockReturnValue({ pythonVersion: '3.15', lockFile: null });
    await VsMlrtManager.downloadAndInstall('tensorrt');
    expect(mocks.pipInstall.mock.calls[0][1].extraArgs).not.toContain('-c');
    expect(mocks.readInstalledProjects).not.toHaveBeenCalled();
  });
});

describe('vsMlrtNeedsNotification', () => {
  const check = { storedVersion: '17.1.1', hasVersionMismatch: false, engineCount: 1, settingsReset: false };

  it('asks when engines may come from another recorded version', () => {
    expect(vsMlrtNeedsNotification({ ...check, storedVersion: '16.0', hasVersionMismatch: true })).toBe(true);
    expect(vsMlrtNeedsNotification({ ...check, storedVersion: '16.0', hasVersionMismatch: true, engineCount: 0 })).toBe(false);
    expect(vsMlrtNeedsNotification(check)).toBe(false);
  });

  it('asks about engines in settings kept from before the version was recorded', () => {
    expect(vsMlrtNeedsNotification({ ...check, storedVersion: undefined })).toBe(true);
  });

  it('does not ask when the settings were reset this session, which is why no version is recorded', () => {
    // A settings file with a byte order mark was set aside and the defaults
    // loaded: the dialog said "Pre-tracking" though nothing was out of date.
    expect(vsMlrtNeedsNotification({ ...check, storedVersion: undefined, settingsReset: true })).toBe(false);
  });
});
