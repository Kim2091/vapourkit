import { memo, useState, useMemo, useEffect } from 'react';
import { AlertTriangle, Circle, Cpu, Download, Hammer, RefreshCw, Trash2 } from 'lucide-react';
import type { BackendId, ModelFile } from '../electron.d';
import { ask } from '../utils/dialogs';
import {
  engineSize,
  engineSummary,
  enginePrecision,
  filterModels,
  groupModel,
  groupModels,
  samePath,
  stepModelText,
  type ModelGroup,
} from '../utils/modelUtils';
import { getBackendDescriptor } from '../utils/backends';
import { staleText, type EngineStaleReason } from '../../electron/engineCatalog';
import { PickerChip, PickerModal, PickerRow, PickerSidebarSection } from './PickerModal';
import { groupByCategories, matchesQuery } from './pickerFilters';
import { useFavoritesAndRecents } from './useFavoritesAndRecents';
import { ModelEditDialog } from './ModelEditDialog';
import { toCategories } from '../utils/categories';
import type { EngineBuildRequest } from '../hooks/useBackendOperations';

interface ModelSelectorModalProps {
  isOpen: boolean;
  onClose: () => void;
  availableModels: ModelFile[];
  backendId: BackendId;
  onSelectModel: (modelPath: string) => void;
  onEditModel?: (model: ModelFile) => void;
  onImportModel?: () => void;
  /** Opens the build page for a new engine, or a rebuild of one. */
  onBuildEngine?: (request: EngineBuildRequest) => void;
  onModelsUpdated?: () => Promise<void>;
  currentSelection?: string;
}

const STORE = {
  favoritesKey: 'vapourkit_favorite_models',
  recentKey: 'vapourkit_recent_models',
  field: 'path',
  what: 'model',
};

// Backend labels that should NOT appear as user-facing categories
const BACKEND_LABELS = new Set(['onnx', 'tensorrt', 'trt', 'directml']);

/** Filter out backend labels from a category value */
function filterCategoryBadges(category: string | string[] | undefined): string[] {
  return toCategories(category).filter(c => !BACKEND_LABELS.has(c.toLowerCase()));
}

/** The model type, as the sidebar and chips name it. */
function getModelType(model: ModelFile): string {
  if (model.modelType === 'vsr') return 'Video';
  if (model.modelType === 'image') return 'Image';
  return 'Other';
}

/** A model's name with its display tag. */
export function modelDisplayName(model: ModelFile): string {
  return model.displayTag ? `${model.name} [${model.displayTag}]` : model.name;
}

/** "76 MB · built 10 Dec": an engine's file size and build date. */
export function engineMeta(engine: ModelFile, now: Date = new Date()): string {
  const parts: string[] = [];
  const bytes = engine.engine?.fileSize ?? 0;
  if (bytes > 0) {
    const mb = bytes / (1024 * 1024);
    parts.push(mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`);
  }
  const builtAt = engine.engine?.builtAt ?? 0;
  if (builtAt > 0) {
    const date = new Date(builtAt);
    const options: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) };
    parts.push(`built ${date.toLocaleDateString('en-GB', options)}`);
  }
  return parts.join(' · ');
}

/**
 * The engine a click on a model's row uses: the one the step already uses,
 * else the newest that does not need rebuilding, else the newest.
 */
export function preferredEngine(group: ModelGroup, currentSelection: string, stale: Record<string, EngineStaleReason[]>): ModelFile | null {
  if (group.engines.length === 0) return null;
  return group.engines.find(engine => samePath(engine.path, currentSelection))
    ?? group.engines.find(engine => !stale[engine.path]?.length)
    ?? group.engines[0];
}

/** A model that can be used as it is: one with an engine, or a diffusion model, which prepares its own. */
const isReady = (group: ModelGroup) => group.engines.length > 0 || groupModel(group).backend === 'diffusion';

/** Whether a group is the one the step uses: its ONNX, or one of its engines. */
function groupHolds(group: ModelGroup, modelPath: string): boolean {
  if (!modelPath) return false;
  return samePath(group.key, modelPath) || group.engines.some(engine => samePath(engine.path, modelPath));
}

/**
 * What the "Current Selection" bar says, in parts: the model's name (which
 * may be cut short), the engine's precision and size, and whether the file
 * is missing (which never is).
 */
export function selectionParts(modelPath: string, models: readonly ModelFile[]): { name: string; detail?: string; status?: string } {
  const model = models.find(candidate => samePath(candidate.path, modelPath));
  if (!model) {
    // Gone from disk: named as the step names it, and said to be missing.
    const text = stepModelText(modelPath, models);
    return text.engine ? { name: text.name, detail: text.engine, status: 'engine missing' } : { name: text.name, status: 'not found' };
  }
  if (model.backend !== 'tensorrt') return { name: modelDisplayName(model) };
  const group = groupModels(models).find(candidate => groupHolds(candidate, modelPath));
  const owner = group?.onnx ?? model;
  return { name: modelDisplayName(owner), detail: engineSummary(model) };
}

/** The "Current Selection" bar's text in one line. */
export function selectionLabel(modelPath: string, models: readonly ModelFile[]): string {
  const parts = selectionParts(modelPath, models);
  return [parts.name, parts.detail, parts.status].filter(Boolean).join(' · ');
}

/** The "Current Selection" bar's text: the name gives way first, the status never. */
function SelectionText({ modelPath, models }: { modelPath: string; models: readonly ModelFile[] }) {
  const parts = selectionParts(modelPath, models);
  const full = selectionLabel(modelPath, models);
  return (
    <span className="flex items-center min-w-0" title={full}>
      <span className="truncate">{parts.name}</span>
      {parts.detail && <span className="flex-shrink-0 whitespace-pre">{` · ${parts.detail}`}</span>}
      {parts.status && <span className="flex-shrink-0 whitespace-pre text-warn-400">{` · ${parts.status}`}</span>}
    </span>
  );
}

export const ModelSelectorModal = memo<ModelSelectorModalProps>(({
  isOpen,
  onClose,
  availableModels,
  backendId,
  onSelectModel,
  onEditModel,
  onImportModel,
  onBuildEngine,
  onModelsUpdated,
  currentSelection = '',
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [selectedUserCategory, setSelectedUserCategory] = useState<string>('All');
  const [selectedStatus, setSelectedStatus] = useState<'all' | 'built' | 'unbuilt'>('all');
  const { favorites, recents, toggleFavorite, addRecent, forget, rename } = useFavoritesAndRecents(STORE);
  const [editingModel, setEditingModel] = useState<ModelFile | null>(null);
  const [stale, setStale] = useState<Record<string, EngineStaleReason[]>>({});
  const buildsEngines = getBackendDescriptor(backendId).requiresEngineBuild;

  // Which engines this machine has outgrown (a TensorRT, GPU or driver
  // change). Asked for once the list is up, so it never holds the list back.
  useEffect(() => {
    if (!isOpen || !buildsEngines) return;
    let cancelled = false;
    window.electronAPI.checkEngines?.()
      .then(result => { if (!cancelled) setStale(result ?? {}); })
      .catch(() => { /* A failed check only leaves the warnings out. */ });
    return () => { cancelled = true; };
  }, [isOpen, buildsEngines, availableModels]);

  // All unique user-defined categories across all models
  const allExistingCategories = useMemo(() => {
    const catSet = new Set<string>();
    availableModels.forEach(m => {
      toCategories(m.category).forEach(c => {
        if (c && !BACKEND_LABELS.has(c.toLowerCase())) catSet.add(c);
      });
    });
    return [...catSet].sort();
  }, [availableModels]);

  // Each model with the engines built from it. Backends that run the ONNX
  // directly list only ONNX models, so they have no engines.
  const allGroups = useMemo(() => groupModels(filterModels(availableModels, backendId)), [availableModels, backendId]);

  const statusCounts = useMemo(() => ({
    all: allGroups.length,
    built: allGroups.filter(isReady).length,
    unbuilt: allGroups.filter(group => !isReady(group)).length,
  }), [allGroups]);

  const statusFilteredGroups = useMemo(() => {
    if (!buildsEngines || selectedStatus === 'all') return allGroups;
    return allGroups.filter(group => (selectedStatus === 'built') === isReady(group));
  }, [allGroups, buildsEngines, selectedStatus]);

  // Models by model type (Image / Video)
  const groupedByType = useMemo(() => groupByCategories(
    statusFilteredGroups,
    group => [getModelType(groupModel(group))],
    group => group.key,
  ), [statusFilteredGroups]);

  const modelTypes = useMemo(() => ['All', ...Object.keys(groupedByType).sort()], [groupedByType]);

  // Models after model-type filter applied
  const typeFilteredGroups = useMemo(() => {
    if (selectedCategory === 'All') return statusFilteredGroups;
    return statusFilteredGroups.filter(group => getModelType(groupModel(group)) === selectedCategory);
  }, [statusFilteredGroups, selectedCategory]);

  // Models by user category (independent of model type filter)
  const groupedByUserCategory = useMemo(() => groupByCategories(
    statusFilteredGroups,
    group => filterCategoryBadges(groupModel(group).category),
    group => group.key,
  ), [statusFilteredGroups]);

  const userCategories = useMemo(() => ['All', ...Object.keys(groupedByUserCategory).sort()], [groupedByUserCategory]);

  // Models of the selected type and category that match the search, by name
  const filteredGroups = useMemo(() => {
    let groups = typeFilteredGroups;

    if (selectedUserCategory !== 'All') {
      groups = groups.filter(group => filterCategoryBadges(groupModel(group).category).includes(selectedUserCategory));
    }

    if (searchQuery.trim()) {
      const query = searchQuery.toLowerCase();
      groups = groups.filter(group => {
        const m = groupModel(group);
        return matchesQuery(query, m.name, m.displayTag, m.description, m.category, getModelType(m))
          || group.engines.some(engine => matchesQuery(query, engine.name, engineSummary(engine)));
      });
    }

    return [...groups].sort((a, b) => groupModel(a).name.localeCompare(groupModel(b).name));
  }, [typeFilteredGroups, selectedUserCategory, searchQuery]);

  // Recent models that still exist (a recent engine shows its model)
  const recentGroups = useMemo(() => {
    const seen = new Set<string>();
    return recents
      .map(entry => statusFilteredGroups.find(group => groupHolds(group, entry.key)))
      .filter((group): group is ModelGroup => !!group && !seen.has(group.key) && !!seen.add(group.key));
  }, [recents, statusFilteredGroups]);

  const isFavoriteGroup = (group: ModelGroup) => favorites.has(group.key) || group.engines.some(engine => favorites.has(engine.path));

  const favoriteGroups = useMemo(() => (
    statusFilteredGroups
      .filter(group => favorites.has(group.key) || group.engines.some(engine => favorites.has(engine.path)))
      .sort((a, b) => groupModel(a).name.localeCompare(groupModel(b).name))
  ), [statusFilteredGroups, favorites]);

  const toggleFavoriteGroup = (group: ModelGroup) => {
    // A favorite saved for one of its engines (before engines were listed
    // under their model) is cleared along with the model's own.
    const keys = [group.key, ...group.engines.map(engine => engine.path)].filter(key => favorites.has(key));
    if (keys.length === 0) toggleFavorite(group.key);
    else keys.forEach(key => toggleFavorite(key));
  };

  const handleSelectModel = (modelPath: string) => {
    addRecent(modelPath);
    onSelectModel(modelPath);
    onClose();
  };

  const handleSelectGroup = (group: ModelGroup) => {
    const engine = buildsEngines ? preferredEngine(group, currentSelection, stale) : null;
    handleSelectModel(engine?.path ?? group.key);
  };

  const handleClearSelection = () => {
    onSelectModel('');
    onClose();
  };

  const requestFor = (group: ModelGroup, rebuild?: ModelFile): EngineBuildRequest | null => {
    if (!group.onnx) return null;
    return {
      onnxPath: group.onnx.path,
      name: group.onnx.name,
      modelType: group.onnx.modelType,
      displayTag: group.onnx.displayTag,
      ...(rebuild ? { rebuild: { enginePath: rebuild.path, precision: enginePrecision(rebuild), size: engineSize(rebuild) } } : {}),
    };
  };

  const handleBuild = (group: ModelGroup, rebuild?: ModelFile) => {
    const request = requestFor(group, rebuild);
    if (!request || !onBuildEngine) return;
    onBuildEngine(request);
    onClose();
  };

  const deleteFile = async (model: ModelFile): Promise<boolean> => {
    try {
      const result = await window.electronAPI.deleteModel(model.path, model.metadataId || model.id);
      if (!result.success) return false;
      forget(model.path);
      if (editingModel?.path === model.path) setEditingModel(null);
      return true;
    } catch (error) {
      console.error('Failed to delete model:', error);
      return false;
    }
  };

  const handleDeleteEngine = async (engine: ModelFile) => {
    if (!(await ask({
      title: 'Delete engine',
      message: `Delete the ${engineSummary(engine)} engine?\n\nThe model stays, and you can build this engine again.`,
      confirmLabel: 'Delete engine',
      tone: 'danger',
    }))) return;
    await deleteFile(engine);
    await onModelsUpdated?.();
  };

  const handleDeleteGroup = async (group: ModelGroup) => {
    const model = groupModel(group);
    const engines = group.onnx ? group.engines : [];
    const diffusion = model.backend === 'diffusion' ? '\n\nThis frees several GB. Using it again means downloading it again.' : '';
    const also = diffusion || (engines.length === 1 ? '\n\nThis also deletes its engine.' : engines.length > 1 ? `\n\nThis also deletes its ${engines.length} engines.` : '');
    if (!(await ask({
      title: 'Delete model',
      message: `Delete model "${modelDisplayName(model)}"?${also}\n\nThis cannot be undone.`,
      confirmLabel: 'Delete model',
      tone: 'danger',
    }))) return;
    // Engines first: the model's package folder goes once nothing is left in it.
    for (const engine of engines) await deleteFile(engine);
    await deleteFile(model);
    await onModelsUpdated?.();
  };

  if (!isOpen) return null;

  const canBuild = buildsEngines && !!onBuildEngine;
  const renderGroup = (group: ModelGroup) => (
    <ModelItem
      key={group.key}
      group={group}
      buildsEngines={buildsEngines}
      currentSelection={currentSelection}
      stale={stale}
      isFavorite={isFavoriteGroup(group)}
      onToggleFavorite={() => toggleFavoriteGroup(group)}
      onSelect={() => handleSelectGroup(group)}
      onUseEngine={engine => handleSelectModel(engine.path)}
      onBuild={canBuild && group.onnx && group.onnx.backend === 'onnx' ? rebuild => handleBuild(group, rebuild) : undefined}
      onDeleteEngine={engine => { void handleDeleteEngine(engine); }}
      onDelete={() => { void handleDeleteGroup(group); }}
      onEdit={() => (onEditModel || setEditingModel)(groupModel(group))}
    />
  );

  return (
    <>
      {editingModel && (
        <ModelEditDialog
          model={editingModel}
          backendId={backendId}
          categorySuggestions={allExistingCategories}
          onClose={() => setEditingModel(null)}
          onSaved={async () => {
            setEditingModel(null);
            await onModelsUpdated?.();
          }}
          onRenamed={rename}
          onDelete={model => {
            const group = allGroups.find(candidate => groupModel(candidate).path === model.path);
            if (group) void handleDeleteGroup(group);
          }}
        />
      )}

      <PickerModal
        title="Select Model"
        icon={Cpu}
        closeLabel="Close model selector"
        onClose={onClose}
        headerActions={onImportModel && (
          <button
            onClick={() => {
              onImportModel();
              onClose();
            }}
            className="h-7 px-2.5 rounded inline-flex items-center gap-1.5 text-[11.5px] font-semibold bg-accent-500/10 border border-accent-500/40 text-accent-300 hover:bg-accent-500/20 transition-colors"
          >
            <Download className="w-3.5 h-3.5" />
            Import Model
          </button>
        )}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        searchPlaceholder="Search models by name, category, type, or description..."
        sidebar={
          <>
            {/* Built or not - only for engine-building backends with both kinds present */}
            {buildsEngines && statusCounts.built > 0 && statusCounts.unbuilt > 0 && (
              <PickerSidebarSection
                label="Engines"
                className="mb-1"
                options={[
                  { key: 'all', label: 'All Models', count: statusCounts.all },
                  { key: 'built', label: 'Ready to Use', count: statusCounts.built },
                  { key: 'unbuilt', label: 'Not Built Yet', count: statusCounts.unbuilt },
                ]}
                selected={selectedStatus}
                onSelect={key => setSelectedStatus(key as 'all' | 'built' | 'unbuilt')}
              />
            )}
            <PickerSidebarSection
              label="Model Type"
              className="mb-1"
              options={modelTypes.map(type => ({
                key: type,
                label: type,
                count: type === 'All' ? statusFilteredGroups.length : (groupedByType[type]?.length || 0),
              }))}
              selected={selectedCategory}
              onSelect={setSelectedCategory}
            />
            <PickerSidebarSection
              label="Categories"
              options={userCategories.map(cat => ({
                key: cat,
                label: cat,
                count: cat === 'All'
                  ? typeFilteredGroups.length
                  : typeFilteredGroups.filter(group => filterCategoryBadges(groupModel(group).category).includes(cat)).length,
              }))}
              selected={selectedUserCategory}
              onSelect={setSelectedUserCategory}
            />
          </>
        }
        current={currentSelection ? {
          label: <SelectionText modelPath={currentSelection} models={availableModels} />,
          clearLabel: 'Clear Selection',
          onClear: handleClearSelection,
        } : null}
        showPinned={!searchQuery && selectedCategory === 'All'}
        favorites={favoriteGroups}
        recents={recentGroups}
        items={filteredGroups}
        itemsTitle={searchQuery ? 'Search Results' : selectedCategory === 'All' ? 'All Models' : selectedCategory}
        emptyText="No models found"
        emptyExtra={!searchQuery && onImportModel && (
          <button
            onClick={() => {
              onImportModel();
              onClose();
            }}
            className="mt-3 h-8 px-3 rounded-md inline-flex items-center gap-2 text-[12.5px] font-semibold bg-accent-500/10 border border-accent-500/40 text-accent-300 hover:bg-accent-500/20 transition-colors"
          >
            <Download className="w-4 h-4" />
            Import a Model
          </button>
        )}
        renderItem={renderGroup}
        noun="models"
        favoriteCount={favoriteGroups.length}
      />
    </>
  );
});

ModelSelectorModal.displayName = 'ModelSelectorModal';

// Small buttons in a model's engine list: one height, one look, fixed widths
// so Use, Rebuild and Delete line up down the list.
const ENGINE_BTN = 'h-[22px] px-2 rounded inline-flex items-center justify-center gap-1 text-[11px] font-medium border transition-colors flex-shrink-0';
const ENGINE_BTN_PLAIN = `${ENGINE_BTN} bg-ink-850 border-ink-750 text-ink-300 hover:bg-ink-800 hover:border-ink-700 hover:text-ink-100 disabled:opacity-40 disabled:pointer-events-none`;
const ENGINE_BTN_WARN = `${ENGINE_BTN} bg-warn-500/10 border-warn-500/40 text-warn-300 hover:bg-warn-500/20`;
const USE_W = 'w-[44px]';
const REBUILD_W = 'w-[78px]';
// The header's build button has one width whatever it says, so the star after it stays put.
const BUILD_BTN = 'w-[124px] h-6 mx-0.5 rounded inline-flex items-center justify-center gap-1 text-[11px] border transition-colors flex-shrink-0';

/**
 * Whether an engine can be built again from its model, and the button's
 * tooltip: what the rebuild makes, or why there is none.
 */
export function rebuildInfo(engine: ModelFile, hasSource: boolean): { enabled: boolean; title: string } {
  if (!hasSource) return { enabled: false, title: 'Can\'t rebuild: the ONNX model it was built from is not installed' };
  const precision = enginePrecision(engine);
  if (!precision) return { enabled: false, title: 'Can\'t rebuild: its precision is not recorded. Use Build new engine to make one.' };
  if (!engineSize(engine)) {
    return { enabled: true, title: `Build this engine again at ${precision.toUpperCase()}. Its size is not recorded, so it is built for videos up to 1080p.` };
  }
  return { enabled: true, title: `Build this engine again with the same precision and size (${engineSummary(engine)})` };
}

interface ModelItemProps {
  group: ModelGroup;
  buildsEngines: boolean;
  currentSelection: string;
  stale: Record<string, EngineStaleReason[]>;
  isFavorite: boolean;
  onToggleFavorite: () => void;
  onSelect: () => void;
  onUseEngine: (engine: ModelFile) => void;
  /** Opens the build page: a new engine, or a rebuild of the one given. */
  onBuild?: (rebuild?: ModelFile) => void;
  onDeleteEngine: (engine: ModelFile) => void;
  onDelete: () => void;
  onEdit: () => void;
}

const ModelItem = memo<ModelItemProps>(({
  group,
  buildsEngines,
  currentSelection,
  stale,
  isFavorite,
  onToggleFavorite,
  onSelect,
  onUseEngine,
  onBuild,
  onDeleteEngine,
  onDelete,
  onEdit,
}) => {
  const model = groupModel(group);
  const userCategoryBadges = filterCategoryBadges(model.category);
  const isDiffusion = model.backend === 'diffusion';
  const showEngines = buildsEngines && group.onnx !== null && !isDiffusion;
  const notBuilt = showEngines && group.engines.length === 0;

  return (
    <PickerRow
      title={modelDisplayName(model)}
      badges={
        <>
          {notBuilt && (
            <span className="inline-flex items-center h-[18px] px-1.5 rounded border border-warn-500/40 bg-warn-500/10 text-warn-300 text-[10px] flex-shrink-0">
              Not built yet
            </span>
          )}
          {!group.onnx && (
            <span className="inline-flex items-center h-[18px] px-1.5 rounded border border-ink-750 bg-ink-850 text-ink-400 text-[10px] flex-shrink-0" title="The ONNX model this engine was built from is not installed, so it cannot be rebuilt">
              Engine only · {engineSummary(model)}
            </span>
          )}
          {isDiffusion && (
            <PickerChip className="text-ink-300">Diffusion · NVIDIA only</PickerChip>
          )}
          {model.modelType && (
            <PickerChip className="text-ink-300">{getModelType(model)}</PickerChip>
          )}
          {/* A backend that runs the ONNX directly runs it at this precision. */}
          {!buildsEngines && !isDiffusion && (
            <PickerChip className="text-ink-400">{model.precision}</PickerChip>
          )}
          {userCategoryBadges.map((cat, index) => (
            <PickerChip key={index}>{cat}</PickerChip>
          ))}
        </>
      }
      description={model.description}
      details={showEngines && group.engines.length > 0 && (
        <div className="mt-1 mb-0.5 border-l-2 border-ink-800 pl-1.5" onClick={e => e.stopPropagation()}>
          {group.engines.map(engine => {
            const inUse = samePath(engine.path, currentSelection);
            const reasons = stale[engine.path] ?? [];
            const needsRebuild = reasons.length > 0;
            const staleNote = needsRebuild ? staleText(reasons) : null;
            const rebuild = rebuildInfo(engine, group.onnx !== null);
            return (
              <div
                key={engine.path}
                className={`flex items-center gap-2 h-[26px] pl-1.5 pr-0.5 rounded text-[11px] ${inUse ? 'bg-accent-500/10' : 'hover:bg-ink-850 cursor-pointer'}`}
                onClick={() => { if (!inUse) onUseEngine(engine); }}
                title={staleNote?.full}
              >
                {needsRebuild
                  ? <AlertTriangle className="w-3 h-3 text-warn-400 flex-shrink-0" aria-label="Needs rebuild" />
                  : <Circle className={`w-2.5 h-2.5 flex-shrink-0 mx-[1px] ${inUse ? 'fill-accent-400 text-accent-400' : 'text-ink-600'}`} aria-hidden="true" />}
                <span className={`w-[150px] flex-shrink-0 truncate font-medium ${inUse ? 'text-ink-100' : 'text-ink-300'}`}>
                  {engineSummary(engine)}
                </span>
                <span className="w-[130px] flex-shrink-0 truncate text-ink-500 tabular-nums">{engineMeta(engine)}</span>
                <span className="flex-1 min-w-0 flex items-center gap-2">
                  {inUse && <span className="font-medium text-accent-400 flex-shrink-0">In use</span>}
                  {staleNote && <span className="text-warn-300 truncate">{staleNote.short}</span>}
                </span>
                <span className="flex items-center justify-end gap-1 flex-shrink-0">
                  {inUse ? (
                    <span className={`${USE_W} flex-shrink-0`} aria-hidden="true" />
                  ) : (
                    <button
                      onClick={(e) => { e.stopPropagation(); onUseEngine(engine); }}
                      className={`${ENGINE_BTN_PLAIN} ${USE_W}`}
                      title="Use this engine for the step"
                    >
                      Use
                    </button>
                  )}
                  {buildsEngines && (
                    <button
                      onClick={(e) => { e.stopPropagation(); if (rebuild.enabled) onBuild?.(engine); }}
                      disabled={!rebuild.enabled || !onBuild}
                      className={`${needsRebuild && rebuild.enabled ? ENGINE_BTN_WARN : ENGINE_BTN_PLAIN} ${REBUILD_W}`}
                      title={rebuild.title}
                    >
                      <RefreshCw className="w-3 h-3" />
                      Rebuild
                    </button>
                  )}
                  <button
                    onClick={(e) => { e.stopPropagation(); onDeleteEngine(engine); }}
                    className="h-[22px] w-[22px] rounded grid place-items-center flex-shrink-0 text-ink-500 hover:text-bad-400 hover:bg-bad-500/10 transition-colors"
                    title="Delete this engine"
                    aria-label="Delete this engine"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                  {/* Under the header's favourite star, so the line ends where the header's buttons do. */}
                  <span className="w-6 flex-shrink-0" aria-hidden="true" />
                </span>
              </div>
            );
          })}
        </div>
      )}
      actions={buildsEngines && (onBuild ? (
        <button
          onClick={(e) => { e.stopPropagation(); onBuild(); }}
          className={notBuilt
            ? `${BUILD_BTN} font-semibold bg-accent-500/10 border-accent-500/40 text-accent-300 hover:bg-accent-500/20`
            : `${BUILD_BTN} font-medium bg-ink-850 border-ink-750 text-ink-300 hover:bg-ink-800 hover:border-ink-700 hover:text-ink-100`}
          title={notBuilt ? 'Build a TensorRT engine for this model' : 'Build another engine for this model, for another size or precision'}
        >
          <Hammer className="w-3 h-3" />
          {notBuilt ? 'Build engine' : 'Build new engine'}
        </button>
      ) : (
        <span className={`${BUILD_BTN} border-transparent`} aria-hidden="true" />
      ))}
      fullWidthDetails
      showSelectedMark={false}
      noun="model"
      isSelected={groupHolds(group, currentSelection)}
      isFavorite={isFavorite}
      onSelect={onSelect}
      onToggleFavorite={onToggleFavorite}
      onEdit={onEdit}
      onDelete={onDelete}
    />
  );
});

ModelItem.displayName = 'ModelItem';
