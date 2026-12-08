import { describe, expect, it } from 'vitest';
import { sameGpuStats } from './useGpuStats';

describe('sameGpuStats', () => {
  const reading = { gpuMemoryUsed: 4800, gpuMemoryTotal: 16000, gpuUtilization: 3 };

  it('treats an identical reading as unchanged, so the poll keeps the old object', () => {
    expect(sameGpuStats(reading, { ...reading })).toBe(true);
    expect(sameGpuStats(null, null)).toBe(true);
  });

  it('notices any number moving, and a reading appearing or going away', () => {
    expect(sameGpuStats(reading, { ...reading, gpuUtilization: 4 })).toBe(false);
    expect(sameGpuStats(reading, { ...reading, gpuMemoryUsed: 4801 })).toBe(false);
    expect(sameGpuStats(null, reading)).toBe(false);
    expect(sameGpuStats(reading, null)).toBe(false);
  });
});
