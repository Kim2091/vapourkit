// electron/engineLoadFailures.ts
//
// Engines that would not load (a render, preview, Measure or Validate said
// so: vapourSynthErrorFormatter.ts engineLoadFailure). Each is remembered
// with its file's size and modification time, so the model picker and the
// main window's bar keep saying "Needs rebuild: failed to load" across
// restarts, until the file changes (it was rebuilt) or is gone.

import * as path from 'path';
import { HOST } from './platform/host';
import type { Platform } from './platform/types';

/** The engine file as it was when it failed to load. */
export interface EngineLoadFailure {
  /** The engine's path as the failure named it. */
  path: string;
  size: number;
  mtimeMs: number;
}

/** One key per engine file, whichever slashes or letter case the failure used on Windows. */
export function engineFailureKey(enginePath: string, platform: Platform = HOST): string {
  if (platform === 'win32') return path.win32.resolve(enginePath).toLowerCase();
  return path.posix.resolve(enginePath);
}

type FileStamp = { size: number; mtimeMs: number } | null;

/** The failures with one more, for the engine as it is now; unchanged when the file can't be read. */
export function withEngineFailure(
  failures: Readonly<Record<string, EngineLoadFailure>>,
  enginePath: string,
  stamp: FileStamp,
  platform: Platform = HOST,
): Record<string, EngineLoadFailure> {
  if (!stamp) return { ...failures };
  return { ...failures, [engineFailureKey(enginePath, platform)]: { path: enginePath, size: stamp.size, mtimeMs: stamp.mtimeMs } };
}

/**
 * Which remembered failures still hold: the same file is still there.
 * `kept` are the ones to keep remembering; a rebuilt or deleted engine is
 * dropped.
 */
export function failuresStillHolding(
  failures: Readonly<Record<string, EngineLoadFailure>>,
  stampOf: (enginePath: string) => FileStamp,
): Record<string, EngineLoadFailure> {
  const kept: Record<string, EngineLoadFailure> = {};
  for (const [key, failure] of Object.entries(failures)) {
    const stamp = stampOf(failure.path);
    if (stamp && stamp.size === failure.size && stamp.mtimeMs === failure.mtimeMs) kept[key] = failure;
  }
  return kept;
}
