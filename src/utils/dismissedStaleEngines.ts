// src/utils/dismissedStaleEngines.ts - "Needs rebuild" notices the user chose to keep using the engine through.
//
// The bar under the title bar (ModelBuildNotification) offers to rebuild an
// engine built for another GPU, TensorRT, plugin or driver. It is a warning:
// such an engine often still runs (a driver update rarely breaks one). Keep
// using it hides the notice for that engine and those reasons; a new reason
// brings it back, and an engine that failed to load is always shown.

import type { EngineStaleReason } from '../../electron/engineCatalog';
import { pathKey } from './pathKey';

const STORAGE_KEY = 'vapourkit_dismissed_stale_engines';
const LIMIT = 500;

const keyOf = (enginePath: string, reasons: readonly EngineStaleReason[]) =>
  `${pathKey(enginePath.replace(/\\/g, '/'))}|${[...reasons].sort().join(',')}`;

const defaultStorage = () => (typeof localStorage !== 'undefined' ? localStorage : undefined);

function read(storage: Pick<Storage, 'getItem'> | undefined): string[] {
  if (!storage) return [];
  try {
    const value: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** Hides the notice for this engine while its reasons stay the same. */
export function dismissStaleEngine(enginePath: string, reasons: readonly EngineStaleReason[], storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = defaultStorage()): void {
  if (!storage) return;
  const merged = [...new Set([...read(storage), keyOf(enginePath, reasons)])].slice(-LIMIT);
  try { storage.setItem(STORAGE_KEY, JSON.stringify(merged)); } catch { /* Only the notice depends on it. */ }
}

/**
 * The marks the bar should show: every engine that failed to load, and the
 * others unless their notice was hidden for exactly these reasons.
 */
export function visibleStaleEngines(
  stale: Readonly<Record<string, EngineStaleReason[]>>,
  storage: Pick<Storage, 'getItem'> | undefined = defaultStorage(),
): Record<string, EngineStaleReason[]> {
  const dismissed = new Set(read(storage));
  return Object.fromEntries(Object.entries(stale).filter(([file, reasons]) => reasons.includes('failed') || !dismissed.has(keyOf(file, reasons))));
}
