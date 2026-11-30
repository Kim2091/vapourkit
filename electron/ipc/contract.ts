// electron/ipc/contract.ts
//
// The IPC between renderer and main, declared once. Each entry is a method
// of window.electronAPI: its channel, a schema for its arguments, and the
// type it resolves to. From this one table:
//   - main registers the handler with handleContract (handle.ts), which
//     validates the arguments and type-checks the implementation;
//   - the preload builds the method (preload.ts loops over the table);
//   - the renderer's ElectronAPI type gains it (src/electron.d.ts extends
//     ContractApi).
// So a method cannot take one shape in the renderer and another in main.
//
// The rest of the API is still hand-written in three places; it moves here
// one handler file at a time, and contractRatchet.test.ts keeps the count of
// unmigrated handlers from growing.
//
// The preload is bundled (scripts/bundlePreload.mjs), so this file may be
// imported there; keep it to zod and type-only imports.

import { z } from 'zod';
import type { UpdateInfo, UpdateMode, UpdateReport, UpdateResult } from './types';
import type { TemplateDecision } from '../templateReconcile';

type Args = z.ZodTuple<readonly z.ZodTypeAny[], null>;

export interface IpcDef<A extends Args = Args, R = unknown> {
  channel: string;
  args: A;
  /** Phantom: carries the result type, never set. */
  readonly result?: R;
}

/** An entry: `def('channel', z.tuple([...]))<Result>()`. */
function def<A extends Args>(channel: string, args: A) {
  return <R>(): IpcDef<A, R> => ({ channel, args });
}

const none = z.tuple([]);

export interface UpdateReportSnapshot {
  report: UpdateReport | null;
  decisions: TemplateDecision[];
}

/** Release pages only: the update dialog opens what GitHub's API answered. */
const releaseUrl = z.string().refine(
  url => url.startsWith('https://github.com/Kim2091/vapourkit/'),
  'not a Vapourkit release page',
);

export const ipcContract = {
  // In-app updates (updateHandlers.ts)
  checkForUpdates: def('check-for-updates', none)<{ success: boolean; data?: UpdateInfo & { mode: UpdateMode }; error?: string }>(),
  openReleasesPage: def('open-releases-page', none)<{ success: boolean; error?: string }>(),
  openReleaseUrl: def('open-release-url', z.tuple([releaseUrl]))<{ success: boolean; error?: string }>(),
  downloadUpdate: def('update-download', none)<UpdateResult>(),
  installUpdate: def('update-install', none)<UpdateResult>(),

  // The post-update notice and the built-in templates (updateReportHandlers.ts)
  getUpdateReport: def('update-report-get', none)<UpdateReportSnapshot>(),
  markUpdateReportSeen: def('update-report-mark-seen', none)<void>(),
  clearUpdateReport: def('update-report-clear', none)<void>(),
  resolveTemplateDecision: def('update-report-resolve', z.tuple([z.string().min(1), z.enum(['replace', 'keep', 'remove'])]))<UpdateReportSnapshot & { backupPath?: string }>(),
  openTemplateBackups: def('update-report-open-backups', none)<void>(),
  getMissingBundledTemplates: def('templates-missing-bundled', none)<string[]>(),
  restoreMissingBundledTemplates: def('templates-restore-bundled', none)<string[]>(),
} satisfies Record<string, IpcDef>;

export type IpcContract = typeof ipcContract;
export type ContractMethod = keyof IpcContract;

export type ContractArgs<K extends ContractMethod> = z.input<IpcContract[K]['args']>;
export type ContractParsedArgs<K extends ContractMethod> = z.output<IpcContract[K]['args']>;
export type ContractResult<K extends ContractMethod> = IpcContract[K] extends IpcDef<Args, infer R> ? R : never;

/** The window.electronAPI methods the contract declares. */
export type ContractApi = {
  [K in ContractMethod]: (...args: ContractArgs<K>) => Promise<ContractResult<K>>;
};
