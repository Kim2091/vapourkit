// electron/pathSecurity.ts
//
// Containment checks and main-process dialog path authorizations so renderer
// IPC calls cannot read, write, rename, or delete arbitrary files on disk.

import * as path from 'path';
import * as fs from 'fs-extra';
import { HOST } from './platform/host';

export type AuthorizedPathScope =
  | 'lut-read'
  | 'lut-write'
  | 'workflow-read'
  | 'workflow-write'
  | 'video-playback';

const authorizedPaths: Record<AuthorizedPathScope, Set<string>> = {
  'lut-read': new Set(),
  'lut-write': new Set(),
  'workflow-read': new Set(),
  'workflow-write': new Set(),
  'video-playback': new Set(),
};

function normalizeKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return HOST === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Record a path explicitly chosen by the user in a main-process dialog or render output. */
export function authorizePath(scope: AuthorizedPathScope, filePath: string): void {
  if (!filePath) return;
  authorizedPaths[scope].add(normalizeKey(filePath));
}

export function isAuthorizedPath(scope: AuthorizedPathScope, filePath: string): boolean {
  if (!filePath) return false;
  return authorizedPaths[scope].has(normalizeKey(filePath));
}

export function clearAuthorizedPaths(scope?: AuthorizedPathScope): void {
  if (scope) {
    authorizedPaths[scope].clear();
    return;
  }
  for (const key of Object.keys(authorizedPaths) as AuthorizedPathScope[]) {
    authorizedPaths[key].clear();
  }
}

/** Reject names containing path separators, drive prefixes, or dot segments. */
export function assertSafeBasename(name: string, label = 'name'): void {
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    path.basename(name) !== name ||
    path.win32.basename(name) !== name ||
    name.includes('\0')
  ) {
    throw new Error(`Invalid ${label}: choose a name without path separators.`);
  }
}

async function canonicalizeExistingOrParent(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    // Target does not exist yet (e.g. destination of rename/build) — resolve
    // the nearest existing ancestor so symlinked parent dirs cannot escape.
    const parent = path.dirname(resolved);
    try {
      return path.join(await fs.realpath(parent), path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

/**
 * True when `targetPath` resolves strictly inside `rootDir` (following symlinks
 * on both `rootDir` and `targetPath` / its parent directory).
 */
export async function isPathInside(rootDir: string, targetPath: string): Promise<boolean> {
  if (!rootDir || !targetPath) return false;
  const canonicalRoot = await canonicalizeExistingOrParent(rootDir);
  const canonicalTarget = await canonicalizeExistingOrParent(targetPath);
  const rel = path.relative(
    HOST === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot,
    HOST === 'win32' ? canonicalTarget.toLowerCase() : canonicalTarget,
  );
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Ensures `filePath` is strictly inside `rootDir`, has an allowed extension,
 * and (when `mustBeExistingFile` is true) is a regular file rather than a
 * directory or symlink.
 */
export async function assertFileInsideDir(
  rootDir: string,
  filePath: string,
  allowedExtensions: readonly string[],
  options: { mustBeExistingFile?: boolean; label?: string } = {},
): Promise<string> {
  const label = options.label ?? 'file';
  const ext = path.extname(filePath).toLowerCase();
  if (!allowedExtensions.includes(ext)) {
    throw new Error(`Unsupported ${label} extension "${ext || '(none)'}".`);
  }
  if (!(await isPathInside(rootDir, filePath))) {
    throw new Error(`Refused to access ${label} outside its managed directory.`);
  }
  const resolved = path.resolve(filePath);
  if (options.mustBeExistingFile) {
    const stat = await fs.lstat(resolved);
    if (!stat.isFile()) {
      throw new Error(`Refused to operate on non-file ${label}.`);
    }
  }
  return resolved;
}
