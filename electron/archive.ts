// electron/archive.ts
import * as fs from 'fs-extra';
import * as _7z from '7zip-min';

/** What 7-Zip prints when the archive is still held open, by a download or a virus scan. */
export function isArchiveLockedError(message: string): boolean {
  return message.includes('Can not open the file as archive')
    || message.includes('The process cannot access the file because it is being used by another process')
    || message.includes("Can't open as archive");
}

function isSymlinkAttr(attr: string | undefined): boolean {
  if (!attr) return false;
  for (const token of attr.trim().split(/\s+/)) {
    // POSIX mode string starting with 'l' (e.g. lrwxrwxrwx)
    if (/^l[rwxstST-]{9}$/.test(token)) return true;
    // 7-Zip DOS/Windows attributes (5-char field like D...L or ....L where L = reparse point / symlink)
    if (/^[DRHSAL.]{1,6}$/.test(token) && token.includes('L')) return true;
  }
  return false;
}

/**
 * Validates archive entries before extraction to prevent Zip-Slip path
 * traversal (absolute paths, drive letters, `..` segments) and symlink attacks.
 */
export function validateArchiveEntries(entries: ReadonlyArray<{ name?: string; attr?: string }>): void {
  for (const entry of entries) {
    const raw = entry.name ?? '';
    if (!raw) continue;
    if (raw.includes('\0')) {
      throw new Error(`Refused archive entry containing NUL byte: "${raw}"`);
    }
    if (raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw)) {
      throw new Error(`Refused archive entry with absolute path: "${raw}"`);
    }
    const segments = raw.split(/[/\\]/);
    if (segments.some(seg => seg === '..')) {
      throw new Error(`Refused archive entry with path traversal: "${raw}"`);
    }
    if (isSymlinkAttr(entry.attr)) {
      throw new Error(`Refused symlink entry in archive: "${raw}"`);
    }
  }
}

export interface Extract7zOptions {
  /** Leaves files that already exist in the destination as they are (7-Zip -aos). */
  skipExisting?: boolean;
  /** Attempts in all, for an archive that is still locked. */
  attempts?: number;
  retryDelayMs?: number;
  /** Called before each wait for a locked archive. */
  onLockedRetry?: (attempt: number, attempts: number) => void;
}

/**
 * Extracts an archive with 7-Zip after pre-inspecting its entries for Zip-Slip
 * traversal and symlinks, retrying while the archive is locked.
 */
export async function extract7z(archivePath: string, outputPath: string, options: Extract7zOptions = {}): Promise<void> {
  const attempts = options.attempts ?? 5;
  const retryDelayMs = options.retryDelayMs ?? 2000;
  await fs.ensureDir(outputPath);

  for (let attempt = 1; ; attempt++) {
    try {
      const entries = await _7z.list(archivePath);
      if (Array.isArray(entries)) {
        validateArchiveEntries(entries);
      }
      if (options.skipExisting) {
        await _7z.cmd(['x', archivePath, `-o${outputPath}`, '-aos', '-y']);
      } else {
        await _7z.unpack(archivePath, outputPath);
      }
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= attempts || !isArchiveLockedError(message)) throw error;
      options.onLockedRetry?.(attempt, attempts);
      await new Promise(resolve => setTimeout(resolve, retryDelayMs));
    }
  }
}
