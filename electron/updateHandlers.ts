import { shell } from 'electron';
import { checkForUpdates, getReleasesPageUrl } from './updateChecker';
import { downloadUpdate, getUpdateMode, installUpdate } from './appUpdater';
import { handleContract } from './ipc/handle';
import { logger } from './logger';

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');

/**
 * Registers IPC handlers for update operations (contract: ipc/contract.ts).
 */
export function registerUpdateHandlers(): void {
  handleContract('checkForUpdates', async () => {
    try {
      const mode = getUpdateMode();
      if (mode === 'off') {
        logger.info('Update checks are turned off for this copy');
        return { success: true, data: { available: false, currentVersion: '', latestVersion: '', releaseUrl: '', changelog: '', publishedAt: '', mode } };
      }
      const updateInfo = await checkForUpdates();
      return { success: true, data: { ...updateInfo, mode } };
    } catch (error) {
      logger.error('Error checking for updates:', error);
      return { success: false, error: errorMessage(error) };
    }
  });

  handleContract('openReleasesPage', async () => {
    try {
      await shell.openExternal(getReleasesPageUrl());
      return { success: true };
    } catch (error) {
      logger.error('Error opening releases page:', error);
      return { success: false, error: errorMessage(error) };
    }
  });

  // The contract only lets through Vapourkit's own release pages.
  handleContract('openReleaseUrl', async ([url]) => {
    try {
      await shell.openExternal(url);
      return { success: true };
    } catch (error) {
      logger.error('Error opening release URL:', error);
      return { success: false, error: errorMessage(error) };
    }
  });

  // Download the update the last check found (see appUpdater.ts); progress
  // arrives as 'update-download-progress' events.
  handleContract('downloadUpdate', (_args, event) => downloadUpdate(event.sender));

  // Restart into the installer, or show the verified portable archive.
  handleContract('installUpdate', () => installUpdate());

  logger.info('Update handlers registered');
}
