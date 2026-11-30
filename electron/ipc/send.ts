// electron/ipc/send.ts
//
// Sends an event the contract declares (ipcEvents in contract.ts) to the
// renderer. The payload's type comes from the table, and a window that is
// gone or not there yet is skipped rather than thrown on.

import type { BrowserWindow, WebContents } from 'electron';
import { ipcEvents, type EventName, type EventPayload } from './contract';

export function sendEvent<K extends EventName>(
  target: BrowserWindow | WebContents | null | undefined,
  name: K,
  payload: EventPayload<K>,
): void {
  if (!target || target.isDestroyed()) return;
  const contents = 'webContents' in target ? target.webContents : target;
  if (contents.isDestroyed()) return;
  contents.send(ipcEvents[name].channel, payload);
}
