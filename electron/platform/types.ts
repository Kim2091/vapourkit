// electron/platform/types.ts
//
// The platforms Vapourkit builds for, and the naming each one uses. Code that
// needs to differ by platform takes a `Platform` (defaulting to the host), so
// tests can build either platform's answer on any machine.

export type Platform = 'win32' | 'linux' | 'darwin';

/**
 * The layout the app uses on this host. Anything that is not Windows gets the
 * Linux layout, except macOS, which shares most of it (a venv, POSIX paths)
 * but has its own libraries, packages and backends. Apple Silicon only.
 */
export function hostPlatform(platform: NodeJS.Platform = process.platform): Platform {
  return platform === 'win32' || platform === 'darwin' ? platform : 'linux';
}

/** "vspipe" -> "vspipe.exe" on Windows. */
export function exe(platform: Platform, name: string): string {
  return platform === 'win32' ? `${name}.exe` : name;
}

/** A plugin library: "bestsource" -> "bestsource.dll" / "libbestsource.so" / "libbestsource.dylib". */
export function sharedLib(platform: Platform, stem: string, { libPrefix = true } = {}): string {
  if (platform === 'win32') return `${stem}.dll`;
  return `${libPrefix ? 'lib' : ''}${stem}.${platform === 'darwin' ? 'dylib' : 'so'}`;
}
