// electron/nativeExitCodes.ts
//
// Plain sentences for the Windows exit codes a VapourSynth process dies with
// when a native plugin cannot load what it needs. Such a process prints
// nothing: the user saw only "Preview session exited (code 3228369023)"
// (issue #20, MIGraphX on Windows).
//
// 0xC06D007E and 0xC06D007F are raised by the MSVC delay-load helper, which
// plugins like vs-mlrt's use to load their GPU runtime on first use: the DLL
// was not found, or it was found but lacks a function the plugin calls (a
// different version, or the wrong DLL).

import {
  getBackendDescriptor,
  normalizeBackendForPlatform,
  resolveFilterBackend,
  type FilterBackend,
} from './providers/descriptors';

export const DELAY_LOAD_MODULE_NOT_FOUND = 0xC06D007E;
export const DELAY_LOAD_PROC_NOT_FOUND = 0xC06D007F;

/** The code as Windows writes it (Node reports it unsigned, other tools signed). */
function unsigned(code: number): number {
  return code >>> 0;
}

/**
 * The inference backends the chain's enabled model steps run on, by name,
 * as the script generator resolves them.
 */
export function backendLabelsInUse(
  defaultBackend: unknown,
  filters: ReadonlyArray<{ enabled?: boolean; filterType?: string; modelPath?: string | null; backend?: FilterBackend }> | undefined,
  platform: string,
): string[] {
  const fallback = normalizeBackendForPlatform(defaultBackend, platform);
  const labels = new Set<string>();
  for (const filter of filters ?? []) {
    if (filter.enabled === false || filter.filterType !== 'aiModel' || !filter.modelPath) continue;
    const backend = normalizeBackendForPlatform(resolveFilterBackend(filter.backend, fallback), platform);
    labels.add(getBackendDescriptor(backend).label);
  }
  return [...labels];
}

/**
 * What a VapourSynth process's exit code says about why it stopped, in plain
 * words, or null for a code with no known meaning. `backends` names the
 * inference backends in use (backendLabelsInUse), the likely owner of the DLL.
 */
export function describeNativeExitCode(code: number | null | undefined, backends: readonly string[] = []): string | null {
  if (code === null || code === undefined) return null;
  const value = unsigned(code);
  if (value !== DELAY_LOAD_MODULE_NOT_FOUND && value !== DELAY_LOAD_PROC_NOT_FOUND) return null;

  const hex = `0x${value.toString(16).toUpperCase()}`;
  const problem = value === DELAY_LOAD_MODULE_NOT_FOUND
    ? 'a plugin could not find a DLL it needs'
    : 'a plugin found a DLL it needs, but not the version it was built for (a function it calls is missing)';
  const owner = backends.length === 0
    ? 'This is usually a GPU runtime that is missing or the wrong version.'
    : `This is usually the runtime of the ${backends.join(' or ')} backend this run uses: it is missing or the wrong version. Try another backend${backends.includes('DirectML') ? '' : ', such as DirectML'}.`;
  return `VapourSynth stopped without an error message: ${problem} (Windows error ${hex}). ${owner}`;
}
