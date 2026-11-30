// electron/platform/tools.ts
//
// Where each platform gets the external tools the app runs.

import type { Platform } from './types';

/**
 * FFmpeg and ffprobe: Windows downloads a standalone build into the data
 * folder (gyan.dev); Linux uses the distribution's, found on PATH.
 */
export function ffmpegIsBundled(platform: Platform): boolean {
  return platform === 'win32';
}

/** The command to run: the bundled file, or the bare name for PATH lookup. */
export function ffmpegCommand(platform: Platform, tool: 'ffmpeg' | 'ffprobe', bundledPath: string): string {
  return ffmpegIsBundled(platform) ? bundledPath : tool;
}
