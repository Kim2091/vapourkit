// electron/ipc/types.ts
//
// Types that cross the IPC boundary (contract.ts), kept in a module with no
// imports: the renderer's type check reads whatever the contract imports, and
// should not have to read the main process to do it. The modules that
// produce these values re-export them.

export interface UpdateInfo {
  available: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseUrl: string;
  changelog: string;
  publishedAt: string;
}

export interface UpdateProgress {
  percent: number;
  transferred: number;
  total: number;
}

export type UpdateResult =
  | { success: true; path?: string }
  | { success: false; error: string; busy?: boolean };

export interface UpdateReport {
  /** null when the install predates version tracking */
  fromVersion: string | null;
  toVersion: string;
  createdAt: string;
  /** The notice opens itself once; after that it waits in Settings */
  seen: boolean;
  templatesAdded: string[];
  templatesUpdated: string[];
  templatesRemoved: string[];
  packagesInstalled: string[];
  pluginsUpdated: string[];
  scriptsUpdated: string[];
  /** Scripts the user edited, left as they were; the new versions were not installed */
  scriptsKept: string[];
}

/** How this copy of Vapourkit is updated; see updateMode.ts. */
export type UpdateMode = 'auto' | 'portable' | 'manual' | 'off';
