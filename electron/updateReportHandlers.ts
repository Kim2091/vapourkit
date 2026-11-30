import * as path from 'path';
import { shell } from 'electron';

import { PATHS } from './constants';
import { handleContract } from './ipc/handle';
import { clearUpdateReport, markUpdateReportSeen, readUpdateReport } from './installLedger';
import {
  getMissingBundledTemplates,
  getTemplateDecisions,
  resolveTemplateDecision,
  restoreMissingBundledTemplates,
} from './templateInstaller';

/**
 * IPC for the post-update notice: what the last update did on its own, and the
 * edited filter templates it left for the user to decide about.
 */
export function registerUpdateReportHandlers() {
  const snapshot = async () => ({
    report: await readUpdateReport(),
    decisions: await getTemplateDecisions(),
  });

  handleContract('getUpdateReport', snapshot);
  handleContract('markUpdateReportSeen', () => markUpdateReportSeen());
  handleContract('clearUpdateReport', () => clearUpdateReport());
  handleContract('resolveTemplateDecision', async ([file, choice]) => {
    const { backupPath } = await resolveTemplateDecision(file, choice);
    return { backupPath, ...await snapshot() };
  });
  handleContract('getMissingBundledTemplates', () => getMissingBundledTemplates());
  handleContract('restoreMissingBundledTemplates', () => restoreMissingBundledTemplates());
  handleContract('openTemplateBackups', async () => {
    const error = await shell.openPath(path.join(PATHS.CONFIG, 'template-backups'));
    if (error) throw new Error(error);
  });
}
