import { dialog } from 'electron';
import { z } from 'zod';
import { handleValidated } from './ipcValidation';
import { importAvsPlugin, listAvsPlugins, openAvsPluginsFolder, removeAvsPlugin } from './avsPlugins';

export function registerAvsPluginHandlers(): void {
  handleValidated('avs-plugins-list', z.undefined(), () => listAvsPlugins());
  handleValidated('avs-plugins-import', z.string().min(1).max(1024), importAvsPlugin);
  handleValidated('avs-plugins-remove', z.string().min(1).max(260), removeAvsPlugin);
  handleValidated('avs-plugins-open-folder', z.undefined(), () => openAvsPluginsFolder());
  handleValidated('avs-plugins-pick-dll', z.undefined(), async () => {
    const res = await dialog.showOpenDialog({
      title: 'Select 64-bit AviSynth Plugin DLL',
      properties: ['openFile'],
      filters: [{ name: 'AviSynth Plugin DLL', extensions: ['dll'] }],
    });
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });
}
