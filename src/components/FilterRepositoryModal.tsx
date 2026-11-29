import { useEffect, useMemo, useState } from 'react';
import { Check, Download, ExternalLink, Info, Loader2, Package, RefreshCw, Search, Trash2 } from 'lucide-react';
import type { RepositoryEntry } from '../../electron/filterRepositoryTypes';
import { VAPOURSYNTH_VERSION } from '../../electron/vapoursynthCore';
import { ask } from '../utils/dialogs';
import { PickerChip, PickerModal, PickerRow, PickerSidebarSection } from './PickerModal';
import {
  DEFAULT_FILTERS, SORT_OPTIONS, blockerLabel, countEntries, filterEntries, formatSize, formatUpdated,
  kindLabel, loadSort, saveSort, sortEntries, statusOf,
} from './repositoryBrowser';
import type { RepositoryFilters, RepositorySort } from './repositoryBrowser';

const API_SUPPORT = 'API4 (plus bridged legacy API3 plugins on Windows)';
const HINT_DETAILS = 'Packages come from PyPI and the JET vs-wheels index, installed with pip constraints keeping VapourSynth R'
  + VAPOURSYNTH_VERSION + ' and Vapourkit-managed packages pinned. Installing adds filter templates for single-clip functions '
  + 'whose other arguments are optional; they appear in the filter picker afterward.';
const HEADER_BUTTON = 'h-7 px-2.5 rounded inline-flex items-center gap-1.5 text-[11.5px] font-semibold bg-accent-500/10 border border-accent-500/40 text-accent-300 hover:bg-accent-500/20 transition-colors disabled:opacity-50 disabled:pointer-events-none';
const ROW_BUTTON = 'h-6 px-2 rounded inline-flex items-center gap-1 text-[11px] font-semibold border transition-colors flex-shrink-0';
const WARN_CHIP = 'inline-flex items-center h-[18px] px-1.5 rounded border border-warn-500/40 bg-warn-500/10 text-warn-400 text-[10px] flex-shrink-0';

const storage = () => (typeof window === 'undefined' ? undefined : window.localStorage);

export function FilterRepositoryModal({ onClose, onInstalled }: { onClose: () => void; onInstalled?: () => Promise<void> }) {
  const [entries, setEntries] = useState<RepositoryEntry[]>([]);
  const [filters, setFilters] = useState<RepositoryFilters>(DEFAULT_FILTERS);
  const [sort, setSort] = useState<RepositorySort>(() => loadSort(storage()));
  const [loading, setLoading] = useState(false);
  const [lookupName, setLookupName] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  const busy = loading || lookingUp || activeId !== null;

  const load = async (refresh: boolean) => {
    setLoading(true);
    try { setEntries(await window.electronAPI.listFilterRepository(refresh)); setMessage(null); }
    catch (error) { setMessage({ text: errorText(error), tone: 'error' }); }
    finally { setLoading(false); }
  };
  useEffect(() => { void load(false); }, []);

  const lookup = async () => {
    const trimmed = lookupName.trim();
    if (!trimmed || busy) return;
    setLookingUp(true);
    setMessage({ text: `Looking up ${trimmed} on PyPI…`, tone: 'info' });
    try {
      const entry = await window.electronAPI.lookupRepositoryFilter(trimmed);
      setEntries(current => {
        const rest = current.filter(p => p.id !== entry.id);
        return [entry, ...rest];
      });
      setFilters(current => ({ ...current, query: entry.id, status: 'all', kind: 'all', category: 'all' }));
      setExpandedId(entry.id);
      setMessage(null);
      setLookupName('');
    } catch (error) {
      setMessage({ text: errorText(error), tone: 'error' });
    } finally {
      setLookingUp(false);
    }
  };

  const install = async (entry: RepositoryEntry) => {
    if (busy) return;
    if (!await ask({
      title: 'Install VapourSynth package',
      message: `Install ${entry.name} (${entry.version}) from PyPI using pip constraints? Existing Vapourkit-managed packages stay pinned.`,
      confirmLabel: 'Install',
    })) return;
    setActiveId(entry.id);
    setMessage({ text: `Installing ${entry.name} via pip and checking loaded plugins…`, tone: 'info' });
    try {
      const result = await window.electronAPI.installRepositoryFilter(entry.id);
      await onInstalled?.();
      setMessage({ text: result.message, tone: 'info' });
      setEntries(current => current.map(p => p.id === entry.id ? { ...p, installed: true, canUninstall: true } : p));
    } catch (error) { setMessage({ text: errorText(error), tone: 'error' }); }
    finally { setActiveId(null); }
  };

  const uninstall = async (entry: RepositoryEntry) => {
    if (busy) return;
    if (!await ask({
      title: 'Uninstall PyPI package',
      message: `Uninstall ${entry.name} and remove any filter templates generated for it?`,
      confirmLabel: 'Uninstall',
    })) return;
    setActiveId(entry.id);
    setMessage({ text: `Uninstalling ${entry.name}…`, tone: 'info' });
    try {
      const result = await window.electronAPI.uninstallRepositoryFilter(entry.id);
      await onInstalled?.();
      setMessage({ text: result.message, tone: 'info' });
      setEntries(current => current.map(p => p.id === entry.id ? { ...p, installed: false, canUninstall: false } : p));
    } catch (error) { setMessage({ text: errorText(error), tone: 'error' }); }
    finally { setActiveId(null); }
  };

  const changeSort = (key: string) => {
    const next = key as RepositorySort;
    setSort(next); saveSort(storage(), next);
  };
  const setFilter = <K extends keyof RepositoryFilters>(key: K, value: RepositoryFilters[K]) => setFilters(current => ({ ...current, [key]: value }));

  const counts = useMemo(() => countEntries(entries, filters), [entries, filters]);
  const visible = useMemo(() => sortEntries(filterEntries(entries, filters), sort), [entries, filters, sort]);
  const installedCount = useMemo(() => entries.filter(entry => entry.installed).length, [entries]);

  return (
    <PickerModal
      title="Get More Filters"
      icon={Package}
      closeLabel="Close filter repository"
      onClose={() => { if (!busy) onClose(); }}
      closeDisabled={busy}
      layer={60}
      headerActions={
        <button type="button" onClick={() => void load(true)} disabled={busy} className={HEADER_BUTTON} title="Refresh PyPI & vs-wheels package catalog">
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh Catalog
        </button>
      }
      searchQuery={filters.query}
      onSearchChange={query => setFilter('query', query)}
      searchPlaceholder="Search packages by name, description, namespace, or identifier..."
      sidebar={
        <>
          <PickerSidebarSection
            label="Status"
            className="mb-1"
            options={[
              { key: 'all', label: 'All', count: counts.status.all },
              { key: 'installed', label: 'Installed', count: counts.status.installed },
              { key: 'available', label: 'Available', count: counts.status.available },
              { key: 'incompatible', label: 'Incompatible', count: counts.status.incompatible },
            ]}
            selected={filters.status}
            onSelect={key => setFilter('status', key as RepositoryFilters['status'])}
          />
          <PickerSidebarSection
            label="Type"
            className="mb-1"
            options={[
              { key: 'all', label: 'All Types', count: counts.kind.all },
              { key: 'plugins', label: 'Plugins', count: counts.kind.plugins },
              { key: 'scripts', label: 'Scripts', count: counts.kind.scripts },
            ]}
            selected={filters.kind}
            onSelect={key => setFilter('kind', key as RepositoryFilters['kind'])}
          />
          <PickerSidebarSection
            label="Sort By"
            className="mb-1"
            options={SORT_OPTIONS}
            selected={sort}
            onSelect={changeSort}
          />
          <PickerSidebarSection
            label="Categories"
            options={counts.categories.map(category => ({ ...category, label: category.key === 'all' ? 'All Categories' : category.key }))}
            selected={filters.category}
            onSelect={key => setFilter('category', key)}
          />
        </>
      }
      listTop={
        <>
          <div className="flex items-center gap-2 min-h-[32px] px-3 py-1.5 border-b border-ink-800 text-[11px] text-ink-400">
            <span className="flex-1 min-w-0 truncate">
              Packages from PyPI &amp; vs-wheels. R{VAPOURSYNTH_VERSION} supports {API_SUPPORT}.
            </span>
            <form
              className="flex items-center gap-1 flex-shrink-0"
              onSubmit={event => { event.preventDefault(); void lookup(); }}
            >
              <input
                type="text"
                value={lookupName}
                onChange={e => setLookupName(e.target.value)}
                placeholder="Exact PyPI package…"
                disabled={busy}
                className="h-6 w-36 px-2 rounded bg-ink-900 border border-ink-700 text-[11px] text-ink-200 placeholder:text-ink-500 focus:outline-none focus:border-accent-500"
              />
              <button
                type="submit"
                disabled={busy || !lookupName.trim()}
                className="h-6 px-2 rounded inline-flex items-center gap-1 text-[11px] font-semibold bg-ink-800 border border-ink-700 text-ink-200 hover:bg-ink-700 disabled:opacity-40 disabled:pointer-events-none"
                title="Look up any package directly on PyPI"
              >
                <Search className="w-3 h-3" />
                Add
              </button>
            </form>
            <span className="flex-shrink-0 w-5 h-5 grid place-items-center text-ink-500 hover:text-ink-200 cursor-help" title={HINT_DETAILS} aria-label={HINT_DETAILS} role="img">
              <Info className="w-3.5 h-3.5" />
            </span>
          </div>
          {message && (
            <div role="status" className={`px-3 py-1.5 border-b text-[11px] whitespace-pre-wrap flex items-start gap-2 ${
              message.tone === 'error' ? 'border-bad-500/30 bg-bad-500/10 text-bad-400' : 'border-ink-800 bg-accent-500/10 text-ink-200'
            }`}>
              {(activeId || lookingUp) && <Loader2 className="w-3.5 h-3.5 mt-px flex-shrink-0 animate-spin" />}
              <span className="flex-1 min-w-0">{message.text}</span>
            </div>
          )}
        </>
      }
      showPinned={false}
      favorites={[]}
      recents={[]}
      items={visible}
      itemsTitle={filters.query ? 'Search Results' : 'PyPI Packages'}
      emptyText={loading && !entries.length ? 'Loading the PyPI VapourSynth catalog…' : entries.length ? 'No matching packages' : 'No packages loaded. Refresh the catalog or check the reported connection error.'}
      renderItem={entry => (
        <RepositoryItem
          key={entry.id}
          entry={entry}
          expanded={expandedId === entry.id}
          active={activeId === entry.id}
          disabled={busy}
          onToggle={() => setExpandedId(current => current === entry.id ? null : entry.id)}
          onInstall={() => void install(entry)}
          onUninstall={() => void uninstall(entry)}
        />
      )}
      noun="packages"
      footerExtra={<><span>•</span><span>{installedCount} installed</span></>}
    />
  );
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/^Error invoking remote method '[^']*': /, '').replace(/^Error: /, '');
}

interface RepositoryItemProps {
  entry: RepositoryEntry;
  expanded: boolean;
  active: boolean;
  disabled: boolean;
  onToggle: () => void;
  onInstall: () => void;
  onUninstall: () => void;
}

function RepositoryItem({ entry, expanded, active, disabled, onToggle, onInstall, onUninstall }: RepositoryItemProps) {
  const status = statusOf(entry);
  const updated = formatUpdated(entry);
  const size = formatSize(entry.downloadBytes);

  let action;
  if (active) {
    action = <span className={`${ROW_BUTTON} border-accent-500/40 bg-accent-500/10 text-accent-300`}><Loader2 className="w-3 h-3 animate-spin" />Working…</span>;
  } else if (status === 'installed') {
    action = (
      <div className="inline-flex items-center gap-1">
        <span className={`${ROW_BUTTON} border-ok-700/50 bg-ok-900/40 text-ok-400`}><Check className="w-3 h-3" strokeWidth={3} />Installed</span>
        {entry.canUninstall && (
          <button
            type="button"
            onClick={event => { event.stopPropagation(); onUninstall(); }}
            disabled={disabled}
            title={`Uninstall ${entry.name}`}
            aria-label={`Uninstall ${entry.name}`}
            className="w-6 h-6 rounded grid place-items-center border border-ink-700 text-ink-400 hover:text-bad-400 hover:border-bad-500/40 hover:bg-bad-500/10 disabled:opacity-40 disabled:pointer-events-none"
          >
            <Trash2 className="w-3 h-3" />
          </button>
        )}
      </div>
    );
  } else {
    action = (
      <button
        type="button"
        onClick={event => { event.stopPropagation(); onInstall(); }}
        disabled={disabled || status === 'incompatible'}
        title={status === 'incompatible' ? entry.reason : `Install ${entry.name} via pip`}
        className={`${ROW_BUTTON} border-accent-500/40 bg-accent-500/10 text-accent-300 hover:bg-accent-500/20 disabled:opacity-40 disabled:pointer-events-none`}
      >
        <Download className="w-3 h-3" />Install
      </button>
    );
  }

  return (
    <PickerRow
      title={<>{entry.name}{entry.version && <span className="ml-1.5 text-[11px] font-normal text-ink-500">{entry.version}</span>}</>}
      badges={
        <>
          <PickerChip className="text-ink-300">{kindLabel(entry.kind)}</PickerChip>
          {entry.api !== null && <PickerChip>API {entry.api}</PickerChip>}
          {entry.namespace && <PickerChip className="font-mono text-ink-400">{entry.namespace}</PickerChip>}
          {size && <PickerChip>{size}</PickerChip>}
          {updated && <span className="text-[10px] text-ink-500 tabular-nums flex-shrink-0" title="Release date">{updated}</span>}
          {!entry.compatible && <span className={WARN_CHIP} title={entry.reason}>{blockerLabel(entry)}</span>}
        </>
      }
      details={
        <>
          {entry.description && (
            <p className={`text-[11px] text-ink-500 mt-0.5 ${expanded ? 'whitespace-pre-wrap' : 'truncate'}`} title={expanded ? undefined : entry.description}>
              {entry.description}
            </p>
          )}
          {expanded && (
            <div className="mt-1 mb-0.5 pl-2 border-l-2 border-ink-800 space-y-0.5 text-[10.5px]">
              <div className="font-mono text-ink-500 break-all">
                {entry.id}{entry.category ? ' · ' + entry.category : ''}{entry.sourceIndex ? ` · ${entry.sourceIndex}` : ''}
              </div>
              {entry.reason && <div className="text-warn-400 whitespace-pre-wrap">{entry.reason}</div>}
            </div>
          )}
        </>
      }
      noun="package"
      isSelected={false}
      onSelect={onToggle}
      actions={
        <>
          {entry.website && (
            <button
              type="button"
              onClick={event => { event.stopPropagation(); void window.electronAPI.openReleaseUrl(entry.website!); }}
              className="w-6 h-6 rounded grid place-items-center text-ink-500 hover:text-ink-200 hover:bg-ink-800 transition-colors"
              title="Open package website"
              aria-label={'Open the ' + entry.name + ' website'}
            >
              <ExternalLink className="w-3.5 h-3.5" />
            </button>
          )}
          {action}
        </>
      }
    />
  );
}
