import { describe, expect, it } from 'vitest';
import { engineFailureKey, failuresStillHolding, withEngineFailure } from './engineLoadFailures';

describe('engines that failed to load', () => {
  it('are one entry per file, whatever slashes or case Windows paths use', () => {
    expect(engineFailureKey('C:/Models/Foo_fp16.engine', 'win32')).toBe(engineFailureKey('c:\\models\\foo_fp16.engine', 'win32'));
    expect(engineFailureKey('/m/Foo.engine', 'linux')).not.toBe(engineFailureKey('/m/foo.engine', 'linux'));
  });

  it('are remembered with the file as it was, and only while it stays that file', () => {
    let failures = withEngineFailure({}, '/m/a.engine', { size: 10, mtimeMs: 1 }, 'linux');
    failures = withEngineFailure(failures, '/m/b.engine', { size: 20, mtimeMs: 2 }, 'linux');
    failures = withEngineFailure(failures, '/m/gone.engine', null, 'linux');
    expect(Object.keys(failures)).toEqual(['/m/a.engine', '/m/b.engine']);
    const now: Record<string, { size: number; mtimeMs: number }> = { '/m/a.engine': { size: 10, mtimeMs: 1 }, '/m/b.engine': { size: 25, mtimeMs: 3 } };
    // b was rebuilt, so it is no longer marked.
    expect(Object.keys(failuresStillHolding(failures, file => now[file] ?? null))).toEqual(['/m/a.engine']);
    expect(failuresStillHolding(failures, () => null)).toEqual({});
  });
});
