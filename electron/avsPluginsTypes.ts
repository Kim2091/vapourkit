export interface AvsPluginEntry {
  filename: string;
  sizeBytes: number;
  templates: string[];
  /** DLLs copied beside it at import because it loads them (FFTW, for example). */
  companions: string[];
  /**
   * False for a DLL someone put in the folder by hand: it was never probed, so
   * it has no templates until it is scanned.
   */
  tracked: boolean;
}

export interface AvsPluginsState {
  supported: boolean;
  pluginsDir: string;
  plugins: AvsPluginEntry[];
}

export interface AvsImportResult {
  filename: string;
  functions: number;
  templates: string[];
  /** Functions without a template: they take a second clip or a required argument. */
  skipped: string[];
  companions: string[];
  message: string;
}
