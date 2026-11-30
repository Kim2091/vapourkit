// electron/pythonLiteral.ts
//
// Strings and paths written into generated Python. JSON's string syntax is a
// subset of Python's for everything JSON.stringify emits (\", \\, \n, \uXXXX),
// so it escapes quotes, backslashes and control characters correctly.
//
// Paths: Windows paths are written with forward slashes, which Python and
// VapourSynth accept there. A backslash in a POSIX path is part of the file
// name, so it is kept and escaped instead; turning it into "/" pointed at a
// different file. Linux names can also hold `"`, newlines and `$`, which
// broke the hand-quoted literals this replaces.

import { HOST } from './platform/host';

/** A Python string literal holding `value` exactly. */
export function pyString(value: string): string {
  return JSON.stringify(value);
}

/** A Python string literal for a filesystem path on `platform`. */
export function pyPath(value: string, platform: NodeJS.Platform = HOST): string {
  return pyString(platform === 'win32' ? value.replace(/\\/g, '/') : value);
}
