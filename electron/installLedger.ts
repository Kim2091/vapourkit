// electron/installLedger.ts
//
// What this install got from us, and what the last update did to it.
//
// The ledger (installed-components.json) records the version of each thing we
// put into data\ - a digest, and the app version that put it there - so a
// later update can tell what it may replace from what the user has changed.
// Python packages need no entry: pip's dist-info already is that ledger.
//
// The update report (update-report.json) is what the post-update notice reads.
// It holds only what was done automatically. The decisions still open are
// recomputed from the ledger whenever they are asked for, so they can never
// disagree with the files on disk.

import * as path from 'path';
import * as fs from 'fs-extra';
import { PATHS } from './constants';
import { writeJsonAtomic } from './jsonFile';
import { logger } from './logger';
import type { LedgerEntry } from './templateReconcile';
import type { ScriptLedgerEntry } from './scriptSync';

export interface PluginLedgerEntry {
  /** sha256 of the bundled archive the files were extracted from */
  digest: string;
  appVersion: string;
  /** What the archive put into the plugins folder */
  files: string[];
}

export interface ModelLedgerEntry {
  version: string;
  appVersion: string;
  installedAt: string;
  author: string;
  source: string;
  license: string;
  licenseUrl: string;
  files: { path: string; sha256: string; bytes: number }[];
}

export interface InstallLedger {
  schema: 1;
  models?: Record<string, ModelLedgerEntry>;
  templates: Record<string, LedgerEntry>;
  plugins: Record<string, PluginLedgerEntry>;
  /** vs-scripts, by source (scriptSources.ts) */
  scripts: Record<string, ScriptLedgerEntry>;
  /** The last launch-time package install that failed, so launch backs off */
  packageFailure?: { at: string; specs: string[] };
  /** The package versions the last launch that finished its package check put or found in place (the lock's), by name */
  packageVersions?: Record<string, string>;
}

export type { UpdateReport } from './ipc/types';
import type { FilesBesideApp, UpdateReport } from './ipc/types';

/** What one launch did, before it is merged into the report on disk. */
export type UpdateReportDraft = Pick<UpdateReport,
  'templatesAdded' | 'templatesUpdated' | 'templatesRemoved' | 'packagesInstalled' | 'pluginsUpdated'
  | 'scriptsUpdated' | 'scriptsKept'>;

export function emptyReportDraft(): UpdateReportDraft {
  return {
    templatesAdded: [], templatesUpdated: [], templatesRemoved: [], packagesInstalled: [], pluginsUpdated: [],
    scriptsUpdated: [], scriptsKept: [],
  };
}

export function isEmptyDraft(draft: UpdateReportDraft): boolean {
  return Object.values(draft).every(list => list.length === 0);
}

const ledgerPath = () => path.join(PATHS.CONFIG, 'installed-components.json');
const reportPath = () => path.join(PATHS.CONFIG, 'update-report.json');
/**
 * Where an old portable swap left the user's files (rescueFromOldSwap), kept
 * apart from the report: it is written at startup, before the launch that
 * writes the report has got that far, and is joined to it when read.
 */
const besideAppPath = () => path.join(PATHS.CONFIG, 'update-files-beside-app.json');

export async function readLedger(): Promise<InstallLedger> {
  try {
    const ledger = await fs.readJson(ledgerPath()) as Partial<InstallLedger>;
    return {
      schema: 1,
      ...(ledger.models ? { models: ledger.models } : {}),
      templates: ledger.templates ?? {},
      plugins: ledger.plugins ?? {},
      scripts: ledger.scripts ?? {},
      ...(ledger.packageFailure ? { packageFailure: ledger.packageFailure } : {}),
      ...(ledger.packageVersions ? { packageVersions: ledger.packageVersions } : {}),
    };
  } catch (error) {
    // Absent is the normal state of an install from before the ledger. An
    // unreadable one is treated the same way: every template falls back to
    // the shipped history, which only ever errs towards asking.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn('Install ledger unreadable, rebuilding it:', error);
    }
    return { schema: 1, templates: {}, plugins: {}, scripts: {} };
  }
}

export async function writeLedger(ledger: InstallLedger): Promise<void> {
  await writeJsonAtomic(ledgerPath(), ledger);
}

/**
 * Records that the user deleted a template in the app. Only a template the
 * ledger already tracks (a built-in one) is marked; the mark is what keeps
 * launch from putting it back. A template of their own has no entry to mark.
 */
export async function markTemplateDeletedByUser(file: string): Promise<void> {
  const ledger = await readLedger();
  const entry = ledger.templates[file];
  if (!entry || entry.deletedByUser) return;
  ledger.templates[file] = { ...entry, deletedByUser: true };
  await writeLedger(ledger);
}

export async function readUpdateReport(): Promise<UpdateReport | null> {
  let report: UpdateReport;
  try {
    report = await fs.readJson(reportPath()) as UpdateReport;
  } catch {
    return null;
  }
  try {
    const beside = await fs.readJson(besideAppPath()) as { toVersion?: string; files?: FilesBesideApp };
    if (beside.files && beside.toVersion === report.toVersion) return { ...report, besideApp: beside.files };
  } catch {
    // None recorded: the update moved nothing of the user's.
  }
  return report;
}

/**
 * Records what an update did with the user's own files beside the exe (an
 * old portable swap's, rescueFromOldSwap; or the new swap's renames), for the
 * update from `fromVersion` to `toVersion`. Written at once: the confirm that
 * follows lets the swap finish, and the notice must not miss it.
 *
 * The report is started here too when this update has none yet. Otherwise
 * only a launch with a set-up data folder writes one (dependencyManager.ts),
 * so an install that was never set up, or one whose stored version is lost,
 * would update without ever saying where the user's files went.
 */
export function recordFilesBesideApp(files: FilesBesideApp, fromVersion: string | null, toVersion: string): void {
  fs.outputJsonSync(besideAppPath(), { fromVersion, toVersion, files }, { spaces: 2 });
  let existing: UpdateReport | null = null;
  try {
    existing = fs.readJsonSync(reportPath()) as UpdateReport;
  } catch {
    // None yet.
  }
  if (existing?.toVersion === toVersion) return;
  fs.outputJsonSync(reportPath(), mergedReport(existing, emptyReportDraft(), fromVersion, toVersion, false), { spaces: 2 });
}

/**
 * `existing` extended by one launch's work. `dataFolderKept`: this launch
 * found a set-up data folder and brought it up to date, so the notice may
 * say nothing was set up again. Once said for an update it stays said.
 */
export function mergedReport(
  existing: UpdateReport | null,
  draft: UpdateReportDraft,
  fromVersion: string | null,
  toVersion: string,
  dataFolderKept: boolean,
  now: Date = new Date(),
): UpdateReport {
  const union = (a: string[] = [], b: string[]) => [...new Set([...a, ...b])].sort();
  const report: UpdateReport = {
    fromVersion: existing ? existing.fromVersion : fromVersion,
    toVersion,
    createdAt: existing?.createdAt ?? now.toISOString(),
    seen: existing?.toVersion === toVersion ? existing.seen : false,
    templatesAdded: union(existing?.templatesAdded, draft.templatesAdded),
    templatesUpdated: union(existing?.templatesUpdated, draft.templatesUpdated),
    templatesRemoved: union(existing?.templatesRemoved, draft.templatesRemoved),
    packagesInstalled: union(existing?.packagesInstalled, draft.packagesInstalled),
    pluginsUpdated: union(existing?.pluginsUpdated, draft.pluginsUpdated),
    scriptsUpdated: union(existing?.scriptsUpdated, draft.scriptsUpdated),
    scriptsKept: union(existing?.scriptsKept, draft.scriptsKept),
  };
  // Reports written before this field existed came only from set-up launches.
  const keptBefore = existing ? existing.dataFolderKept !== false : false;
  report.dataFolderKept = dataFolderKept || keptBefore;
  return report;
}

/**
 * Adds one launch's work to the report. A second update before the first
 * report was cleared extends it rather than replacing it, so nothing done
 * silently goes unmentioned.
 */
export async function mergeUpdateReport(
  draft: UpdateReportDraft,
  fromVersion: string | null,
  toVersion: string,
): Promise<void> {
  const existing = await readUpdateReport();
  await writeJsonAtomic(reportPath(), mergedReport(existing, draft, fromVersion, toVersion, true));
}

export async function markUpdateReportSeen(): Promise<void> {
  const report = await readUpdateReport();
  if (!report || report.seen) return;
  // besideApp is joined on read (readUpdateReport), not stored in the report.
  const { besideApp: _joined, ...stored } = report;
  await writeJsonAtomic(reportPath(), { ...stored, seen: true });
}

export async function clearUpdateReport(): Promise<void> {
  await fs.remove(reportPath());
  await fs.remove(besideAppPath());
}
