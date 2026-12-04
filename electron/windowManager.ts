import { BrowserWindow, session } from 'electron';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { logger } from './logger';
import { DependencyManager } from './dependencyManager';
import { VapourSynthScriptGenerator } from './scriptGenerator';
import { TemplateManager } from './templateManager';
import { PluginInstaller } from './pluginInstaller';

export interface WindowManagers {
  dependencyManager: DependencyManager;
  scriptGenerator: VapourSynthScriptGenerator;
  templateManager: TemplateManager;
  pluginInstaller: PluginInstaller;
}

export class WindowManager {
  private window: BrowserWindow | null = null;
  private managers: WindowManagers | null = null;

  createWindow(): BrowserWindow {
    logger.info('Creating main window');
    
    this.window = new BrowserWindow({
      width: 1200,
      height: 800,
      minWidth: 900,
      minHeight: 600,
      // ink-950 — matches body in src/index.css so there is no flash of a
      // different colour before the renderer paints.
      backgroundColor: '#0e0f10',
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        preload: path.join(__dirname, 'preload.js')
      },
      frame: true,
      titleBarStyle: 'default',
      autoHideMenuBar: true
    });

    const isDev = process.env.NODE_ENV === 'development';
    const indexPath = path.join(__dirname, '../renderer/index.html');
    const allowedProdUrl = pathToFileURL(path.resolve(indexPath)).href;

    // Deny all child BrowserWindow popups; external links must go through
    // window.electronAPI.openExternal so they open in the system browser.
    this.window.webContents.setWindowOpenHandler(({ url }) => {
      logger.warn(`Blocked unexpected window.open navigation: ${url}`);
      return { action: 'deny' };
    });

    // Block any in-window navigation away from the app's own entry page so
    // remote content can never inherit the attached preload bridge.
    this.window.webContents.on('will-navigate', (event, targetUrl) => {
      const allowed = isDev
        ? targetUrl.startsWith('http://localhost:5173/') || targetUrl === 'http://localhost:5173'
        : targetUrl === allowedProdUrl || targetUrl.startsWith(`${allowedProdUrl}#`) || targetUrl.startsWith(`${allowedProdUrl}?`);
      if (!allowed) {
        logger.warn(`Blocked unexpected in-window navigation: ${targetUrl}`);
        event.preventDefault();
      }
    });

    // Enforce a strict Content-Security-Policy header on document responses.
    const csp = isDev
      ? "default-src 'self' http://localhost:5173; script-src 'self' 'unsafe-inline' 'unsafe-eval' http://localhost:5173; style-src 'self' 'unsafe-inline' http://localhost:5173; img-src 'self' data: blob: http://localhost:5173; media-src 'self' video: blob: http://localhost:5173; font-src 'self' data: http://localhost:5173; connect-src 'self' http://localhost:5173 ws://localhost:5173; object-src 'none'; base-uri 'self'; form-action 'none'"
      : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' video: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'";
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [csp],
        },
      });
    });

    if (isDev) {
      logger.info('Loading development URL: http://localhost:5173');
      this.window.loadURL('http://localhost:5173');
      this.window.webContents.openDevTools();
    } else {
      logger.info(`Loading production file: ${indexPath}`);
      this.window.loadFile(indexPath);
    }

    this.window.on('closed', () => {
      logger.info('Main window closed');
      this.window = null;
      this.managers = null;
    });

    // Fix for Windows focus issues - force focus to webContents when window gains focus
    // This prevents input fields from becoming unresponsive after dialogs or Alt+Tab
    this.window.on('focus', () => {
      if (this.window && !this.window.isDestroyed()) {
        // Small delay to ensure the window is fully focused
        setTimeout(() => {
          if (this.window && !this.window.isDestroyed()) {
            this.window.webContents.focus();
          }
        }, 100);
      }
    });

    // Also handle the 'show' event for when window is shown after being hidden
    this.window.on('show', () => {
      if (this.window && !this.window.isDestroyed()) {
        setTimeout(() => {
          if (this.window && !this.window.isDestroyed()) {
            this.window.webContents.focus();
          }
        }, 100);
      }
    });

    // Initialize managers
    this.managers = {
      dependencyManager: new DependencyManager(this.window),
      scriptGenerator: new VapourSynthScriptGenerator(),
      templateManager: new TemplateManager(),
      pluginInstaller: new PluginInstaller(this.window)
    };

    logger.info('Managers initialized');

    // Initialize default templates
    this.managers.templateManager.createDefaultTemplates().catch(err => {
      logger.error('Error creating default templates:', err);
    });

    return this.window;
  }

  getWindow(): BrowserWindow | null {
    return this.window;
  }

  getManagers(): WindowManagers | null {
    return this.managers;
  }
}
