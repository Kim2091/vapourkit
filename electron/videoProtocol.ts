// electron/videoProtocol.ts
//
// The `video:` scheme the renderer plays completed renders through, streamed
// from disk instead of loaded into memory.
//
// URL shape: video://file/<encodeURIComponent(path)>?t=<cache buster>. The
// whole path is one encoded segment, so a Windows path (C:\..., \\server\...)
// never has to survive URL parsing as a host and a drive letter, and `%`, `?`,
// `#` and `\` in Linux file names come through as they are.
//
// Range requests are answered here rather than handed to net.fetch on a
// file: URL, so seeking in the <video> element does not depend on how a given
// Electron release serves ranges for file:.

import * as fs from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import { isAuthorizedPath } from './pathSecurity';

export const VIDEO_SCHEME = 'video';
const HOST = 'file';

/** The URL the renderer puts in a <video> src for this file. */
export function videoUrlFor(filePath: string, cacheBuster: string | number = Date.now()): string {
  return `${VIDEO_SCHEME}://${HOST}/${encodeURIComponent(filePath)}?t=${cacheBuster}`;
}

/** The file path a video: URL names, or null when it is not one of ours. */
export function videoPathFromUrl(url: string): string | null {
  const prefix = `${VIDEO_SCHEME}://${HOST}/`;
  if (!url.startsWith(prefix)) return null;
  let encoded = url.slice(prefix.length);
  const end = encoded.search(/[?#]/);
  if (end !== -1) encoded = encoded.slice(0, end);
  try {
    const decoded = decodeURIComponent(encoded);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

export interface ByteRange {
  start: number;
  /** Inclusive. */
  end: number;
}

/**
 * The single byte range a Range header asks for, clamped to the file;
 * 'unsatisfiable' for a range past the end; null to send the whole file
 * (no header, a malformed one, or several ranges, which <video> never asks for).
 */
export function parseRange(header: string | null, size: number): ByteRange | 'unsatisfiable' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;
  if (match[1] === '') {
    // Suffix range: the last N bytes.
    const length = Number(match[2]);
    if (length === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - length), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (start >= size || end < start) return 'unsatisfiable';
  return { start, end };
}

const CONTENT_TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
};

function contentType(filePath: string): string | null {
  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? null;
}

/** Answers one video: request for an explicitly authorized video file. */
export async function handleVideoRequest(request: Request): Promise<Response> {
  const filePath = videoPathFromUrl(request.url);
  if (!filePath) return new Response('Bad video URL', { status: 400 });

  const mime = contentType(filePath);
  if (!mime || !isAuthorizedPath('video-playback', filePath)) {
    return new Response('Forbidden', { status: 403 });
  }

  let size: number;
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return new Response('Not a file', { status: 404 });
    size = stat.size;
  } catch {
    return new Response('Not found', { status: 404 });
  }

  const headers = new Headers({
    'Accept-Ranges': 'bytes',
    'Content-Type': mime,
    'Cache-Control': 'no-store',
  });
  const range = parseRange(request.headers.get('Range'), size);
  if (range === 'unsatisfiable') {
    headers.set('Content-Range', `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }

  const { start, end } = range ?? { start: 0, end: size - 1 };
  headers.set('Content-Length', String(size === 0 ? 0 : end - start + 1));
  if (range) headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  const body = request.method === 'HEAD' || size === 0
    ? null
    : Readable.toWeb(fs.createReadStream(filePath, { start, end })) as ReadableStream<Uint8Array>;
  return new Response(body, { status: range ? 206 : 200, headers });
}
