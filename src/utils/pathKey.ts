// The form of a file path to compare by. Windows (and macOS) file systems
// ignore case, so `A.mp4` and `a.mp4` are one file there; on Linux they are
// two, and folding case would treat a second file as a duplicate of the first.
// Without the Electron bridge (tests) the platform is unknown, and the Windows
// rule is kept.

const rendererPlatform = typeof window !== 'undefined' ? window.electronAPI?.platform : undefined;

export function pathKey(filePath: string, platform: string | undefined = rendererPlatform): string {
  return platform === 'linux' ? filePath : filePath.toLowerCase();
}
