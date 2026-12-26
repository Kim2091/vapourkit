import { memo, useState, useEffect } from 'react';
import { AlertTriangle, X, RefreshCw, Loader2, ChevronDown, ChevronUp, Trash2, Check } from 'lucide-react';
import type { VsMlrtVersionInfo } from '../electron';
import { rememberEnginesRemovedByUpdate } from '../utils/removedEngines';

/** What the dialog says, for what changed under the engines. */
export function engineDialogText(info: VsMlrtVersionInfo): {
  title: string;
  versions: { label: string; from: string; to: string } | null;
  reason: string;
  action: string;
  /** Delete only engines that may not run here; a plugin update deletes all, after installing it. */
  onlyOutdated: boolean;
  updatesPlugin: boolean;
} {
  const change = info.change ?? (info.storedVersion
    ? { kind: 'vsmlrt' as const, from: info.storedVersion, to: info.currentVersion }
    : { kind: 'unrecorded' as const, count: info.engineCount });
  const reason = info.reason ?? `${info.engineCount} TensorRT engine${info.engineCount === 1 ? '' : 's'} may need rebuilding.`;
  switch (change.kind) {
    case 'vsmlrt':
      return { title: 'The TensorRT plugin was updated', versions: { label: 'TensorRT plugin (vs-mlrt)', from: `v${change.from}`, to: `v${change.to}` },
        reason, action: 'Update the plugin and delete old engines', onlyOutdated: false, updatesPlugin: true };
    case 'tensorrt':
      return { title: 'TensorRT was updated', versions: { label: 'TensorRT', from: change.from, to: change.to },
        reason, action: 'Delete the old engines', onlyOutdated: true, updatesPlugin: false };
    case 'unrecorded':
      return { title: 'Your TensorRT engines may need rebuilding', versions: null,
        reason, action: 'Delete the old engines', onlyOutdated: true, updatesPlugin: false };
  }
}

/** The line after deleting: how many went, and where to rebuild them. */
export function engineDialogDoneText(deletedCount: number): string {
  if (deletedCount === 0) return 'No engine needed deleting.';
  return `Deleted ${deletedCount} engine${deletedCount === 1 ? '' : 's'}. Each step that used one now shows Rebuild engine at the top of the window.`;
}

interface VsMlrtUpdateModalProps {
  versionInfo: VsMlrtVersionInfo;
  onClose: () => void;
  onEnginesCleared: () => void;
}

export const VsMlrtUpdateModal = memo<VsMlrtUpdateModalProps>(({
  versionInfo,
  onClose,
  onEnginesCleared,
}) => {
  const [isUpdating, setIsUpdating] = useState(false);
  const [updateProgress, setUpdateProgress] = useState(0);
  const [updateMessage, setUpdateMessage] = useState('');
  const [updateComplete, setUpdateComplete] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [showAdvancedOptions, setShowAdvancedOptions] = useState(false);

  // Listen for update progress
  useEffect(() => {
    const unsubscribe = window.electronAPI.onVsMlrtUpdateProgress((progress) => {
      setUpdateProgress(progress.progress);
      setUpdateMessage(progress.message);
    });

    return unsubscribe;
  }, []);

  const text = engineDialogText(versionInfo);

  const handleUpdateAndClear = async () => {
    setIsUpdating(true);
    setUpdateError(null);
    setUpdateProgress(0);
    setUpdateMessage(text.updatesPlugin ? 'Starting update...' : 'Deleting old engines...');

    try {
      if (text.updatesPlugin) {
        const updateResult = await window.electronAPI.updateVsMlrtPlugin();
        if (!updateResult.success) {
          setUpdateError(updateResult.error || 'Failed to update vs-mlrt plugin');
          return;
        }
        setUpdateMessage('Deleting old engines...');
      }

      const clearResult = await window.electronAPI.clearEngineFiles(text.onlyOutdated ? { onlyOutdated: true } : undefined);
      if (!clearResult.success) {
        setUpdateError(clearResult.error || 'Failed to delete the engines');
        return;
      }

      // Steps that used these engines can say why they are gone, and offer a rebuild.
      if (clearResult.deleted) rememberEnginesRemovedByUpdate(clearResult.deleted);

      // Remember what the engines run on now, so this is asked once.
      await window.electronAPI.updateVsMlrtVersion();

      setUpdateComplete(true);
      setUpdateMessage(engineDialogDoneText(clearResult.deletedCount));

      // Notify parent to refresh models
      onEnginesCleared();
    } catch (error) {
      setUpdateError(error instanceof Error ? error.message : 'An unknown error occurred');
    } finally {
      setIsUpdating(false);
    }
  };

  const handleSkip = async () => {
    // Update the stored version so user isn't bothered again
    await window.electronAPI.updateVsMlrtVersion();
    onClose();
  };

  const handleDone = () => {
    onClose();
  };

  return (
    <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
      <div className="bg-ink-850 rounded-2xl border border-ink-800 shadow-2xl max-w-lg w-full">
        {/* Header */}
        <div className="flex items-center justify-between p-6 border-b border-ink-800">
          <div className="flex items-center gap-3">
            <AlertTriangle className="w-6 h-6 text-warn-500" />
            <h2 className="text-xl font-bold">{text.title}</h2>
          </div>
          <button
            onClick={handleSkip}
            className="text-ink-400 hover:text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            disabled={isUpdating}
          >
            <X className="w-6 h-6" />
          </button>
        </div>

        {/* Content */}
        <div className="p-6 space-y-4">
          {/* What changed */}
          {text.versions && (
            <div className="bg-ink-900 border border-ink-700 rounded-lg p-4">
              <p className="text-sm text-ink-400 mb-1">{text.versions.label}</p>
              <div className="flex items-center gap-4">
                <p className="text-lg font-semibold text-white">{text.versions.from}</p>
                <div className="text-warn-500 text-2xl font-bold">→</div>
                <p className="text-lg font-semibold text-ok-400">{text.versions.to}</p>
              </div>
            </div>
          )}

          <div className="bg-accent-900/20 border border-accent-700/50 rounded-lg p-4 space-y-2">
            <p className="text-sm text-accent-200">{text.reason}</p>
            <p className="text-sm text-accent-200">
              {text.onlyOutdated
                ? 'Delete the engines that may not run with it. Engines already built for this TensorRT, graphics card and driver stay.'
                : 'Update the plugin, then delete the old engines.'}
              {' '}Each step that used a deleted engine then shows <strong>Rebuild engine</strong> at the top of the window,
              which builds it again with the same size and precision. A build takes a few minutes.
            </p>
          </div>

          <div className="bg-ink-900 border border-ink-700 rounded-lg p-4">
            <h3 className="text-sm font-semibold mb-2 text-white">Why rebuild?</h3>
            <p className="text-xs text-ink-300 leading-relaxed">
              A TensorRT engine is built for one graphics card, driver and TensorRT version. When one of
              them changes, the engine usually stops loading, and a render or preview that uses it fails.
            </p>
          </div>

          {/* Progress Display */}
          {isUpdating && (
            <div className="bg-ink-900 border border-ink-700 rounded-lg p-4">
              <div className="flex items-center gap-3 mb-3">
                <Loader2 className="w-5 h-5 text-accent-500 animate-spin" />
                <p className="text-sm font-medium text-white">{text.updatesPlugin ? 'Updating the plugin...' : 'Deleting old engines...'}</p>
              </div>
              <div className="w-full bg-ink-950 rounded-full h-2 mb-2">
                <div 
                  className="bg-gradient-to-r from-accent-500 to-accent-500 h-2 rounded-full transition-all duration-300"
                  style={{ width: `${updateProgress}%` }}
                />
              </div>
              <p className="text-xs text-ink-400">{updateMessage}</p>
            </div>
          )}

          {/* Error Message */}
          {updateError && (
            <div className="bg-bad-900/20 border border-bad-700/50 rounded-lg p-4">
              <p className="text-sm text-bad-200">
                <strong>Error:</strong> {updateError}
              </p>
            </div>
          )}

          {/* Success Message */}
          {updateComplete && (
            <div className="bg-ok-900/20 border border-ok-700/50 rounded-lg p-4">
              <div className="flex items-center gap-2 mb-2">
                <Check className="w-5 h-5 text-ok-400" />
                <p className="text-sm font-semibold text-ok-200">Done</p>
              </div>
              <p className="text-sm text-ok-200">{updateMessage}</p>
            </div>
          )}

          {/* Action Buttons */}
          <div className="space-y-3 pt-2">
            {!updateComplete && !updateError && (
              <button
                onClick={handleUpdateAndClear}
                disabled={isUpdating}
                className="w-full bg-gradient-to-r from-accent-500 to-accent-500 hover:opacity-90 disabled:opacity-50 text-white font-semibold rounded-lg px-6 py-3 transition-all duration-300 flex items-center justify-center gap-2"
              >
                {isUpdating ? (
                  <>
                    <Loader2 className="w-5 h-5 animate-spin" />
                    Working...
                  </>
                ) : (
                  <>
                    <Trash2 className="w-5 h-5" />
                    {text.action}
                  </>
                )}
              </button>
            )}

            {updateComplete && (
              <button
                onClick={handleDone}
                className="w-full bg-gradient-to-r from-accent-500 to-accent-500 hover:opacity-90 text-white font-semibold rounded-lg px-6 py-3 transition-all duration-300 flex items-center justify-center gap-2"
              >
                <RefreshCw className="w-5 h-5" />
                Close
              </button>
            )}

            {!updateComplete && !isUpdating && (
              <>
                {/* Advanced Options Dropdown */}
                <div className="border border-ink-700 rounded-lg overflow-hidden">
                  <button
                    onClick={() => setShowAdvancedOptions(!showAdvancedOptions)}
                    className="w-full bg-ink-900 hover:bg-ink-850 text-ink-300 font-medium px-4 py-2.5 transition-colors flex items-center justify-between"
                  >
                    <span className="text-sm">Other choices</span>
                    {showAdvancedOptions ? (
                      <ChevronUp className="w-4 h-4" />
                    ) : (
                      <ChevronDown className="w-4 h-4" />
                    )}
                  </button>
                  
                  {showAdvancedOptions && (
                    <div className="bg-ink-850 border-t border-ink-700 p-4">
                      <div className="bg-bad-900/20 border border-bad-700/50 rounded-lg p-3 mb-3">
                        <p className="text-xs text-bad-200 leading-relaxed">
                          Engines that don't fit this TensorRT version won't load: a render or preview that uses one
                          stops with an error, and the bar at the top then offers <strong>Rebuild engine</strong>.
                          {text.updatesPlugin && ' The plugin also stays at its old version.'}
                        </p>
                      </div>
                      
                      <button
                        onClick={handleSkip}
                        className="w-full bg-ink-700 hover:bg-ink-600 text-white font-semibold rounded-lg px-4 py-2.5 transition-colors text-sm"
                      >
                        Keep the engines for now (not recommended)
                      </button>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
