import { useEffect, useState } from 'react';
import { RefreshCw, Check } from 'lucide-react';
import type { CatalogInstallProgress, ComponentEntry, ComponentSnapshot } from '../../electron/componentCatalog';
import { ModalShell } from './ModalShell';

export function ModelCatalogPanel({ onInstalled }: { onInstalled?: () => Promise<void> }) {
  const [snapshot, setSnapshot] = useState<ComponentSnapshot | null>(null);
  const [experimental, setExperimental] = useState(false);
  const [selected, setSelected] = useState<ComponentEntry | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [progress, setProgress] = useState<CatalogInstallProgress | null>(null);

  useEffect(() => window.electronAPI.onCatalogInstallProgress?.(setProgress), []);

  const refresh = async () => {
    try { setSnapshot(await window.electronAPI.listCatalogModels()); }
    catch (error) { setMessage(String(error)); }
  };

  useEffect(() => { void refresh(); }, []);

  const install = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      const result = await window.electronAPI.installCatalogModel({ id: selected.id, version: selected.version, experimental, accepted: true });
      await refresh();
      await onInstalled?.();
      setMessage(result.message);
      setSelected(null);
    } catch (error) { setMessage(installMessage(error)); }
    finally { setBusy(false); setProgress(null); }
  };

  const visible = (snapshot?.catalog.components ?? []).filter(entry => experimental || entry.channel === 'stable');

  return (
    <div className="space-y-4" aria-label="Model catalog">
      <div className="rounded-lg border border-ink-800 bg-ink-900 px-3.5 py-2.5 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[12.5px] font-medium text-ink-200">Show experimental models</p>
          <p className="text-[11px] text-ink-500 mt-0.5">Include models where cross-GPU validation is still pending.</p>
        </div>
        <div className="flex items-center gap-3 flex-shrink-0">
          <button
            type="button"
            disabled={busy}
            onClick={() => void refresh()}
            className="h-7 px-2.5 rounded inline-flex items-center gap-1.5 text-[11.5px] font-medium bg-ink-850 border border-ink-750 text-ink-300 hover:text-ink-100 hover:bg-ink-800 disabled:opacity-40 transition-colors"
          >
            <RefreshCw className="w-3 h-3" />
            Refresh
          </button>
          <button
            type="button"
            role="switch"
            aria-checked={experimental}
            aria-label="Show experimental models"
            disabled={busy}
            onClick={() => setExperimental(value => !value)}
            className={`relative w-9 h-5 rounded-full border transition-colors flex-shrink-0 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 ${
              experimental ? 'bg-accent-500 border-accent-500' : 'bg-ink-800 border-ink-700'
            }`}
          >
            <span
              className={`absolute top-[2px] left-[2px] w-3.5 h-3.5 rounded-full transition-transform ${
                experimental ? 'translate-x-4 bg-accent-ink' : 'translate-x-0 bg-ink-300'
              }`}
            />
          </button>
        </div>
      </div>

      <div className="space-y-2">
        <p className="font-display text-[10.5px] font-semibold uppercase tracking-[0.11em] text-ink-500">
          Release Catalog ({visible.length})
        </p>
        {visible.length === 0 ? (
          <div className="rounded-lg border border-dashed border-ink-800 bg-ink-900/50 px-4 py-6 text-center text-[12px] text-ink-500">
            {snapshot ? 'No models available for this filter.' : 'Loading model catalog…'}
          </div>
        ) : (
          <div className="space-y-2">
            {visible.map(entry => {
              const installed = snapshot?.installed[entry.id + '@' + entry.version] === entry.version;
              const unavailable = snapshot?.unavailable?.[entry.id + '@' + entry.version];
              return (
                <article
                  key={entry.id + '@' + entry.version}
                  className={`rounded-lg border border-ink-800 bg-ink-900 px-3.5 py-2.5 flex items-center justify-between gap-3 ${unavailable ? 'opacity-60' : ''}`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <strong className="text-[12.5px] font-medium text-ink-200">{entry.name}</strong>
                      <span className="font-mono text-[10.5px] text-ink-500">{entry.version}</span>
                      {entry.channel === 'experimental' && (
                        <span className="px-1.5 py-0.5 rounded bg-warn-500/15 text-warn-400 text-[10px] font-semibold">
                          Experimental
                        </span>
                      )}
                    </div>
                    <p className="text-[11.5px] text-ink-400 mt-0.5">{entry.notes}</p>
                    <p className="text-[11px] text-ink-500 mt-1">{entry.author} · {entry.license} · {downloadSize(entry)}</p>
                  </div>
                  {unavailable ? (
                    <span className="text-[11.5px] text-ink-400 flex-shrink-0">{unavailable}</span>
                  ) : installed ? (
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-accent-500/12 border border-accent-500/35 text-accent-300 text-[11px] font-semibold flex-shrink-0">
                      <Check className="w-3 h-3" />
                      Installed
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => { setMessage(''); setSelected(entry); }}
                      className="h-7 px-2.5 rounded-md bg-accent-500/15 hover:bg-accent-500/25 border border-accent-500/45 text-accent-300 text-[11.5px] font-semibold transition-colors disabled:opacity-40 flex-shrink-0"
                    >
                      Review installation
                    </button>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>

      {message && <p role="status" className="text-[11.5px] text-accent-300 whitespace-pre-wrap">{message}</p>}
      {selected && (
        <ModelInstallConsent
          entry={selected}
          busy={busy}
          message={message}
          progress={progress}
          onCancelDownload={() => void window.electronAPI.cancelCatalogInstall()}
          onClose={() => { if (!busy) setSelected(null); }}
          onAccept={() => void install()}
        />
      )}
    </div>
  );
}

/** What to say when an install ended early: a plain line when you stopped it yourself, the bare reason otherwise. */
export function installMessage(error: unknown): string {
  const text = String(error).replace(/^Error: /, '').replace(/^Error invoking remote method '[^']*': /, '').replace(/^\w*Error: /, '');
  return /was cancelled\.?$/.test(text) ? 'Download stopped. Accept and install goes on from where it stopped.' : text;
}

const bytesOf = (entry: ComponentEntry) => entry.files.reduce((sum, file) => sum + file.bytes, 0);
const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

/** "1.9 MiB", or "7.0 GB" for the large ones. */
function downloadSize(entry: ComponentEntry): string {
  const bytes = bytesOf(entry);
  return bytes >= 1e9 ? gigabytes(bytes) : `${(bytes / 1048576).toFixed(1)} MiB`;
}

export function ModelInstallConsent({ entry, busy, message, progress, onCancelDownload, onClose, onAccept }: {
  entry: ComponentEntry; busy: boolean; message: string; progress?: CatalogInstallProgress | null; onCancelDownload?: () => void; onClose: () => void; onAccept: () => void;
}) {
  return (
    <ModalShell
      title="Review model installation"
      onClose={onClose}
      closeDisabled={busy}
      layer={80}
      className="w-[650px] max-w-full max-h-[85vh] overflow-auto"
      panelProps={{ role: 'dialog', 'aria-label': 'Review model installation', 'aria-modal': true }}
    >
      <div className="p-4 space-y-3 text-[12px]">
        <div>
          <strong className="text-[13.5px] text-ink-100">{entry.name} {entry.version}</strong>
          <p className="text-ink-400 mt-0.5">Creator: {entry.author}</p>
        </div>
        <div className="space-y-1">
          <p>
            <button type="button" className="text-accent-400 underline" onClick={() => void window.electronAPI.openExternal(entry.source)}>
              Model source: {entry.source}
            </button>
          </p>
          <p>
            <button type="button" className="text-accent-400 underline" title={entry.licenseUrl} onClick={() => void window.electronAPI.openExternal(entry.licenseUrl)}>
              Licence: {entry.license}
            </button>
          </p>
          <p className="text-ink-300">Total download: {bytesOf(entry).toLocaleString()} bytes</p>
          {entry.kind === 'diffusion' && (
            <p className="text-ink-300">Needs about {Math.ceil(bytesOf(entry) * 2 / 1e9)} GB of free disk space while it is set up. A download you stop goes on from there next time.</p>
          )}
        </div>
        <div className="space-y-1.5">
          {entry.files.map(file => (
            <div key={file.path} className="rounded border border-ink-800 bg-ink-950 p-2.5 break-all font-mono text-[11px] text-ink-400">
              <p className="text-ink-200">{file.path} · {file.bytes.toLocaleString()} bytes</p>
              <p className="mt-0.5">SHA256: {file.sha256}</p>
            </div>
          ))}
        </div>
        <p className="text-ink-400">Install this model under the linked licence? Existing models and saved workflows are kept.</p>
        {busy && progress && (
          <div className="space-y-1">
            <div className="h-1.5 rounded bg-ink-800 overflow-hidden">
              <div className="h-full bg-accent-500" style={{ width: `${progress.received / progress.total * 100}%` }} />
            </div>
            <p className="text-ink-300 tabular-nums">Downloaded {gigabytes(progress.received)} of {gigabytes(progress.total)}</p>
          </div>
        )}
        {message && <p role="status" className="whitespace-pre-wrap text-warn-300">{message}</p>}
        <div className="flex justify-end gap-2 pt-2 border-t border-ink-800">
          <button
            type="button"
            disabled={busy && !progress}
            onClick={busy ? onCancelDownload : onClose}
            className="h-8 px-3 rounded-md bg-ink-850 border border-ink-750 text-ink-300 hover:text-ink-100 disabled:opacity-40"
          >
            {busy && progress ? 'Stop download' : 'Cancel'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onAccept}
            className="h-8 px-3 rounded-md bg-accent-500 text-accent-ink font-semibold hover:bg-accent-400 disabled:opacity-40"
          >
            {busy ? 'Installing…' : 'Accept and install'}
          </button>
        </div>
      </div>
    </ModalShell>
  );
}
