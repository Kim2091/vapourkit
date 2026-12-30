import { describe, expect, it } from 'vitest';
import {
  getBackendsForPlatform,
  getDefaultBackendForPlatform,
  getWithdrawnBackends,
  normalizeBackendForPlatform,
} from './descriptors';

describe('backend platform policy', () => {
  it('exposes only supported backends on Linux', () => {
    expect(getBackendsForPlatform('linux').map(backend => backend.id)).toEqual(['tensorrt', 'ncnn', 'migraphx']);
  });

  it('migrates a Windows-only DirectML value to Linux NCNN', () => {
    expect(normalizeBackendForPlatform('directml', 'linux')).toBe('ncnn');
  });

  it('preserves Linux-compatible backend values', () => {
    expect(normalizeBackendForPlatform('tensorrt', 'linux')).toBe('tensorrt');
    expect(normalizeBackendForPlatform('ncnn', 'linux')).toBe('ncnn');
    expect(normalizeBackendForPlatform('migraphx', 'linux')).toBe('migraphx');
  });

  it('moves a MIGraphX selection to DirectML on Windows, where it is withdrawn, and says why', () => {
    expect(getBackendsForPlatform('win32').map(backend => backend.id)).not.toContain('migraphx');
    expect(normalizeBackendForPlatform('migraphx', 'win32')).toBe('directml');
    expect(getWithdrawnBackends('win32')).toEqual([
      expect.objectContaining({ id: 'migraphx', label: 'MIGraphX', fallback: 'directml', reason: expect.stringContaining('Windows') }),
    ]);
    expect(getWithdrawnBackends('linux')).toEqual([]);
    // A backend merely unsupported, not withdrawn, still takes the platform default
    expect(normalizeBackendForPlatform('directml', 'linux')).toBe('ncnn');
  });

  it('offers CoreML and NCNN on macOS, and moves a TensorRT or DirectML selection to CoreML', () => {
    expect(getBackendsForPlatform('darwin').map(backend => backend.id)).toEqual(['coreml', 'ncnn']);
    expect(normalizeBackendForPlatform('tensorrt', 'darwin')).toBe('coreml');
    expect(normalizeBackendForPlatform('directml', 'darwin')).toBe('coreml');
    expect(normalizeBackendForPlatform('coreml', 'linux')).toBe('ncnn');
  });

  it('does not classify unsupported platforms as Linux', () => {
    expect(getBackendsForPlatform('freebsd')).toEqual([]);
    expect(() => getDefaultBackendForPlatform('freebsd')).toThrow('Unsupported platform');
  });
});
