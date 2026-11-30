// electron/platform/types.ts
//
// The platforms Vapourkit builds for, and the naming each one uses. Code that
// needs to differ by platform takes a `Platform` (defaulting to the host), so
// tests can build either platform's answer on any machine.

export type Platform = 'win32' | 'linux';

/**
 * The layout the app uses on this host. Anything that is not Windows gets the
 * Linux layout, as it always has; macOS is not a supported target.
 */
export function hostPlatform(platform: NodeJS.Platform = process.platform): Platform {
  return platform === 'win32' ? 'win32' : 'linux';
}

/** "vspipe" -> "vspipe.exe" on Windows. */
export function exe(platform: Platform, name: string): string {
  return platform === 'win32' ? `${name}.exe` : name;
}

/** A plugin library: "bestsource" -> "bestsource.dll" / "libbestsource.so". */
export function sharedLib(platform: Platform, stem: string, { libPrefix = true } = {}): string {
  return platform === 'win32' ? `${stem}.dll` : `${libPrefix ? 'lib' : ''}${stem}.so`;
}
