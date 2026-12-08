// electron/vapoursynthCore.ts
//
// The pinned VapourSynth core, and what to tell the user when the core on disk
// is past it. Imports nothing, so the error formatters can use it without
// pulling in Electron (constants.ts reads app paths at module scope).

// The core VapourSynth runtime, pinned rather than tracked. R82 is the core
// every plugin wheel and bundled filter in this repo is verified against:
// vs-mlrt 17.1.1 (ort/trt/ncnn) ships native API 4 wheels, and remaining
// legacy Windows API 3 plugins are routed through api3_compat/. Letting pip
// pick up the next release on a user's machine would change the runtime under
// a plugin set nobody has tested there yet. Bump this deliberately, after
// re-checking the filters.
export const VAPOURSYNTH_VERSION = '82';

/**
 * What VapourSynth prints for any unbridged API 3 plugin from R80 on.
 */
export const API3_UNSUPPORTED = /uses API 3, which is no longer supported/i;

/** VapourSynth's error for a namespace no loaded plugin registered. */
const MISSING_NAMESPACE = /No attribute with the name \w+ exists/i;

/**
 * True when a refused API 3 plugin can be what failed: the core refused one
 * and the script then asked for a namespace that is not there. A refused
 * plugin is only skipped, so with any other error the notices are noise: a
 * MIGraphX run that failed for its own reason was reported as the API 3
 * bm3dcpu/bm3dhip plugins it never used (issue #20).
 */
export function api3PluginCanBeTheCause(output: string): boolean {
  return API3_UNSUPPORTED.test(output) && MISSING_NAMESPACE.test(output);
}

const API3_PLUGIN_PATH_LINE =/^(?:Warning|Critical):\s+Plugin\s+(.+?)\s+uses API 3, which is no longer supported\.\s*$/gim;

/**
 * Explains an unbridged API 3 plugin error on R80+ (names the offending DLL(s)
 * and tells the user to run Partial reinstall or remove/replace the legacy DLL).
 */
export function describeApi3PluginError(output: string): string {
  const plugins = [...new Set(Array.from(output.matchAll(API3_PLUGIN_PATH_LINE), m => pathBase(m[1])))];
  const named = plugins.length > 0 ? ` (${plugins.join(', ')})` : '';
  return `One or more plugins${named} use VapourSynth API 3, which R${VAPOURSYNTH_VERSION} no longer loads directly. ` +
    'Run Plugins → Partial reinstall to wrap bundled API 3 plugins, install the plugin’s API 4 wheel from Get More Filters, or remove the legacy plugin file.';
}

function pathBase(filePath: string): string {
  const parts = filePath.trim().split(/[\\/]/);
  return parts[parts.length - 1] || filePath.trim();
}

/**
 * The numeric release segments of a PEP 440 version ("82" → [82], "82.1.post2"
 * → [82, 1]).
 */
export function releaseSegments(version: string): number[] | null {
  const release = version.trim().replace(/^v/i, '').match(/^\d+(?:\.\d+)*/);
  if (!release) {
    return null;
  }
  return release[0].split('.').map(segment => parseInt(segment, 10));
}

/**
 * Compares two versions by release segments: positive when `a` is newer,
 * negative when older, 0 when equal, and null when either is unparseable.
 */
export function compareReleaseVersions(a: string, b: string): number | null {
  const left = releaseSegments(a);
  const right = releaseSegments(b);
  if (!left || !right) {
    return null;
  }

  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

/**
 * Kept for core-downgrade diagnostics when a future core version drops ABI
 * compatibility with pinned wheels.
 */
export function describeCoreTooNew(): string {
  return `A VapourSynth newer than R${VAPOURSYNTH_VERSION} is installed, and it may be incompatible with plugins Vapourkit ` +
    `pins. Restart Vapourkit to reinstall R${VAPOURSYNTH_VERSION}. ` +
    'If this keeps appearing, check your internet connection and allow Vapourkit\'s folder in your antivirus.';
}
