import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const dialogs = vi.hoisted(() => ({ open: [] as { title: string; closed: boolean; close: () => void }[] }));

vi.mock('electron', () => ({
  dialog: {
    showMessageBox: vi.fn((_window: unknown, options: { title: string; signal?: AbortSignal }) => new Promise<{ response: number }>(resolve => {
      const entry = { title: options.title, closed: false, close: () => { entry.closed = true; resolve({ response: 0 }); } };
      dialogs.open.push(entry);
      // Electron closes the box when the signal aborts, as if cancelled.
      options.signal?.addEventListener('abort', () => entry.close());
    })),
  },
}));
vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

/** A stand-in for the main window: did-finish-load on its webContents, closed on itself. */
function fakeWindow() {
  const window = new EventEmitter() as EventEmitter & { webContents: EventEmitter; isDestroyed: () => boolean; destroyed: boolean };
  window.webContents = new EventEmitter();
  window.destroyed = false;
  window.isDestroyed = () => window.destroyed;
  return window;
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

describe('startup notices', () => {
  beforeEach(() => {
    vi.resetModules();
    dialogs.open = [];
  });

  it('are settled at once when there are none', async () => {
    const notices = await import('./startupNotices');
    notices.showStartupNoticesIn(fakeWindow() as never);
    await expect(notices.startupNoticesSettled()).resolves.toBeUndefined();
  });

  it('hold the update notice back until the Settings reset message is closed', async () => {
    const notices = await import('./startupNotices');
    const window = fakeWindow();
    notices.showStartupNoticesIn(window as never);
    notices.addStartupNotice({ title: 'Settings reset', message: 'm', detail: 'd' });
    let settled = false;
    void notices.startupNoticesSettled().then(() => { settled = true; });
    await tick();
    // Queued before the window has loaded: not shown, and not settled.
    expect(dialogs.open).toHaveLength(0);
    expect(settled).toBe(false);

    window.webContents.emit('did-finish-load');
    await tick();
    expect(dialogs.open.map(d => d.title)).toEqual(['Settings reset']);
    expect(settled).toBe(false);

    dialogs.open[0].close();
    await tick();
    expect(settled).toBe(true);
  });

  it('do not keep anyone waiting once the window is gone', async () => {
    const notices = await import('./startupNotices');
    const window = fakeWindow();
    notices.showStartupNoticesIn(window as never);
    notices.addStartupNotice({ title: 'Settings reset', message: 'm', detail: 'd' });
    let settled = false;
    void notices.startupNoticesSettled().then(() => { settled = true; });
    window.destroyed = true;
    window.emit('closed');
    await tick();
    expect(settled).toBe(true);
  });

  it('close with the window, so a closed window can never leave a message box keeping the app running', async () => {
    const notices = await import('./startupNotices');
    const window = fakeWindow();
    notices.showStartupNoticesIn(window as never);
    notices.addStartupNotice({ title: 'Settings reset', message: 'm', detail: 'd' });
    window.webContents.emit('did-finish-load');
    await tick();
    expect(dialogs.open[0].closed).toBe(false);
    window.emit('close');
    await tick();
    expect(dialogs.open[0].closed).toBe(true);
    expect(window.listenerCount('close')).toBe(0);
  });
});
