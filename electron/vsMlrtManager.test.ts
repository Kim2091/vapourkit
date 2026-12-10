import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  pipInstall: vi.fn(),
  lockForEnvironment: vi.fn(),
  applyPluginCompatibilityFixes: vi.fn(),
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
vi.mock('./ipc/send', () => ({ sendEvent: vi.fn() }));

import { VsMlrtManager, vsMlrtInstallArgs, vsMlrtNeedsNotification } from './vsMlrtManager';

describe('vsMlrtInstallArgs', () => {
  it('constrains the install to the lock and never upgrades', () => {
    const args = vsMlrtInstallArgs('/bundle/lock/win32-nvidia-py3.13.txt');
    expect(args[args.indexOf('-c') + 1]).toBe('/bundle/lock/win32-nvidia-py3.13.txt');
    expect(args).not.toContain('--upgrade');
    expect(args).not.toContain('-U');
  });

  it('installs unconstrained, still without --upgrade, when no lock ships', () => {
    const args = vsMlrtInstallArgs(null);
    expect(args).not.toContain('-c');
    expect(args).not.toContain('--upgrade');
  });
});

describe('VsMlrtManager.downloadAndInstall', () => {
  beforeEach(() => {
    mocks.pipInstall.mockReset().mockResolvedValue({ ok: true, output: '' });
    mocks.applyPluginCompatibilityFixes.mockReset().mockResolvedValue(undefined);
    mocks.lockForEnvironment.mockReset();
  });

  it('passes the environment lock to pip as constraints', async () => {
    mocks.lockForEnvironment.mockReturnValue({ pythonVersion: '3.13', lockFile: '/bundle/lock/win32-nvidia-py3.13.txt' });
    await VsMlrtManager.downloadAndInstall('tensorrt');

    expect(mocks.lockForEnvironment).toHaveBeenCalledWith('nvidia', '/env/site-packages');
    const [requirements, options] = mocks.pipInstall.mock.calls[0];
    expect(requirements).toEqual(['vapoursynth-mlrt-trt==17.1.1', 'tensorrt-cu13', 'onnxslim']);
    expect(options.extraArgs).toEqual(expect.arrayContaining(['-c', '/bundle/lock/win32-nvidia-py3.13.txt']));
    expect(options.extraArgs).not.toContain('--upgrade');
    expect(mocks.applyPluginCompatibilityFixes).toHaveBeenCalledWith('nvidia');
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
