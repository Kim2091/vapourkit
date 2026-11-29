import { z } from 'zod';
import { handleValidated } from './ipcValidation';
import {
  installRepositoryPackage,
  listRepository,
  lookupRepositoryPackage,
  uninstallRepositoryPackage,
} from './filterRepository';

export function registerFilterRepositoryHandlers(): void {
  handleValidated('filter-repository-list', z.boolean(), listRepository);
  handleValidated('filter-repository-lookup', z.string().min(1).max(200), lookupRepositoryPackage);
  handleValidated('filter-repository-install', z.string().min(1).max(300), installRepositoryPackage);
  handleValidated('filter-repository-uninstall', z.string().min(1).max(300), uninstallRepositoryPackage);
}
