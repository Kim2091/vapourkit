// electron/engineRuntimeCheck.ts
//
// Whether to ask at startup about the engines built so far: when what they
// run on changed since the last start. TensorRT engines load only in the
// TensorRT version (and vs-mlrt plugin) they were built with, and an app
// update can change either: 2.1.0 installed whatever TensorRT pip found,
// 2.2.0 pins one. Before, only a change of VS_MLRT_VERSION asked, and that
// had not changed in a year, so nobody was told to rebuild.

import { sameVersion } from './engineCatalog';
import type { EngineRuntimeChange } from './ipc/types';

export type { EngineRuntimeChange };

export interface EngineRuntimeCheck {
  /** The vs-mlrt version in settings, from the last start. */
  storedVsMlrt: string | undefined;
  currentVsMlrt: string;
  /** The TensorRT version in settings, from the last start (recorded since 2.3.0). */
  storedTensorRt: string | undefined;
  /** The installed TensorRT, when it could be read. */
  currentTensorRt: string | undefined;
  engineCount: number;
  /** Engines without a build record that names what they were built with (built by Vapourkit 2.2.0 or older). */
  unrecordedEngineCount: number;
  /** The TensorRT versions the build records of the engines name. */
  recordedTensorRts: readonly string[];
  /**
   * Settings this session started from defaults (a first start, or a file
   * that could not be read): what they do not record is unknown, not old.
   */
  settingsReset: boolean;
}

/**
 * What changed under the engines, most certain first, or null when nothing
 * did, as far as can be told, or there are no engines to ask about.
 *
 * Settings from before the TensorRT version was recorded say nothing about
 * it. Then the engines' build records are asked: one that names another
 * TensorRT is a change. Engines without a record were built by an older
 * Vapourkit, under a TensorRT that may well be gone, so they are asked about
 * once.
 */
export function engineRuntimeChange(check: EngineRuntimeCheck): EngineRuntimeChange | null {
  if (check.engineCount === 0) return null;
  if (check.storedVsMlrt !== undefined && check.storedVsMlrt !== check.currentVsMlrt) {
    return { kind: 'vsmlrt', from: check.storedVsMlrt, to: check.currentVsMlrt };
  }
  const now = check.currentTensorRt;
  if (check.storedTensorRt !== undefined) {
    if (now && !sameVersion(check.storedTensorRt, now)) return { kind: 'tensorrt', from: check.storedTensorRt, to: now };
    return null;
  }
  if (check.settingsReset) return null;
  const older = now ? check.recordedTensorRts.find(version => !sameVersion(version, now)) : undefined;
  if (older && now) return { kind: 'tensorrt', from: older, to: now };
  if (check.unrecordedEngineCount > 0 || check.storedVsMlrt === undefined) {
    return { kind: 'unrecorded', count: check.unrecordedEngineCount || check.engineCount, ...(now ? { to: now } : {}) };
  }
  return null;
}

/** "10.13" for 10.13.0.35: the part of a version people recognise. */
export function shortVersion(version: string): string {
  const parts = version.split('.');
  return parts.length > 2 ? parts.slice(0, 2).join('.') : version;
}

/** One plain sentence for why the engines need rebuilding. */
export function engineRuntimeChangeText(change: EngineRuntimeChange, engineCount: number): string {
  const engines = engineCount === 1 ? 'the engine you built before needs' : `the ${engineCount} engines you built before need`;
  switch (change.kind) {
    case 'vsmlrt':
      return `The TensorRT plugin (vs-mlrt) was updated from ${change.from} to ${change.to}, so ${engines} rebuilding.`;
    case 'tensorrt':
      return `TensorRT was updated from ${shortVersion(change.from)} to ${shortVersion(change.to)}, so ${engines} rebuilding. ${engineCount === 1 ? "It won't load until it is." : "They won't load until they are."}`;
    case 'unrecorded': {
      const which = change.count === 1 ? '1 of your engines was' : `${change.count} of your engines were`;
      return `${which} built by an older Vapourkit, and TensorRT has most likely been updated since${change.to ? ` (it is ${shortVersion(change.to)} now)` : ''}. `
        + 'Engines built for another TensorRT version don\'t load.';
    }
  }
}
