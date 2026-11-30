import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  applyChanges, lockId, parseLock, planReconcile, reconcileIndexArgs, requiredNames, sameVersion, torchClosure,
  type ReconcileRunner,
} from './lockReconcile';

const work = path.join(os.tmpdir(), `vk-lock-reconcile-${process.pid}`);
afterAll(() => fs.rmSync(work, { recursive: true, force: true }));

describe('parseLock', () => {
  it('reads pins, normalizing names, skipping comments and blanks', () => {
    const lock = parseLock('# header\r\nTorch==2.14.1+cu130\n\nvs_undistort==2.3.1\nnot a pin\n');
    expect([...lock]).toEqual([['torch', '2.14.1+cu130'], ['vs-undistort', '2.3.1']]);
  });

  it('gives line endings no say in the lock id', () => {
    expect(lockId('a==1\r\nb==2\r\n')).toBe(lockId('a==1\nb==2\n'));
    expect(lockId('a==1\n')).not.toBe(lockId('a==2\n'));
  });
});

describe('sameVersion', () => {
  it.each([
    ['17.1.1', 'v17.1.1', true],
    ['1.0', '1.0.0', true],
    ['2.14.1+cu130', '2.14.1+CU130', true],
    ['2.14.1+cu130', '2.14.1', false],
    ['1.0.0.dev0', '1.0.0.dev0', true],
    ['3.0.0', '2.9.9', false],
    ['10', '1.0', false],
  ])('%s vs %s: %s', (a, b, expected) => {
    expect(sameVersion(a, b)).toBe(expected);
  });
});

describe('planReconcile', () => {
  const lock = parseLock('vsjetpack==2.2.7\ntorch==2.14.1+cu130\nnvidia-cudnn-cu13==9.1\nvapoursynth-mlrt-trt==17.1.1\nnew-dep==1.0\n');

  it('moves what differs and adds what is missing, up or down', () => {
    const installed = new Map([
      ['vsjetpack', '3.0.0'], ['torch', '2.14.1+cu130'], ['nvidia-cudnn-cu13', '9.1'],
      ['vapoursynth-mlrt-trt', 'v17.1.1'], ['user-extra', '1.0'],
    ]);
    expect(planReconcile(lock, installed, new Set())).toEqual([
      { name: 'new-dep', from: undefined, to: '1.0' },
      { name: 'vsjetpack', from: '3.0.0', to: '2.2.7' },
    ]);
  });

  it('leaves the torch closure as installed, but installs it when missing', () => {
    const installed = new Map([['vsjetpack', '2.2.7'], ['torch', '2.9.0+cu130'], ['nvidia-cudnn-cu13', '9.0'], ['vapoursynth-mlrt-trt', '17.1.1'], ['new-dep', '1.0']]);
    expect(planReconcile(lock, installed, new Set(['torch', 'nvidia-cudnn-cu13']))).toEqual([]);
    installed.delete('nvidia-cudnn-cu13');
    expect(planReconcile(lock, installed, new Set(['torch', 'nvidia-cudnn-cu13']))).toEqual([
      { name: 'nvidia-cudnn-cu13', from: undefined, to: '9.1' },
    ]);
  });
});

describe('torchClosure', () => {
  it('reads what torch and torchvision require from their METADATA', async () => {
    const sp = path.join(work, 'site-packages');
    const write = (dir: string, body: string) => {
      fs.mkdirSync(path.join(sp, dir), { recursive: true });
      fs.writeFileSync(path.join(sp, dir, 'METADATA'), body);
    };
    write('torch-2.14.1+cu130.dist-info', 'Name: torch\nRequires-Dist: filelock\nRequires-Dist: nvidia_cudnn_cu13==9.1; platform_system == "Linux"\n\nRequires-Dist: not-a-header\n');
    write('torchvision-0.29.1+cu130.dist-info', 'Name: torchvision\nRequires-Dist: numpy\nRequires-Dist: pillow (>=5.3.0,!=8.3.*)\n');
    const installed = new Map([['torch', '2.14.1+cu130'], ['torchvision', '0.29.1+cu130']]);
    expect([...await torchClosure(sp, installed)].sort()).toEqual(['filelock', 'numpy', 'nvidia-cudnn-cu13', 'pillow', 'torch', 'torchvision']);
    expect([...await torchClosure(sp, new Map())]).toEqual([]);
  });

  it('parses names only up to the end of the headers', () => {
    expect(requiredNames('Requires-Dist: a\nRequires-Dist: B_c>=1\n\nRequires-Dist: body\n')).toEqual(['a', 'b-c']);
  });
});

describe('reconcileIndexArgs', () => {
  it("adds torch's own index as an extra one", () => {
    expect(reconcileIndexArgs(['--extra-index-url', 'X'], ['--index-url', 'T'])).toEqual(['--extra-index-url', 'X', '--extra-index-url', 'T']);
    expect(reconcileIndexArgs(['--extra-index-url', 'X'], [])).toEqual(['--extra-index-url', 'X']);
  });
});

describe('applyChanges', () => {
  const changes = [
    { name: 'vsjetpack', from: '3.0.0', to: '2.2.7' },
    { name: 'new-dep', to: '1.0' },
  ];
  const runner = (overrides: Partial<ReconcileRunner> = {}): ReconcileRunner & Record<string, ReturnType<typeof vi.fn>> => ({
    download: vi.fn(async () => {}),
    installFromStaging: vi.fn(async () => {}),
    reinstall: vi.fn(async () => {}),
    smokeCheck: vi.fn(async () => {}),
    ...overrides,
  }) as never;
  const staging = path.join(work, 'staging');

  it('does nothing for no changes', async () => {
    const run = runner();
    expect(await applyChanges([], staging, run)).toEqual({ status: 'unchanged' });
    expect(run.download).not.toHaveBeenCalled();
  });

  it('downloads, installs from staging, checks, and cleans up', async () => {
    const run = runner();
    expect(await applyChanges(changes, staging, run)).toEqual({ status: 'applied', changes });
    expect(run.download).toHaveBeenCalledWith(['vsjetpack==2.2.7', 'new-dep==1.0'], staging);
    expect(run.installFromStaging).toHaveBeenCalledWith(['vsjetpack==2.2.7', 'new-dep==1.0'], staging);
    expect(run.reinstall).not.toHaveBeenCalled();
    expect(fs.existsSync(staging)).toBe(false);
  });

  it('touches nothing when the download fails', async () => {
    const run = runner({ download: vi.fn(async () => { throw new Error('offline'); }) });
    expect(await applyChanges(changes, staging, run)).toMatchObject({ status: 'failed', stage: 'download', rolledBack: false });
    expect(run.installFromStaging).not.toHaveBeenCalled();
  });

  it('puts the previous versions back when the smoke check fails', async () => {
    const run = runner({ smokeCheck: vi.fn(async () => { throw new Error('vapoursynth broke'); }) });
    expect(await applyChanges(changes, staging, run)).toMatchObject({ status: 'failed', stage: 'smoke', rolledBack: true });
    expect(run.reinstall).toHaveBeenCalledWith(['vsjetpack==3.0.0']);
  });

  it('says so when the rollback fails too', async () => {
    const run = runner({
      installFromStaging: vi.fn(async () => { throw new Error('disk full'); }),
      reinstall: vi.fn(async () => { throw new Error('offline'); }),
    });
    expect(await applyChanges(changes, staging, run)).toMatchObject({ status: 'failed', stage: 'install', rolledBack: false });
  });
});
