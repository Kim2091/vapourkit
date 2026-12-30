// electron/platform/tools.ts
//
// Where each platform gets the external tools the app runs.

import type { Platform } from './types';

/**
 * FFmpeg and ffprobe come from the pinned build setup downloads into the
 * data folder (ffmpegBuild.ts), on both platforms. Until it is there - an
 * update that could not download it yet, or a Linux machine with no build
 * pinned - Linux uses the distribution's, found on PATH. Windows never
 * borrows an ffmpeg from PATH: it could be any build. macOS does as Linux does.
 */
export function ffmpegFallsBackToPath(platform: Platform): boolean {
  return platform !== 'win32';
}
