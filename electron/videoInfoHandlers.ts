// electron/videoInfoHandlers.ts
//
// IPC for reading a source video's metadata (indexing it with BestSource,
// with progress). Split out of videoHandlers.ts.

import { BrowserWindow } from 'electron';
import * as path from 'path';
import * as fs from 'fs-extra';
import { logger } from './logger';
import { extractVideoMetadata, getVideoFrameCount } from './videoUtils';
import { formatBytes } from './ipcUtilities';
import { handleContract } from './ipc/handle';
import type { SourceVideoInfo } from './ipc/contract';

export function registerVideoInfoHandlers(mainWindow: BrowserWindow | null) {
  handleContract('getVideoInfo', async ([filePath]) => {
    logger.info(`Getting video info for: ${filePath}`);
    try {
      const stats = await fs.stat(filePath);
      const metadata = await extractVideoMetadata(filePath);

      // Stream BestSource indexing progress to the renderer
      const onProgress = (percentage: number) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('video-index-progress', { percentage, complete: false });
        }
      };

      let frameCount: number | undefined;
      try {
        frameCount = await getVideoFrameCount(filePath, onProgress);
      } finally {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('video-index-progress', { percentage: 100, complete: true });
        }
      }

      const info: SourceVideoInfo = {
        path: filePath,
        name: path.basename(filePath),
        size: stats.size,
        sizeFormatted: formatBytes(stats.size),
        resolution: metadata.resolution,
        fps: metadata.fps,
        pixelFormat: metadata.pixelFormat,
        codec: metadata.codec,
        container: metadata.container,
        scanType: metadata.scanType,
        colorSpace: metadata.colorSpace,
        duration: metadata.duration,
        frameCount: frameCount,
        tracks: metadata.tracks,
      };

      logger.info(`Video info: ${info.name}, ${info.sizeFormatted}, ${metadata.resolution || 'unknown resolution'}, ${metadata.fps ? metadata.fps + ' fps' : 'unknown fps'}, ${metadata.pixelFormat || 'unknown format'}${frameCount ? `, ${frameCount} frames` : ''}`);
      return info;
    } catch (error) {
      logger.error('Error getting video info:', error);
      // Inner finally already sent the terminal event if frame counting started.
      // Earlier failures (stat/metadata) happen before the renderer shows any
      // progress UI, so no terminal event is required.
      throw error;
    }
  });

}
