import type { BrowserWindow } from 'electron';
import { handleContract } from './ipc/handle';
import { sendEvent } from './ipc/send';
import { cancelCatalogInstall, installCatalogModel, listCatalogModels } from './modelCatalogInstaller';

export function registerModelCatalogHandlers(mainWindow: BrowserWindow | null): void {
  handleContract('listCatalogModels', () => listCatalogModels());
  handleContract('installCatalogModel', ([request]) =>
    installCatalogModel(request.id, request.version, request.experimental, request.accepted,
      progress => sendEvent(mainWindow, 'onCatalogInstallProgress', progress)));
  handleContract('cancelCatalogInstall', () => { cancelCatalogInstall(); });
}
