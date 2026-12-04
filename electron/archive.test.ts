import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('fs-extra', () => ({ ensureDir: vi.fn(async () => undefined) }));
vi.mock('7zip-min', () => ({ cmd: vi.fn(), unpack: vi.fn(), list: vi.fn() }));

import * as _7z from '7zip-min';
import { extract7z, isArchiveLockedError, validateArchiveEntries } from './archive';

beforeEach(() => {
  vi.mocked(_7z.cmd).mockReset();
  vi.mocked(_7z.unpack).mockReset();
  vi.mocked(_7z.list).mockReset().mockResolvedValue([{ name: 'safe/file.dll', attr: '....A' }] as never);
});

describe('extract7z', () => {
  it('unpacks, or extracts skip-existing when asked', async () => {
    vi.mocked(_7z.unpack).mockResolvedValue(undefined as never);
    vi.mocked(_7z.cmd).mockResolvedValue(undefined as never);
    await extract7z('a.7z', 'out');
    expect(_7z.unpack).toHaveBeenCalledWith('a.7z', 'out');
    await extract7z('a.7z', 'out', { skipExisting: true });
    expect(_7z.cmd).toHaveBeenCalledWith(['x', 'a.7z', '-oout', '-aos', '-y']);
  });

  it('retries a locked archive, then succeeds', async () => {
    vi.mocked(_7z.unpack)
      .mockRejectedValueOnce(new Error("Can't open as archive"))
      .mockResolvedValueOnce(undefined as never);
    const retries: number[] = [];
    await extract7z('a.7z', 'out', { retryDelayMs: 0, onLockedRetry: attempt => retries.push(attempt) });
    expect(retries).toEqual([1]);
    expect(_7z.unpack).toHaveBeenCalledTimes(2);
  });

  it('throws any other error at once, and a lock after the last attempt', async () => {
    vi.mocked(_7z.unpack).mockRejectedValue(new Error('Data error'));
    await expect(extract7z('a.7z', 'out', { retryDelayMs: 0 })).rejects.toThrow('Data error');
    expect(_7z.unpack).toHaveBeenCalledTimes(1);

    vi.mocked(_7z.unpack).mockReset().mockRejectedValue(new Error('Can not open the file as archive'));
    await expect(extract7z('a.7z', 'out', { attempts: 3, retryDelayMs: 0 })).rejects.toThrow('Can not open');
    expect(_7z.unpack).toHaveBeenCalledTimes(3);
  });

  it('recognises the lock messages', () => {
    expect(isArchiveLockedError('The process cannot access the file because it is being used by another process')).toBe(true);
    expect(isArchiveLockedError('CRC Failed')).toBe(false);
  });

  it('rejects Zip-Slip traversal, absolute paths, and symlink entries before unpacking', async () => {
    expect(() => validateArchiveEntries([{ name: 'sub/ok.dll', attr: '....A' }])).not.toThrow();
    expect(() => validateArchiveEntries([{ name: '../escape.dll', attr: '....A' }])).toThrow(/path traversal/i);
    expect(() => validateArchiveEntries([{ name: '/etc/passwd', attr: '....A' }])).toThrow(/absolute path/i);
    expect(() => validateArchiveEntries([{ name: 'C:\\Windows\\evil.dll', attr: '....A' }])).toThrow(/absolute path/i);
    expect(() => validateArchiveEntries([{ name: 'link.so', attr: 'lrwxrwxrwx' }])).toThrow(/symlink/i);
    expect(() => validateArchiveEntries([{ name: 'winlink', attr: 'D...L' }])).toThrow(/symlink/i);

    vi.mocked(_7z.list).mockResolvedValueOnce([{ name: '../evil.dll', attr: '....A' }] as never);
    await expect(extract7z('bad.7z', 'out')).rejects.toThrow(/path traversal/i);
    expect(_7z.unpack).not.toHaveBeenCalled();
  });
});
