// electron/preload.ts
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { ipcContract, ipcEvents, type ContractApi, type EventApi } from './ipc/contract';
import { capabilitiesFor } from './platform/capabilities';
import { hostPlatform } from './platform/types';

// The methods ipc/contract.ts declares, one invoke (or sendSync) each. (This
// file is bundled - scripts/bundlePreload.mjs - since a sandboxed preload
// cannot require the app's own modules.)
const contractApi = Object.fromEntries(
  Object.entries(ipcContract).map(([method, entry]) => [
    method,
    'sync' in entry && entry.sync
      ? (...args: unknown[]) => ipcRenderer.sendSync(entry.channel, ...args)
      : (...args: unknown[]) => ipcRenderer.invoke(entry.channel, ...args),
  ]),
) as ContractApi;

// One subscription per event ipc/contract.ts declares; each returns its
// unsubscribe.
const eventApi = Object.fromEntries(
  Object.entries(ipcEvents).map(([name, { channel }]) => [
    name,
    (callback: (payload: unknown) => void) => {
      const listener = (_event: unknown, payload: unknown) => callback(payload);
      ipcRenderer.on(channel, listener);
      return () => { ipcRenderer.removeListener(channel, listener); };
    },
  ]),
) as EventApi;

contextBridge.exposeInMainWorld('electronAPI', {
  ...contractApi,
  ...eventApi,
  capabilities: capabilitiesFor(hostPlatform(process.platform)),
  getFilePathFromFile: (file: File) => webUtils.getPathForFile(file),
});

// Preload is the one main-process file that runs in a renderer, and the
// electron tsconfig has no DOM lib — deliberately, so nothing else in main
// can reach for a browser global by accident. Declaring the one method used
// here keeps that guard in place.
declare const window: {
  postMessage(message: unknown, targetOrigin: string, transfer?: unknown[]): void;
};

// The playback port, handed to the page rather than to the bridge.
//
// contextBridge cannot carry a MessagePort, and routing frames through it as
// plain callbacks would copy every one into the main world. window.postMessage
// with a transfer list is the documented way across, and it is the only copy
// this path avoids — the main-to-renderer hop clones either way.
//
// Nothing is validated here on purpose: this is a relay. src/utils/previewPort
// checks the source, the channel and the token before it takes the port.
ipcRenderer.on('preview-port', (event, message: { token: string }) => {
  window.postMessage({ channel: 'vk-preview-port', token: message?.token }, '*', event.ports);
});
