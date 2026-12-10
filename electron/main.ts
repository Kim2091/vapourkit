import './asarFix'; // Must be first — fixes 7zip-bin path before any module imports 7zip-min
import { app, dialog, protocol } from 'electron';
import * as path from 'path';
import { logger } from './logger';
import { CONFIG_FILE, configLoadNotice, configManager } from './configManager';
import { addStartupNotice, showStartupNoticesIn } from './startupNotices';
import { WindowManager } from './windowManager';
import { registerAllIpcHandlers } from './ipcRegistry';
import { cancelActiveModelOperation } from './modelHandlers';
import { cancelAllVideoProcessing } from './videoHandlers';
import { stopAllAlignments } from './alignHandlers';
import { shutdownDiscordRichPresence } from './discordRichPresence';
import { handleVideoRequest, VIDEO_SCHEME } from './videoProtocol';
import { HOST } from './platform/host';
import { settlePortableSwap } from './appUpdater';
import { verifyChosenGpu } from './configHandlers';

// ============================================================================
// INITIALIZATION
// ============================================================================

const windowManager = new WindowManager();

// Keep Windows' portable install behaviour. AppImages are mounted read-only,
// so Linux must retain Electron's XDG-backed userData location.
if (app.isPackaged && HOST === 'win32') {
  const portableUserDataPath = path.join(path.dirname(app.getPath('exe')), 'data', 'user-data');
  app.setPath('userData', portableUserDataPath);
  logger.info(`Using portable userData path: ${portableUserDataPath}`);
}

// The completed-video player's scheme. `stream` lets <video> seek through
// range requests; it must be declared before the app is ready.
// Deliberately omits `supportFetchAPI` so renderer JS cannot fetch arbitrary paths.
protocol.registerSchemesAsPrivileged([
  { scheme: VIDEO_SCHEME, privileges: { stream: true } },
]);

// Load config
configManager.load().then(() => {
  logger.setMainWindow(windowManager.getWindow());
  logger.info('Config loaded');
  // Settings that could not be read are never reset silently.
  const problem = configManager.getLoadProblem();
  if (problem) addStartupNotice(configLoadNotice(problem, CONFIG_FILE));
  void verifyChosenGpu();
});

// ============================================================================
// APP LIFECYCLE
// ============================================================================

app.whenReady().then(() => {
  logger.info('App ready, registering protocols');
  
  protocol.handle(VIDEO_SCHEME, handleVideoRequest);

  // Create the main window
  const mainWindow = windowManager.createWindow();
  showStartupNoticesIn(mainWindow);
  settlePortableSwap(mainWindow);
  const managers = windowManager.getManagers();

  // Register all IPC handlers
  if (managers) {
    registerAllIpcHandlers(
      mainWindow,
      managers.dependencyManager,
      managers.scriptGenerator,
      managers.templateManager,
      managers.pluginInstaller
    );
    logger.info('All IPC handlers registered');
  }
});

// ============================================================================
// ERROR HANDLING
// ============================================================================

// Global error handler for main process
process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception:', error);
  // Removed dialog.showErrorBox to prevent focus stealing issues
  // Critical errors are logged and can be reviewed in log files
});

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled rejection:', reason);
  // Removed dialog.showErrorBox to prevent focus stealing issues
  // Critical errors are logged and can be reviewed in log files
});

// ============================================================================
// APP LIFECYCLE EVENTS
// ============================================================================

app.on('window-all-closed', () => {
  logger.info('All windows closed');
  // Quit with the last window (macOS, where apps stay open, is not a target).
  logger.info('Quitting application');
  app.quit();
});

app.on('before-quit', () => {
  logger.info('App quitting, cleaning up child processes');
  shutdownDiscordRichPresence();
  // Cancel any active model operations (trtexec processes)
  cancelActiveModelOperation();
  // Cancel any active video processing (vspipe, ffmpeg processes)
  cancelAllVideoProcessing();
  // Stop any side-chain alignment (python processes)
  stopAllAlignments();
});

app.on('activate', () => {
  logger.info('App activated');
  if (windowManager.getWindow() === null) {
    windowManager.createWindow();
  }
});
