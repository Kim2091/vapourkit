// The form of a file path to compare by. Windows (and macOS) file systems
// ignore case, so `A.mp4` and `a.mp4` are one file there; on Linux they are
// two, and folding case would treat a second file as a duplicate of the first.
// Without the Electron bridge (tests) it is unknown, and case is folded.

const rendererCaseSensitive = typeof window !== 'undefined' ? window.electronAPI?.capabilities?.pathsCaseSensitive : undefined;

export function pathKey(filePath: string, caseSensitive: boolean = rendererCaseSensitive ?? false): string {
  return caseSensitive ? filePath : filePath.toLowerCase();
}
