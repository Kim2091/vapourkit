export interface AvsPluginEntry {
  filename: string;
  sizeBytes: number;
  templates: string[];
}

export interface AvsPluginsState {
  supported: boolean;
  pluginsDir: string;
  plugins: AvsPluginEntry[];
}
