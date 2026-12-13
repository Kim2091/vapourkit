// src/utils/removedEngines.ts - Engines a vs-mlrt update removed, to say why a step's engine is gone.
//
// "Update and clear" (VsMlrtUpdateModal) deletes every engine, since engines
// built for the old TensorRT do not load in the new one. A step still points
// at its engine afterwards; the main window offers to rebuild it
// (ModelBuildNotification), and says it was the update that removed it.

import { pathKey } from './pathKey';

const STORAGE_KEY = 'vapourkit_engines_removed_by_vsmlrt_update';
/** Enough for any models folder; the oldest are dropped past it. */
const LIMIT = 500;

const keyOf = (file: string) => pathKey(file.replace(/\\/g, '/'));

function read(storage: Pick<Storage, 'getItem'>): string[] {
  try {
    const value: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** Remembers the engines a vs-mlrt update removed. */
export function rememberEnginesRemovedByUpdate(paths: readonly string[], storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage): void {
  const merged = [...new Set([...read(storage), ...paths.map(keyOf)])].slice(-LIMIT);
  try { storage.setItem(STORAGE_KEY, JSON.stringify(merged)); } catch { /* Only the wording of a notice depends on it. */ }
}

/** Whether a vs-mlrt update removed this engine. */
export function wasRemovedByUpdate(enginePath: string, storage: Pick<Storage, 'getItem'> | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined): boolean {
  return storage ? read(storage).includes(keyOf(enginePath)) : false;
}
