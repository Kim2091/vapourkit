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
import { LOCK_DIR_NAME, SWAP_LOCK_WAIT_MS, acquireInstanceLock, isLockRetry, startedBySwap, withUserDataAt, type LockRequest } from './instanceLock';
import { resolveDataDir } from './constants';
import { SWAP_DIR_NAME } from './portableSwap';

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

// ============================================================================
// ONE INSTANCE PER DATA FOLDER (instanceLock.ts)
// ============================================================================

let started = false;
/** before-quit has run: the window is gone or going. */
let quitting = false;

/** Takes the data folder's lock; a start by the portable update's swap waits for it. */
function claimDataFolder(): Promise<boolean> {
  const lockDir = path.join(resolveDataDir(), LOCK_DIR_NAME);
  const bySwap = app.isPackaged && HOST === 'win32'
    && startedBySwap(path.join(path.dirname(app.getPath('exe')), SWAP_DIR_NAME));
  return acquireInstanceLock({
    request: retry => withUserDataAt(app, lockDir, () => app.requestSingleInstanceLock({ vapourkitLockRetry: retry } satisfies LockRequest)),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    now: () => Date.now(),
    log: message => logger.info(message),
  }, bySwap ? SWAP_LOCK_WAIT_MS : 0);
}

// A second start on this data folder: bring this one to the front, once per
// start (a start by the update keeps retrying the lock while it waits).
app.on('second-instance', (_event, _argv, _workingDirectory, additionalData) => {
  const window = windowManager.getWindow();
  if (!window || window.isDestroyed()) {
    if (quitting) {
      // Still on the way out, holding the data folder: let it go now, so
      // the next start can run.
      logger.warn('Another start while this one is quitting; exiting now');
      app.exit(0);
    }
    return;
  }
  if (isLockRetry(additionalData)) return;
  logger.info('Another start on this data folder; showing this window instead');
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
});

claimDataFolder().then(locked => {
  if (!locked) {
    logger.info('Vapourkit is already running on this data folder; showing that window and exiting');
    app.exit(0);
    return;
  }
  start();
}, error => {
  // Never block the app over the lock itself.
  logger.error('Could not take the data folder lock; starting anyway:', error);
  start();
});

function start(): void {
  if (started) return;
  started = true;

  // Load config
  configManager.load().then(() => {
    logger.setMainWindow(windowManager.getWindow());
    logger.info('Config loaded');
    // Settings that could not be read are never reset silently.
    const problem = configManager.getLoadProblem();
    if (problem) addStartupNotice(configLoadNotice(problem, CONFIG_FILE));
    void verifyChosenGpu();
  });

  void app.whenReady().then(() => startWindow());
}

// ============================================================================
// APP LIFECYCLE
// ============================================================================

function startWindow(): void {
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
}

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
  // Something still open (a message box on its own thread, a child process
  // that ignores the stop) must not keep a windowless Vapourkit running and
  // holding the data folder.
  setTimeout(() => {
    logger.warn('Still running 10 s after the last window closed; exiting');
    app.exit(0);
  }, 10_000);
});

app.on('before-quit', () => {
  quitting = true;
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
