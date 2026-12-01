import { memo, useEffect, useState } from 'react';
import { Download, X, ChevronDown, ChevronUp, ExternalLink, RotateCw, FolderOpen } from 'lucide-react';
import type { UpdateDownloadProgress, UpdateInfo } from '../electron';

type DownloadState =
  | { phase: 'idle' }
  | { phase: 'downloading'; progress: UpdateDownloadProgress | null }
  | { phase: 'downloaded'; path?: string; staged?: boolean }
  | { phase: 'error'; message: string };

const formatMB = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(0)} MB`;

interface UpdateNotificationModalProps {
  updateInfo: UpdateInfo | null;
  onClose: () => void;
}

export const UpdateNotificationModal = memo<UpdateNotificationModalProps>(({ 
  updateInfo, 
  onClose 
}) => {
  const [changelogExpanded, setChangelogExpanded] = useState(true);
  const [download, setDownload] = useState<DownloadState>({ phase: 'idle' });
  const [installNote, setInstallNote] = useState<string | null>(null);

  useEffect(() => window.electronAPI.onUpdateDownloadProgress(progress => {
    setDownload(current => current.phase === 'downloading' ? { phase: 'downloading', progress } : current);
  }), []);

  if (!updateInfo || !updateInfo.available) return null;

  // 'auto' and 'portable' download in the app; anything else (a dev build, a
  // distro package) goes to the release page as before.
  const inApp = updateInfo.mode === 'auto' || updateInfo.mode === 'portable';

  const handleDownload = async (): Promise<void> => {
    if (!inApp) {
      window.electronAPI.openReleaseUrl(updateInfo.releaseUrl);
      return;
    }
    setDownload({ phase: 'downloading', progress: null });
    const result = await window.electronAPI.downloadUpdate();
    setDownload(result.success ? { phase: 'downloaded', path: result.path, staged: result.staged } : { phase: 'error', message: result.error });
  };

  const handleInstall = async (): Promise<void> => {
    setInstallNote(null);
    const result = await window.electronAPI.installUpdate();
    if (!result.success) setInstallNote(result.error);
  };

  const formatDate = (dateString: string): string => {
    const date = new Date(dateString);
    return date.toLocaleDateString('en-US', { 
      year: 'numeric', 
      month: 'long', 
      day: 'numeric' 
    });
  };

  // Parse markdown-style changelog to basic formatting
  const formatChangelog = (text: string): JSX.Element[] => {
    const lines = text.split('\n');
    const clippedLines: string[] = [];
    
    // Stop processing when encountering "------------"
    for (const line of lines) {
      if (line.trim().startsWith('---')) {
        break;
      }
      clippedLines.push(line);
    }
    
    return clippedLines.map((line, index) => {
      // Headers
      if (line.startsWith('### ')) {
        return (
          <h4 key={index} className="text-base font-semibold text-white mt-3 mb-1">
            {line.replace('### ', '')}
          </h4>
        );
      }
      if (line.startsWith('## ')) {
        return (
          <h3 key={index} className="text-lg font-semibold text-white mt-4 mb-2">
            {line.replace('## ', '')}
          </h3>
        );
      }
      if (line.startsWith('# ')) {
        return (
          <h2 key={index} className="text-xl font-bold text-white mt-4 mb-2">
            {line.replace('# ', '')}
          </h2>
        );
      }
      
      // List items
      if (line.match(/^[\*\-\+]\s/)) {
        return (
          <li key={index} className="text-sm text-ink-300 ml-4 mb-1">
            {line.replace(/^[\*\-\+]\s/, '')}
          </li>
        );
      }
      
      // Bold text
      if (line.includes('**')) {
        const parts = line.split('**');
        return (
          <p key={index} className="text-sm text-ink-300 mb-1">
            {parts.map((part, i) => 
              i % 2 === 1 ? <strong key={i}>{part}</strong> : part
            )}
          </p>
        );
      }
      
      // Empty lines
      if (line.trim() === '') {
        return <div key={index} className="h-2" />;
      }
      
      // Regular text
      return (
        <p key={index} className="text-sm text-ink-300 mb-1">
          {line}
        </p>
      );
    });
  };

  return (
    <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
      <div className="bg-ink-850 rounded-2xl border border-ink-800 shadow-2xl max-w-2xl w-full max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between p-6 border-b border-ink-800">
          <div className="flex items-center gap-3">
            <Download className="w-6 h-6 text-accent-500" />
            <h2 className="text-2xl font-bold">Update Available</h2>
          </div>
          <button
            onClick={onClose}
            className="text-ink-400 hover:text-white transition-colors"
          >
            <X className="w-6 h-6" />
          </button>
        </div>

        {/* Content */}
        <div className="p-6 space-y-6 overflow-y-auto">
          {/* Version Info */}
          <div className="bg-ink-900 border border-ink-700 rounded-lg p-4">
            <div className="flex items-center justify-between mb-2">
              <div>
                <p className="text-sm text-ink-400">Current Version</p>
                <p className="text-lg font-semibold text-white">v{updateInfo.currentVersion}</p>
              </div>
              <div className="text-accent-500 text-2xl font-bold">→</div>
              <div>
                <p className="text-sm text-ink-400">Latest Version</p>
                <p className="text-lg font-semibold text-accent-500">
                  {updateInfo.latestVersion}
                </p>
              </div>
            </div>
            <p className="text-xs text-ink-500 mt-2">
              Released on {formatDate(updateInfo.publishedAt)}
            </p>
          </div>

          {/* Changelog Section */}
          <div className="border-t border-ink-800 pt-4">
            <button
              onClick={() => setChangelogExpanded(!changelogExpanded)}
              className="w-full flex items-center justify-between gap-2 mb-3 hover:opacity-80 transition-opacity"
            >
              <h3 className="text-lg font-semibold text-white">What's New</h3>
              {changelogExpanded ? (
                <ChevronUp className="w-5 h-5 text-ink-400" />
              ) : (
                <ChevronDown className="w-5 h-5 text-ink-400" />
              )}
            </button>
            
            {changelogExpanded && (
              <div className="bg-ink-900 border border-ink-700 rounded-lg p-4 max-h-64 overflow-y-auto">
                <div className="prose prose-sm prose-invert max-w-none">
                  {formatChangelog(updateInfo.changelog)}
                </div>
              </div>
            )}
          </div>

          {/* Download / install */}
          {download.phase === 'downloading' ? (
            <div className="space-y-2">
              <div className="h-2 w-full rounded-full bg-ink-800 overflow-hidden">
                <div
                  className="h-full bg-accent-500 transition-all duration-300"
                  style={{ width: `${download.progress?.percent ?? 0}%` }}
                />
              </div>
              <p className="text-xs text-ink-400 text-center">
                {download.progress
                  ? `Downloading… ${formatMB(download.progress.transferred)} of ${formatMB(download.progress.total)}`
                  : 'Starting the download…'}
              </p>
            </div>
          ) : download.phase === 'downloaded' && updateInfo.mode === 'auto' ? (
            <div className="space-y-2">
              <button
                onClick={handleInstall}
                className="w-full bg-accent-500 hover:opacity-90 text-white font-semibold rounded-lg px-6 py-3 transition-all duration-300 flex items-center justify-center gap-2"
              >
                <RotateCw className="w-5 h-5" />
                Restart to update
              </button>
              <p className="text-xs text-ink-500 text-center">
                Or keep working: the update installs the next time you quit Vapourkit.
              </p>
            </div>
          ) : download.phase === 'downloaded' && download.staged ? (
            <div className="space-y-2">
              <button
                onClick={handleInstall}
                className="w-full bg-accent-500 hover:opacity-90 text-white font-semibold rounded-lg px-6 py-3 transition-all duration-300 flex items-center justify-center gap-2"
              >
                <RotateCw className="w-5 h-5" />
                Restart to update
              </button>
              <p className="text-xs text-ink-500 text-center">
                Vapourkit closes, replaces itself and starts again. Your <code>data</code> folder (Python, plugins,
                models) is kept, and if the new version does not start, this one is put back.
              </p>
            </div>
          ) : download.phase === 'downloaded' ? (
            <div className="space-y-2">
              <button
                onClick={handleInstall}
                className="w-full bg-accent-500 hover:opacity-90 text-white font-semibold rounded-lg px-6 py-3 transition-all duration-300 flex items-center justify-center gap-2"
              >
                <FolderOpen className="w-5 h-5" />
                Show the download
              </button>
              <p className="text-xs text-ink-400 text-center">
                Downloaded and verified. Close Vapourkit, then extract the archive over your current Vapourkit
                folder. Your <code>data</code> folder (Python, plugins, models) is kept, so nothing is reinstalled.
              </p>
            </div>
          ) : (
            <button
              onClick={handleDownload}
              className="w-full bg-gradient-to-r from-accent-500 to-accent-500 hover:opacity-90 text-white font-semibold rounded-lg px-6 py-3 transition-all duration-300 flex items-center justify-center gap-2 group"
            >
              <Download className="w-5 h-5" />
              Download Update
              {!inApp && <ExternalLink className="w-4 h-4 opacity-70 group-hover:opacity-100 transition-opacity" />}
            </button>
          )}

          {download.phase === 'error' && (
            <p className="text-sm text-bad-400 text-center">The download failed: {download.message}</p>
          )}
          {installNote && <p className="text-sm text-warn-400 text-center">{installNote}</p>}

          <p className="text-xs text-ink-500 text-center">
            You can also view all releases on the{' '}
            <button
              onClick={() => window.electronAPI.openReleasesPage()}
              className="text-accent-500 hover:underline"
            >
              GitHub releases page
            </button>
          </p>
        </div>
      </div>
    </div>
  );
});
