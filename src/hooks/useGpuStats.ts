// src/hooks/useGpuStats.ts - GPU memory and load for the title strip.

import { useEffect, useState } from 'react';

export type GpuStats = { gpuMemoryUsed: number; gpuMemoryTotal: number; gpuUtilization: number };

export function sameGpuStats(a: GpuStats | null, b: GpuStats | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.gpuMemoryUsed === b.gpuMemoryUsed
    && a.gpuMemoryTotal === b.gpuMemoryTotal
    && a.gpuUtilization === b.gpuUtilization;
}

/**
 * GPU stats, polled every 3 seconds while the window is visible. Null without nvidia-smi.
 *
 * Only the title strip reads this, and it calls the hook itself: held in App,
 * every poll re-rendered the whole tree, a fresh object each time whether or
 * not a number had moved. An unchanged reading now keeps the old object, so
 * nothing re-renders for it, and a hidden window stops asking.
 */
export function useGpuStats(): GpuStats | null {
  const [gpuStats, setGpuStats] = useState<GpuStats | null>(null);
  useEffect(() => {
    let active = true;
    const poll = async () => {
      if (document.visibilityState === 'hidden') return;
      try {
        const stats: GpuStats | null = await window.electronAPI.getGpuStats();
        if (active) setGpuStats(previous => (sameGpuStats(previous, stats) ? previous : stats));
      } catch { /* nvidia-smi unavailable */ }
    };
    poll();
    const interval = setInterval(poll, 3000);
    // Coming back into view should not show a reading from before it left.
    const onVisible = () => { if (document.visibilityState === 'visible') void poll(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      active = false;
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  return gpuStats;
}
