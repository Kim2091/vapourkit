// electron/setupReporter.ts
//
// How setup and the launch repairs report what they are doing: progress
// events for the setup screen, and the download and extract steps that
// report their own. DependencyManager provides the one the app uses.

export interface DownloadProgress {
  // 'warning' is worth showing but stops nothing; 'error' ends setup.
  type: 'download' | 'extract' | 'complete' | 'error' | 'warning' | 'python-setup' | 'model-extract';
  component: string;
  progress: number;
  message: string;
  /** On 'error': the one sentence to show, the lines it came from, and the log */
  summary?: string;
  evidence?: string;
  logPath?: string;
}

export interface SetupReporter {
  progress(progress: DownloadProgress): void;
  download(url: string, outputPath: string, componentName: string): Promise<void>;
  extract(archivePath: string, outputPath: string, componentName: string): Promise<void>;
}
