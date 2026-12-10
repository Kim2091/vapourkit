// electron/startupNotices.ts — warnings found before the window can show them.
//
// Some problems are found while the app starts, before the main window has
// loaded (settings that could not be read, for one). Silently carrying on
// with defaults looks to the user like their settings vanished, so each is
// shown as a warning dialog once the window has loaded, one after another.

import type { BrowserWindow } from 'electron';
import { showMessageBoxClosingWithWindow } from './windowDialog';
import { logger } from './logger';

export interface StartupNotice {
  title: string;
  message: string;
  detail: string;
}

const queued: StartupNotice[] = [];
let target: BrowserWindow | null = null;
let ready = false;
let showing = false;
let waiting: (() => void)[] = [];

/**
 * Resolves once every startup notice queued so far has been shown and
 * closed (at once when there are none), so what opens after them (the
 * update notice) is read after them, not under them.
 */
export function startupNoticesSettled(): Promise<void> {
  if (isSettled()) return Promise.resolve();
  return new Promise(resolve => waiting.push(resolve));
}

const isSettled = () => !showing && (queued.length === 0 || !target || target.isDestroyed());

function wakeIfSettled(): void {
  if (!isSettled()) return;
  const wake = waiting;
  waiting = [];
  for (const resolve of wake) resolve();
}

/** Shows the notice once the main window has loaded (at once if it has). */
export function addStartupNotice(notice: StartupNotice): void {
  logger.warn(`${notice.title}: ${notice.message} ${notice.detail}`);
  queued.push(notice);
  void flush();
}

/** The window the notices are shown over, from when it has loaded. */
export function showStartupNoticesIn(window: BrowserWindow): void {
  target = window;
  window.webContents.once('did-finish-load', () => {
    ready = true;
    void flush();
  });
  // Nothing more can be shown once it is gone: nobody waits for that.
  window.once('closed', () => wakeIfSettled());
}

async function flush(): Promise<void> {
  if (showing || !ready || !target) return;
  showing = true;
  try {
    while (queued.length > 0 && target && !target.isDestroyed()) {
      const notice = queued.shift()!;
      try {
        await showMessageBoxClosingWithWindow(target, { type: 'warning', title: notice.title, message: notice.message, detail: notice.detail });
      } catch (error) {
        // Logged when it was queued; the next one is still shown.
        logger.warn('Could not show a startup notice:', error);
      }
    }
  } finally {
    showing = false;
    wakeIfSettled();
  }
}
