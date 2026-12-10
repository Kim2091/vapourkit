// electron/windowDialog.ts — message boxes that close with their window.
//
// An asynchronous message box on Windows runs on a thread of its own. When
// its window was closed while the box was still open (the "Update not
// installed" message after a rollback, say), the box outlived it, and the
// app could not finish quitting: Vapourkit stayed running with no window,
// holding the data folder. A box shown with this closes when its window does.

import { dialog, type BrowserWindow, type MessageBoxOptions, type MessageBoxReturnValue } from 'electron';

export function showMessageBoxClosingWithWindow(window: BrowserWindow, options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
  const controller = new AbortController();
  const close = () => controller.abort();
  window.once('close', close);
  window.once('closed', close);
  return dialog.showMessageBox(window, { ...options, signal: controller.signal }).finally(() => {
    window.removeListener('close', close);
    window.removeListener('closed', close);
  });
}
