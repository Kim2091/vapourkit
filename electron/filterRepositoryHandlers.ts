import { handleContract } from './ipc/handle';
import {
  installRepositoryPackage,
  listRepository,
  lookupRepositoryPackage,
  uninstallRepositoryPackage,
} from './filterRepository';

export function registerFilterRepositoryHandlers(): void {
  handleContract('listFilterRepository', ([refresh]) => listRepository(refresh));
  handleContract('lookupRepositoryFilter', ([name]) => lookupRepositoryPackage(name));
  handleContract('installRepositoryFilter', ([id]) => installRepositoryPackage(id));
  handleContract('uninstallRepositoryFilter', ([id]) => uninstallRepositoryPackage(id));
}
