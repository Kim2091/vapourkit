import { dialog } from 'electron';
import { handleContract } from './ipc/handle';
import { importAvsPlugin, listAvsPlugins, openAvsPluginsFolder, removeAvsPlugin, scanAvsPlugin } from './avsPlugins';

export function registerAvsPluginHandlers(): void {
  handleContract('listAvsPlugins', () => listAvsPlugins());
  handleContract('importAvsPlugin', ([dllPath]) => importAvsPlugin(dllPath));
  handleContract('scanAvsPlugin', ([filename]) => scanAvsPlugin(filename));
  handleContract('removeAvsPlugin', ([filename]) => removeAvsPlugin(filename));
  handleContract('openAvsPluginsFolder', () => openAvsPluginsFolder());
  handleContract('pickAvsPluginDll', async () => {
    const res = await dialog.showOpenDialog({
      title: 'Select 64-bit AviSynth Plugin DLL',
      properties: ['openFile'],
      filters: [{ name: 'AviSynth Plugin DLL', extensions: ['dll'] }],
    });
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });
}
