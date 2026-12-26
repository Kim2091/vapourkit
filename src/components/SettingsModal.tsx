import { memo, useState, useEffect, useRef } from 'react';
import {
  Settings, Terminal, FolderOpen, Package, FileCode, RotateCcw, Cpu, ChevronDown, ChevronUp,
  HardDrive, Palette, PackageCheck, ChevronRight, Search, X, Layers, Check,
} from 'lucide-react';
import type { BackendId, DiscordRichPresenceSettings, UpdateReportSnapshot } from '../electron.d';
import { BACKENDS, WITHDRAWN_BACKENDS } from '../utils/backends';
import { PipelineSettingsPanel } from './PipelineSettingsPanel';
import { StartupSessionSettings } from './StartupSessionSettings';
import { ModelCatalogPanel } from './ModelCatalogPanel';
import { PackageVersionsSettings } from './PackageVersionsSettings';
import { RocmSettingsSection } from './RocmSettingsSection';
import { GpuSettingsSection } from './GpuSettingsSection';
import { DEFAULT_ACCENT_COLOR } from '../hooks/useAccentColor';
import { DEFAULT_MAIN_COLOR } from '../hooks/useMainColor';
import { ModalShell } from './ModalShell';

interface SettingsModalProps {
  onModelsUpdated?: () => Promise<void>;
  show: boolean;
  onClose: () => void;
  defaultBackend: BackendId;
  onChangeBackend: (backend: BackendId) => void;
  showBackendOverrides: boolean;
  onToggleBackendOverrides: (value: boolean) => void;
  numStreams: number;
  onUpdateNumStreams: (value: number) => void;
  videoCompareArgs: string;
  onUpdateVideoCompareArgs: (args: string) => void;
  onResetVideoCompareArgs: () => void;
  defaultOutputFolder: string | null;
  onUpdateDefaultOutputFolder: (folder: string | null) => void;
  onResetDefaultOutputFolder: () => void;
  descriptiveNamingEnabled: boolean;
  onUpdateDescriptiveNamingEnabled: (enabled: boolean) => void;
  discordRichPresenceSettings: DiscordRichPresenceSettings;
  onUpdateDiscordRichPresenceSettings: (settings: DiscordRichPresenceSettings) => Promise<{ success: boolean; error?: string }>;
  mainColor: string;
  onChangeMainColor: (color: string) => void;
  onResetMainColor: () => void;
  accentColor: string;
  onChangeAccentColor: (color: string) => void;
  onResetAccentColor: () => void;
  onOpenUpdateReport: () => void;
}

type CategoryId = 'general' | 'appearance' | 'engine' | 'models' | 'output' | 'folders';

const CATEGORIES: { id: CategoryId; label: string; icon: typeof Settings; keywords: string }[] = [
  { id: 'general',    label: 'General',          icon: Settings,   keywords: 'startup fresh session discord rich presence privacy update release notes python packages pip versions vsjetpack keep upgrade downgrade' },
  { id: 'appearance', label: 'Appearance',       icon: Palette,    keywords: 'theme color colour accent main surface tint dark hex swatch' },
  { id: 'engine',     label: 'Engine & GPU',     icon: Cpu,        keywords: 'backend inference tensorrt trt directml ncnn vulkan migraphx rocm gpu cuda streams num_streams vram override' },
  { id: 'models',     label: 'Models',           icon: Layers,     keywords: 'catalog download install model experimental license sha256' },
  { id: 'output',     label: 'Output & Preview', icon: HardDrive,  keywords: 'output folder path filename descriptive naming encoding preview height fps video-compare cli flags 10-bit split' },
  { id: 'folders',    label: 'Folders & Logs',   icon: FolderOpen, keywords: 'vapoursynth vs plugins scripts config logs directory folder open' },
];

const ACCENT_SWATCHES = [
  { name: 'Teal (Default)', hex: '#3fb9a6' },
  { name: 'Cyan',           hex: '#46b5d1' },
  { name: 'Indigo',         hex: '#7c8cf8' },
  { name: 'Emerald',        hex: '#4cc38a' },
  { name: 'Rose',           hex: '#e26d8a' },
  { name: 'Amber',          hex: '#df9c4e' },
];

const COMPARE_FLAG_CHIPS = [
  { flag: '-W', label: '-W Fit display' },
  { flag: '-c', label: '-c Controls' },
  { flag: '-b', label: '-b 10-bit' },
  { flag: '-d', label: '-d HiDPI' },
  { flag: '-m split', label: '-m split' },
  { flag: '-a on', label: '-a Loop' },
];

const PillSwitch = ({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    onClick={() => onChange(!checked)}
    className={`relative w-9 h-5 rounded-full border transition-colors flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 ${
      checked ? 'bg-accent-500 border-accent-500' : 'bg-ink-800 border-ink-700'
    }`}
  >
    <span
      className={`absolute top-[2px] left-[2px] w-3.5 h-3.5 rounded-full transition-transform ${
        checked ? 'translate-x-4 bg-accent-ink' : 'translate-x-0 bg-ink-300'
      }`}
    />
  </button>
);

export const SettingsModal = memo<SettingsModalProps>(({
  show,
  onModelsUpdated,
  onClose,
  defaultBackend,
  onChangeBackend,
  showBackendOverrides,
  onToggleBackendOverrides,
  numStreams,
  onUpdateNumStreams,
  videoCompareArgs,
  onUpdateVideoCompareArgs,
  onResetVideoCompareArgs,
  defaultOutputFolder,
  onUpdateDefaultOutputFolder,
  onResetDefaultOutputFolder,
  descriptiveNamingEnabled,
  onUpdateDescriptiveNamingEnabled,
  discordRichPresenceSettings,
  onUpdateDiscordRichPresenceSettings,
  mainColor,
  onChangeMainColor,
  onResetMainColor,
  accentColor,
  onChangeAccentColor,
  onResetAccentColor,
  onOpenUpdateReport,
}) => {
  const [activeCategory, setActiveCategory] = useState<CategoryId>('general');
  const [search, setSearch] = useState('');
  const [showVideoCompareOptions, setShowVideoCompareOptions] = useState(false);
  const [updateNotes, setUpdateNotes] = useState<UpdateReportSnapshot | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const saveTimerRef = useRef<number | null>(null);

  const flashSaved = (msg = 'Saved automatically') => {
    setSavedNotice(msg);
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => setSavedNotice(null), 1800);
  };

  useEffect(() => {
    if (!show) return;
    window.electronAPI.getUpdateReport()
      .then(setUpdateNotes)
      .catch(error => console.error('Failed to read the update report:', error));
  }, [show]);

  useEffect(() => () => {
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
  }, []);

  if (!show) return null;

  const handleOpenLogsFolder = async () => {
    try { await window.electronAPI.openLogsFolder(); }
    catch (error) { console.error('Error opening logs folder:', error); }
  };
  const handleOpenConfigFolder = async () => {
    try { await window.electronAPI.openConfigFolder(); }
    catch (error) { console.error('Error opening config folder:', error); }
  };
  const handleOpenVSPluginsFolder = async () => {
    try { await window.electronAPI.openVSPluginsFolder(); }
    catch (error) { console.error('Error opening VS plugins folder:', error); }
  };
  const handleOpenVSScriptsFolder = async () => {
    try { await window.electronAPI.openVSScriptsFolder(); }
    catch (error) { console.error('Error opening VS scripts folder:', error); }
  };

  const handleSelectDefaultOutputFolder = async () => {
    try {
      const folder = await window.electronAPI.selectFolder();
      if (folder) {
        onUpdateDefaultOutputFolder(folder);
        flashSaved();
      }
    } catch (error) {
      console.error('Error selecting default output folder:', error);
    }
  };

  const saveDiscordRichPresenceSettings = async (enabled: boolean) => {
    try {
      await onUpdateDiscordRichPresenceSettings({ enabled });
      flashSaved();
    } catch (error) {
      console.error('Unable to save Discord Rich Presence settings:', error);
    }
  };

  const compareFlagRegex = (flag: string) =>
    new RegExp(`(^|\\s)${flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`);

  const hasCompareFlag = (args: string, flag: string) => compareFlagRegex(flag).test(args);

  const toggleCompareFlag = (flag: string) => {
    const trimmed = videoCompareArgs.trim();
    const next = hasCompareFlag(trimmed, flag)
      ? trimmed.replace(compareFlagRegex(flag), '$1').replace(/\s+/g, ' ').trim()
      : `${trimmed ? `${trimmed} ` : ''}${flag}`;
    onUpdateVideoCompareArgs(next);
    flashSaved();
  };

  const query = search.trim().toLowerCase();
  const visibleCategories = query
    ? CATEGORIES.filter(cat => cat.label.toLowerCase().includes(query) || cat.keywords.includes(query))
    : CATEGORIES;

  const hasUpdateDecisions = (updateNotes?.decisions.length ?? 0) > 0;
  const hasUpdateCard = Boolean(updateNotes && (updateNotes.report || hasUpdateDecisions));

  const renderCategory = (catId: CategoryId) => {
    if (catId === 'general') {
      return (
        <div key="general" className="space-y-5">
          <div className="pb-2.5 border-b border-ink-800">
            <h2 className="text-[15px] font-semibold text-ink-100">General</h2>
            <p className="text-[12px] text-ink-500 mt-0.5">Session behaviour, integrations, Python packages, and release notes.</p>
          </div>

          {hasUpdateCard && updateNotes && (
            <div className="space-y-2">
              <p className="font-display text-[10.5px] font-semibold uppercase tracking-[0.11em] text-ink-500">Last Update</p>
              <button
                type="button"
                onClick={() => { onClose(); onOpenUpdateReport(); }}
                className="w-full px-3.5 py-2.5 rounded-lg border border-warn-500/35 bg-warn-500/[0.08] hover:bg-warn-500/[0.13] flex items-center gap-3 text-left transition-colors group"
              >
                <PackageCheck className="w-4 h-4 text-warn-400 flex-shrink-0" />
                <div className="flex-1 min-w-0">
                  <p className="text-[12.5px] font-medium text-ink-100 truncate">
                    {updateNotes.report ? `What changed in ${updateNotes.report.toVersion}` : 'Edited filters to review'}
                    {updateNotes.report?.fromVersion && (
                      <span className="text-ink-500 font-normal"> (from {updateNotes.report.fromVersion})</span>
                    )}
                  </p>
                </div>
                {hasUpdateDecisions && (
                  <span className="px-2 py-0.5 rounded-full bg-warn-500/20 text-warn-400 text-[10.5px] font-semibold whitespace-nowrap">
                    {updateNotes.decisions.length} need{updateNotes.decisions.length === 1 ? 's' : ''} a decision
                  </span>
                )}
                <ChevronRight className="w-3.5 h-3.5 text-ink-500 group-hover:text-ink-300 flex-shrink-0" />
              </button>
            </div>
          )}

          <div className="space-y-2">
            <p className="font-display text-[10.5px] font-semibold uppercase tracking-[0.11em] text-ink-500">Session &amp; Integrations</p>
            <div className="rounded-lg border border-ink-800 bg-ink-900 overflow-hidden">
              <StartupSessionSettings onChanged={() => flashSaved()} />
              <div className="px-3.5 py-3 flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-[12.5px] font-medium text-ink-200">Discord Rich Presence</p>
                  <p className="text-[11px] text-ink-500 mt-0.5">
                    Show whether Vapourkit is ready or processing, with live progress. Privacy Mode hides Rich Presence entirely.
                  </p>
                </div>
                <PillSwitch
                  checked={discordRichPresenceSettings.enabled}
                  onChange={(enabled) => void saveDiscordRichPresenceSettings(enabled)}
                  label="Enable Discord Rich Presence"
                />
              </div>
            </div>
          </div>

          <PackageVersionsSettings onChanged={() => flashSaved()} />
        </div>
      );
    }

    if (catId === 'appearance') {
      return (
        <div key="appearance" className="space-y-5">
          <div className="pb-2.5 border-b border-ink-800">
            <h2 className="text-[15px] font-semibold text-ink-100">Appearance</h2>
            <p className="text-[12px] text-ink-500 mt-0.5">Customize the dark surface tint and highlight accent throughout Vapourkit.</p>
          </div>

          <div className="space-y-2">
            <p className="font-display text-[10.5px] font-semibold uppercase tracking-[0.11em] text-ink-500">Live Preview</p>
            <div className="rounded-lg border border-ink-800 bg-ink-950 px-3.5 py-2.5 flex items-center gap-2.5 flex-wrap">
              <span className="px-2.5 py-1 rounded-md bg-accent-500 text-accent-ink text-[11px] font-bold">Start processing</span>
              <span className="px-2 py-0.5 rounded bg-accent-500/15 border border-accent-500/50 text-accent-300 text-[10.5px] font-semibold">Clip 2 · Custom</span>
              <span className="text-[11px] text-ink-500">Buttons, active rails, and highlights update live.</span>
            </div>
          </div>

          <div className="space-y-2">
            <p className="font-display text-[10.5px] font-semibold uppercase tracking-[0.11em] text-ink-500">Colors</p>
            <div className="rounded-lg border border-ink-800 bg-ink-900 overflow-hidden divide-y divide-ink-800/70">
              <div className="px-3.5 py-3 space-y-2.5">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-[12.5px] font-medium text-ink-200">Accent Color</p>
                    <p className="text-[11px] text-ink-500 mt-0.5">Highlights, active tabs, custom workflow rails, and primary actions.</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => { onResetAccentColor(); flashSaved(); }}
                    disabled={accentColor === DEFAULT_ACCENT_COLOR}
                    className="text-[11px] text-accent-400 hover:text-accent-300 disabled:text-ink-600 disabled:cursor-not-allowed flex-shrink-0"
                  >
                    Reset
                  </button>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  {ACCENT_SWATCHES.map(sw => {
                    const active = accentColor.toLowerCase() === sw.hex;
                    return (
                      <button
                        key={sw.hex}
                        type="button"
                        title={sw.name}
                        aria-label={`Set accent color to ${sw.name}`}
                        onClick={() => { onChangeAccentColor(sw.hex); flashSaved(); }}
                        className={`w-6 h-6 rounded-md border-2 transition-transform hover:scale-105 ${
                          active ? 'border-ink-100 ring-1 ring-black/60' : 'border-transparent'
                        }`}
                        style={{ backgroundColor: sw.hex }}
                      />
                    );
                  })}
                  <span className="w-px h-4 bg-ink-800 mx-0.5" />
                  <input
                    id="accent-color"
                    type="color"
                    value={accentColor}
                    onChange={(event) => { onChangeAccentColor(event.target.value); flashSaved(); }}
                    aria-label="Choose custom accent color"
                    className="w-8 h-6 p-0.5 rounded bg-ink-950 border border-ink-750 cursor-pointer"
                  />
                  <code className="text-[11px] font-mono text-ink-400 uppercase">{accentColor}</code>
                </div>
              </div>

              <div className="px-3.5 py-3 flex items-center justify-between gap-3">
                <label htmlFor="main-color" className="min-w-0 cursor-pointer">
                  <p className="text-[12.5px] font-medium text-ink-200">Surface Tint</p>
                  <p className="text-[11px] text-ink-500 mt-0.5">Subtly tint interface surfaces while keeping the application dark.</p>
                </label>
                <div className="flex items-center gap-2 flex-shrink-0">
                  <input
                    id="main-color"
                    type="color"
                    value={mainColor}
                    onChange={(event) => { onChangeMainColor(event.target.value); flashSaved(); }}
                    aria-label="Choose main color"
                    className="w-8 h-6 p-0.5 rounded bg-ink-950 border border-ink-750 cursor-pointer"
                  />
                  <code className="w-[62px] text-[11px] font-mono text-ink-400 uppercase">{mainColor}</code>
                  <button
                    type="button"
                    onClick={() => { onResetMainColor(); flashSaved(); }}
                    disabled={mainColor === DEFAULT_MAIN_COLOR}
                    className="text-[11px] text-accent-400 hover:text-accent-300 disabled:text-ink-600 disabled:cursor-not-allowed"
                  >
                    Reset
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      );
    }

    if (catId === 'engine') {
      return (
        <div key="engine" className="space-y-5">
          <div className="pb-2.5 border-b border-ink-800">
            <h2 className="text-[15px] font-semibold text-ink-100">Engine &amp; GPU</h2>
            <p className="text-[12px] text-ink-500 mt-0.5">Default inference runtime, GPU selection, and stream concurrency.</p>
          </div>

          <div className="space-y-2">
            <p className="font-display text-[10.5px] font-semibold uppercase tracking-[0.11em] text-ink-500">Default Inference Backend</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {BACKENDS.map(backend => {
                const active = defaultBackend === backend.id;
                return (
                  <button
                    key={backend.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => { onChangeBackend(backend.id); flashSaved(); }}
                    className={`p-3 rounded-lg border text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 ${
                      active
                        ? 'bg-accent-500/12 border-accent-500 text-ink-100'
                        : 'bg-ink-900 border-ink-800 hover:border-ink-700 hover:bg-ink-850/70 text-ink-200'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12.5px] font-semibold">{backend.label}</span>
                      {active && <Check className="w-3.5 h-3.5 text-accent-400 flex-shrink-0" />}
                    </div>
                    <p className="text-[11px] text-ink-500 mt-1 leading-snug">{backend.description}</p>
                  </button>
                );
              })}
            </div>
            {WITHDRAWN_BACKENDS.map(backend => (
              <p key={backend.id} className="text-[11px] text-ink-500 leading-snug">{backend.reason}</p>
            ))}
          </div>

          <div className="space-y-2">
            <p className="font-display text-[10.5px] font-semibold uppercase tracking-[0.11em] text-ink-500">Hardware &amp; Concurrency</p>
            <div className="rounded-lg border border-ink-800 bg-ink-900 overflow-hidden">
              <GpuSettingsSection onChanged={() => flashSaved()} />

              <div className="px-3.5 py-3 border-b border-ink-800/70 flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-[12.5px] font-medium text-ink-200">
                    Concurrent Streams <code className="text-[11px] font-mono text-ink-500 ml-1">num_streams</code>
                  </p>
                  <p className="text-[11px] text-ink-500 mt-0.5">
                    Default is 1. A second stream can speed up small models, but it needs a second copy of the model's memory: when VRAM runs out, renders get much slower.
                  </p>
                </div>
                <div className="inline-flex rounded-md border border-ink-750 bg-ink-950 overflow-hidden divide-x divide-ink-800 flex-shrink-0">
                  {[1, 2, 3, 4].map(n => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => { onUpdateNumStreams(n); flashSaved(); }}
                      aria-pressed={numStreams === n}
                      className={`w-8 h-7 font-mono text-[12px] transition-colors ${
                        numStreams === n
                          ? 'bg-accent-500/20 text-accent-300 font-semibold'
                          : 'text-ink-400 hover:text-ink-100 hover:bg-ink-850'
                      }`}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>

              <div className="px-3.5 py-3 flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-[12.5px] font-medium text-ink-200">Per-filter backend overrides</p>
                  <p className="text-[11px] text-ink-500 mt-0.5">
                    Show a backend selector on each AI model step so individual steps can deviate from the default. Existing overrides keep working when off.
                  </p>
                </div>
                <PillSwitch
                  checked={showBackendOverrides}
                  onChange={(value) => { onToggleBackendOverrides(value); flashSaved(); }}
                  label="Per-filter backend overrides"
                />
              </div>
            </div>
          </div>

          <RocmSettingsSection onChanged={() => flashSaved()} />
        </div>
      );
    }

    if (catId === 'models') {
      return (
        <div key="models" className="space-y-5">
          <div className="pb-2.5 border-b border-ink-800">
            <h2 className="text-[15px] font-semibold text-ink-100">Models</h2>
            <p className="text-[12px] text-ink-500 mt-0.5">Curated upscaling and restoration models available with this release.</p>
          </div>
          <ModelCatalogPanel onInstalled={onModelsUpdated} />
        </div>
      );
    }

    if (catId === 'output') {
      const exampleName = descriptiveNamingEnabled
        ? 'EpisodeName-colorimetry_denoise_4x_resize2160.mkv'
        : 'EpisodeName_processed.mkv';

      return (
        <div key="output" className="space-y-5">
          <div className="pb-2.5 border-b border-ink-800">
            <h2 className="text-[15px] font-semibold text-ink-100">Output &amp; Preview</h2>
            <p className="text-[12px] text-ink-500 mt-0.5">Default render destination, filename format, live encoding preview, and video-compare.</p>
          </div>

          <div className="space-y-2">
            <p className="font-display text-[10.5px] font-semibold uppercase tracking-[0.11em] text-ink-500">Output Files</p>
            <div className="rounded-lg border border-ink-800 bg-ink-900 overflow-hidden divide-y divide-ink-800/70">
              <div className="px-3.5 py-3 space-y-2">
                <div className="flex items-center justify-between">
                  <p className="text-[12.5px] font-medium text-ink-200">Default Output Folder</p>
                  {defaultOutputFolder && (
                    <button
                      type="button"
                      onClick={() => { onResetDefaultOutputFolder(); flashSaved(); }}
                      className="text-[11px] text-accent-400 hover:text-accent-300 inline-flex items-center gap-1"
                    >
                      <RotateCcw className="w-3 h-3" />
                      Reset to input folder
                    </button>
                  )}
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={defaultOutputFolder || ''}
                    readOnly
                    className="flex-1 min-w-0 h-7 bg-ink-950 border border-ink-750 rounded px-2 text-[12px] text-ink-300 placeholder-ink-500 focus:outline-none focus:border-accent-500"
                    placeholder="Same folder as input video"
                  />
                  <button
                    type="button"
                    onClick={() => void handleSelectDefaultOutputFolder()}
                    className="h-7 px-2.5 rounded inline-flex items-center gap-1.5 text-[11.5px] font-medium bg-ink-850 border border-ink-750 text-ink-200 hover:bg-ink-800 flex-shrink-0"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    Browse
                  </button>
                </div>
              </div>

              <div className="px-3.5 py-3 space-y-2">
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-[12.5px] font-medium text-ink-200">Descriptive Output Filenames</p>
                    <p className="text-[11px] text-ink-500 mt-0.5">
                      Include workflow steps in auto-generated filenames instead of the legacy <code className="font-mono text-ink-300">_processed</code> suffix.
                    </p>
                  </div>
                  <PillSwitch
                    checked={descriptiveNamingEnabled}
                    onChange={(enabled) => { onUpdateDescriptiveNamingEnabled(enabled); flashSaved(); }}
                    label="Descriptive Output Filenames"
                  />
                </div>
                <div className="px-2.5 py-1.5 rounded bg-ink-950 border border-ink-800 font-mono text-[11px] text-accent-300 truncate">
                  → {exampleName}
                </div>
              </div>
            </div>
          </div>

          <PipelineSettingsPanel onChanged={(msg) => flashSaved(msg)} />

          <div className="space-y-2">
            <p className="font-display text-[10.5px] font-semibold uppercase tracking-[0.11em] text-ink-500">Video Compare</p>
            <div className="rounded-lg border border-ink-800 bg-ink-900 px-3.5 py-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <p className="text-[12.5px] font-medium text-ink-200">Command Line Arguments</p>
                <button
                  type="button"
                  onClick={() => { onResetVideoCompareArgs(); flashSaved(); }}
                  className="text-[11px] text-accent-400 hover:text-accent-300 inline-flex items-center gap-1"
                >
                  <RotateCcw className="w-3 h-3" />
                  Reset to -W
                </button>
              </div>
              <input
                type="text"
                value={videoCompareArgs}
                onChange={(e) => { onUpdateVideoCompareArgs(e.target.value); flashSaved(); }}
                className="w-full h-7 bg-ink-950 border border-ink-750 rounded px-2 text-[12px] text-ink-200 font-mono focus:outline-none focus:border-accent-500"
                placeholder="-W"
              />
              <div className="flex flex-wrap gap-1.5">
                {COMPARE_FLAG_CHIPS.map(chip => {
                  const active = hasCompareFlag(videoCompareArgs, chip.flag);
                  return (
                    <button
                      key={chip.flag}
                      type="button"
                      onClick={() => toggleCompareFlag(chip.flag)}
                      aria-pressed={active}
                      className={`px-2 py-0.5 rounded border text-[11px] transition-colors ${
                        active
                          ? 'bg-accent-500/16 border-accent-500/50 text-accent-300 font-semibold'
                          : 'bg-ink-950 border-ink-800 text-ink-400 hover:text-ink-200 hover:border-ink-700'
                      }`}
                    >
                      {chip.label}
                    </button>
                  );
                })}
              </div>
              <div>
                <button
                  type="button"
                  onClick={() => setShowVideoCompareOptions(!showVideoCompareOptions)}
                  className="flex items-center gap-1 text-[11px] text-accent-400 hover:text-accent-300"
                >
                  {showVideoCompareOptions ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                  {showVideoCompareOptions ? 'Hide' : 'Show'} all CLI flags
                </button>
                {showVideoCompareOptions && (
                  <div className="mt-2 px-3 py-2 bg-ink-950 rounded border border-ink-800 max-h-56 overflow-y-auto">
                    <ul className="text-[11px] text-ink-500 space-y-1 font-mono">
                      <li><code className="text-ink-300">-c, --show-controls</code> - show controls</li>
                      <li><code className="text-ink-300">-v, --verbose</code> - enable verbose output</li>
                      <li><code className="text-ink-300">-d, --high-dpi</code> - allow high DPI mode for UHD content</li>
                      <li><code className="text-ink-300">-b, --10-bpc</code> - use 10 bits per color component</li>
                      <li><code className="text-ink-300">-F, --fast-alignment</code> - fast bilinear scaling for alignment</li>
                      <li><code className="text-ink-300">-I, --bilinear-texture</code> - bilinear video texture interpolation</li>
                      <li><code className="text-ink-300">-n, --display-number</code> - open on specific display (0, 1, 2)</li>
                      <li><code className="text-ink-300">-m, --mode</code> - display mode: split, vstack, hstack</li>
                      <li><code className="text-ink-300">-w, --window-size</code> - window size [width]x[height]</li>
                      <li><code className="text-ink-300">-W, --window-fit-display</code> - fit window within display bounds</li>
                      <li><code className="text-ink-300">-a, --auto-loop-mode</code> - auto-loop: off, on, pp (ping-pong)</li>
                      <li><code className="text-ink-300">-f, --frame-buffer-size</code> - frame buffer size (default: 50)</li>
                      <li><code className="text-ink-300">-t, --time-shift</code> - shift right video timestamps</li>
                      <li><code className="text-ink-300">-s, --wheel-sensitivity</code> - mouse wheel sensitivity</li>
                      <li><code className="text-ink-300">-C, --color-space</code> - color space matrix (bt709, bt2020nc)</li>
                      <li><code className="text-ink-300">-A, --color-range</code> - color range (tv, pc)</li>
                      <li><code className="text-ink-300">-P, --color-primaries</code> - color primaries (bt709, bt2020)</li>
                      <li><code className="text-ink-300">-N, --color-trc</code> - transfer characteristics</li>
                      <li><code className="text-ink-300">-T, --tone-map-mode</code> - HDR tone mapping: auto, off, on, rel</li>
                      <li><code className="text-ink-300">--hwaccel</code> - hardware acceleration (cuda, vulkan, etc.)</li>
                    </ul>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      );
    }

    const folderCards = [
      { title: 'VS Plugins', desc: 'VapourSynth filter plugins (.dll / .so)', icon: Package, onClick: handleOpenVSPluginsFolder },
      { title: 'VS Scripts', desc: 'Python & VapourSynth helper scripts', icon: FileCode, onClick: handleOpenVSScriptsFolder },
      { title: 'Config',     desc: 'Filter templates, presets, and app config', icon: Settings, onClick: handleOpenConfigFolder },
      { title: 'Logs',       desc: 'Render stdout, FFmpeg & engine logs', icon: Terminal, onClick: handleOpenLogsFolder },
    ];

    return (
      <div key="folders" className="space-y-5">
        <div className="pb-2.5 border-b border-ink-800">
          <h2 className="text-[15px] font-semibold text-ink-100">Folders &amp; Logs</h2>
          <p className="text-[12px] text-ink-500 mt-0.5">Open Vapourkit's local directories in your system file manager.</p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {folderCards.map(card => {
            const Icon = card.icon;
            return (
              <button
                key={card.title}
                type="button"
                onClick={() => void card.onClick()}
                className="p-3.5 rounded-lg border border-ink-800 bg-ink-900 hover:bg-ink-850 hover:border-accent-500/45 text-left transition-colors group flex flex-col gap-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 text-[12.5px] font-semibold text-ink-100">
                    <Icon className="w-4 h-4 text-ink-400 group-hover:text-accent-400 transition-colors" />
                    {card.title}
                  </span>
                  <FolderOpen className="w-3.5 h-3.5 text-ink-500 group-hover:text-accent-400 transition-colors" />
                </div>
                <p className="text-[11px] text-ink-500">{card.desc}</p>
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <ModalShell
      title="Settings"
      icon={Settings}
      onClose={onClose}
      closeLabel="Close settings"
      className="max-w-[880px] w-full h-[min(620px,88vh)] overflow-hidden flex flex-col"
    >
      <div className="flex-1 min-h-0 flex flex-col sm:flex-row">
        {/* Left Navigation Sidebar */}
        <aside className="sm:w-[210px] flex-shrink-0 bg-ink-950/70 border-b sm:border-b-0 sm:border-r border-ink-800 p-2.5 flex flex-col gap-2.5">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-ink-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search settings…"
              aria-label="Search settings"
              className="w-full h-7 pl-8 pr-7 rounded-md bg-ink-900 border border-ink-800 text-[12px] text-ink-200 placeholder-ink-500 focus:outline-none focus:border-accent-500 transition-colors"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                aria-label="Clear search"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 text-ink-500 hover:text-ink-200"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <nav className="flex sm:flex-col gap-1 overflow-x-auto sm:overflow-visible">
            {visibleCategories.length === 0 ? (
              <p className="px-2 py-1.5 text-[11px] text-ink-500">No matches</p>
            ) : (
              visibleCategories.map(cat => {
                const Icon = cat.icon;
                const active = !query && activeCategory === cat.id;
                const badgeCount = cat.id === 'general' && hasUpdateDecisions ? updateNotes!.decisions.length : 0;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => { setActiveCategory(cat.id); setSearch(''); }}
                    className={`h-8 px-2.5 rounded-md flex items-center gap-2 text-[12px] whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 ${
                      active
                        ? 'bg-accent-500/15 text-accent-300 font-semibold'
                        : 'text-ink-400 hover:text-ink-100 hover:bg-ink-850'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5 flex-shrink-0" />
                    <span className="truncate">{cat.label}</span>
                    {badgeCount > 0 && (
                      <span className="ml-auto px-1.5 py-0.5 rounded-full bg-warn-500/20 text-warn-400 text-[10px] font-bold leading-none">
                        {badgeCount}
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </nav>
        </aside>

        {/* Main Content Pane */}
        <div className="flex-1 min-w-0 overflow-y-auto px-5 py-4 space-y-6">
          {query ? (
            visibleCategories.length === 0 ? (
              <div className="py-12 text-center text-[12.5px] text-ink-500">
                No settings match “<span className="text-ink-300">{search}</span>”.
              </div>
            ) : (
              visibleCategories.map((cat, idx) => (
                <div key={cat.id} className={idx > 0 ? 'pt-5 border-t border-ink-800' : ''}>
                  {renderCategory(cat.id)}
                </div>
              ))
            )
          ) : (
            renderCategory(activeCategory)
          )}
        </div>
      </div>

      {/* Footer */}
      <div className="h-9 flex-shrink-0 flex items-center justify-between gap-2 px-4 border-t border-ink-800 bg-ink-900 text-[11px] text-ink-500">
        <span className={`text-accent-400 font-medium transition-opacity ${savedNotice ? 'opacity-100' : 'opacity-0'}`}>
          ✓ {savedNotice || 'Saved automatically'}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <kbd className="px-1.5 py-0.5 bg-ink-850 border border-ink-750 rounded text-[10px] font-mono text-ink-300">Esc</kbd>
          <span>to close</span>
        </span>
      </div>
    </ModalShell>
  );
});
