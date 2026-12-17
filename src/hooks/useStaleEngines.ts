// src/hooks/useStaleEngines.ts - Which built engines should be built again.
//
// Asks the main process (checkEngines) whenever the model list changes, and
// again when an engine fails to load in a render, preview, Measure or
// Validate (onEngineLoadFailed), so the bar at the top of the window can
// offer the rebuild right away.

import { useEffect, useState } from 'react';
import type { ModelFile } from '../electron.d';
import type { EngineStaleReason } from '../../electron/engineCatalog';

export function useStaleEngines(availableModels: readonly ModelFile[], enabled: boolean): Record<string, EngineStaleReason[]> {
  const [stale, setStale] = useState<Record<string, EngineStaleReason[]>>({});
  const [failures, setFailures] = useState(0);

  useEffect(() => {
    return window.electronAPI.onEngineLoadFailed?.(() => setFailures(count => count + 1));
  }, []);

  useEffect(() => {
    if (!enabled || !availableModels.some(model => model.backend === 'tensorrt')) {
      setStale({});
      return;
    }
    let cancelled = false;
    window.electronAPI.checkEngines?.()
      .then(result => { if (!cancelled) setStale(result ?? {}); })
      .catch(() => { /* A failed check only leaves the notice out. */ });
    return () => { cancelled = true; };
  }, [availableModels, enabled, failures]);

  return stale;
}
