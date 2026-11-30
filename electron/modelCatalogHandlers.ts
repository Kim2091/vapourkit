import { handleContract } from './ipc/handle';
import { listCatalogModels, installCatalogModel } from './modelCatalogInstaller';

export function registerModelCatalogHandlers(): void {
  handleContract('listCatalogModels', () => listCatalogModels());
  handleContract('installCatalogModel', ([request]) =>
    installCatalogModel(request.id, request.version, request.experimental, request.accepted));
}
