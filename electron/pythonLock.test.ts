import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { applyLock, findLock, lockKey } from './pythonLock';
import type { PipInstallStep } from './vendorPackages';

const repo = path.resolve(__dirname, '..');

describe('lockKey', () => {
  it('names the lock by platform, vendor and Python', () => {
    expect(lockKey('linux', 'nvidia', '3.14')).toBe('linux-nvidia-py3.14');
  });

  it('gives an unknown vendor the Intel set, which is what it installs', () => {
    expect(lockKey('win32', 'unknown', '3.13')).toBe('win32-intel-py3.13');
  });
});

describe('findLock', () => {
  it('finds a generated lock, and nothing without a Python version or a file', () => {
    expect(findLock(repo, 'linux', 'amd', '3.13')).toBe(path.join(repo, 'include', 'python-env', 'lock', 'linux-amd-py3.13.txt'));
    expect(findLock(repo, 'linux', 'amd', undefined)).toBeNull();
    expect(findLock(repo, 'linux', 'amd', '3.15')).toBeNull();
  });

  // The combinations the app installs into; scripts/lock_python_env.py makes them.
  it.each([
    ...['nvidia', 'amd', 'intel'].map(v => ['win32', v, '3.13'] as const),
    ...['nvidia', 'amd', 'intel'].flatMap(v => ['3.12', '3.13', '3.14'].map(py => ['linux', v, py] as const)),
  ])('ships a lock for %s %s %s, with torch pinned to its index flavour', (platform, vendor, python) => {
    const file = findLock(repo, platform, vendor as 'nvidia', python);
    expect(file).not.toBeNull();
    const pins = fs.readFileSync(file!, 'utf8').split(/\r?\n/).filter(line => line.includes('=='));
    const torch = pins.find(line => line.startsWith('torch=='));
    if (vendor === 'nvidia') expect(torch).toMatch(/\+cu130$/);
    else if (platform === 'linux') expect(torch).toMatch(/\+cpu$/);
    else expect(torch).toMatch(/^torch==[\d.]+$/);
    expect(pins.some(line => line.startsWith('vapoursynth=='))).toBe(true);
  });
});

describe('applyLock', () => {
  const steps: PipInstallStep[] = [
    { id: 'torch', packages: ['torch'], args: ['--index-url', 'https://download.pytorch.org/whl/cu130'] },
    { id: 'ecosystem', packages: ['vsjetpack'], args: ['--upgrade'] },
  ];

  it('leaves the steps alone without a lock', () => {
    expect(applyLock(steps, null)).toBe(steps);
  });

  it('constrains every step, and lets the torch step reach PyPI for its dependencies', () => {
    const locked = applyLock(steps, '/lock.txt');
    expect(locked[0].args).toEqual([
      '--index-url', 'https://download.pytorch.org/whl/cu130', '--extra-index-url', 'https://pypi.org/simple', '-c', '/lock.txt',
    ]);
    expect(locked[1].args).toEqual(['--upgrade', '-c', '/lock.txt']);
  });
});
