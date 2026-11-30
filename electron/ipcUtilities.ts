import { sendEvent } from './ipc/send';
import { BrowserWindow } from 'electron';
import { logger } from './logger';

/**
 * Sends progress updates for model import
 */
export function sendModelImportProgress(
  mainWindow: BrowserWindow | null,
  type: 'validating' | 'copying' | 'converting' | 'complete' | 'error',
  progress: number,
  message: string,
  enginePath?: string
) {
  sendEvent(mainWindow, 'onModelImportProgress', { type, progress, message, enginePath });
}

/**
 * Handles dialog result with cancellation check
 */
export function handleDialogResult<T>(
  result: { canceled: boolean; filePath?: string; filePaths?: string[] },
  logContext: string
): T | null {
  if (result.canceled) {
    logger.info(`${logContext} canceled`);
    return null;
  }
  
  const selectedPath = result.filePath || (result.filePaths && result.filePaths[0]);
  if (selectedPath) {
    logger.info(`${logContext} selected: ${selectedPath}`);
    return selectedPath as T;
  }
  
  return null;
}

/**
 * Formats bytes to human-readable string
 */
export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i];
}
