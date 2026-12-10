import * as path from 'path';
import { shell } from 'electron';

import { PATHS } from './constants';
import { CONFIG_FILE, configManager } from './configManager';
import { startupNoticesSettled } from './startupNotices';
import type { SettingsResetInfo } from './ipc/types';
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
    settingsReset: settingsResetInfo(),
  });

  // After the startup notices (a "Settings reset" one, say) are closed, so
  // the update notice opens after them rather than under them.
  handleContract('getUpdateReport', async () => {
    await startupNoticesSettled();
    return snapshot();
  });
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

/** Settings that started from the defaults this session, for the update notice; null when they loaded. */
export function settingsResetInfo(): SettingsResetInfo | null {
  const problem = configManager.getSessionLoadProblem();
  return problem ? { setAsideTo: problem.setAsideTo, configFile: CONFIG_FILE } : null;
}
