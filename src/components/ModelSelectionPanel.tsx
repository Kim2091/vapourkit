import { memo } from 'react';
import type { BackendId, ModelFile, ColorimetrySettings, FilterTemplate, VideoInfo, Filter } from '../electron.d';
import { DynamicFilterPanel, type LutPanelActions } from './DynamicFilterPanel';
import { ColorimetryPanel } from './ColorimetryPanel';
import type { WorkflowScopeInfo } from './ClipWorkflowSwitch';
import type { EngineBuildRequest } from '../hooks/useBackendOperations';

interface ModelSelectionPanelProps {
  availableModels: ModelFile[];
  isProcessing: boolean;
  defaultBackend: BackendId;
  showBackendOverrides: boolean;
  numStreams: number;
  colorimetrySettings: ColorimetrySettings;
  videoInfo: VideoInfo | null;
  filterTemplates: FilterTemplate[];
  filters: Filter[];
  onImportClick: () => void;
  /** Opens the build page for a model's engine, for the step that asked. */
  onBuildEngine?: (request: EngineBuildRequest, stepId?: string) => void;
  onModelsUpdated?: () => Promise<void>;
  onColorimetryChange: (settings: ColorimetrySettings) => void;
  onFiltersChange: (filters: Filter[]) => void;
  onSaveTemplate?: (template: FilterTemplate) => Promise<boolean>;
  onDeleteTemplate?: (name: string) => Promise<boolean>;
  onRestoreTemplates?: () => Promise<string[]>;
  onRefreshTemplates?: () => Promise<void>;
  onOpenFilterEditor?: (filter: Filter) => void;
  /** The step open in a visual editor, if any. */
  openEditorId?: string | null;
  lut?: LutPanelActions;
  beginStepPatch?: (stepId: string) => (patch: (step: Filter) => Filter) => boolean;
  chainEpoch?: number;
  /** Active timeline workflow scope, welded directly onto the Filters section. */
  workflowScope?: WorkflowScopeInfo | null;
}

export const ModelSelectionPanel = memo<ModelSelectionPanelProps>(({
  availableModels,
  isProcessing,
  defaultBackend,
  showBackendOverrides,
  numStreams,
  colorimetrySettings,
  videoInfo,
  filterTemplates,
  filters,
  onColorimetryChange,
  onFiltersChange,
  onSaveTemplate,
  onDeleteTemplate,
  onRestoreTemplates,
  onRefreshTemplates,
  onImportClick,
  onBuildEngine,
  onModelsUpdated,
  onOpenFilterEditor,
  openEditorId,
  lut,
  beginStepPatch,
  chainEpoch,
  workflowScope = null,
}: ModelSelectionPanelProps) => {
  return (
    <>
      {/* Colorimetry Panel — video-wide, stays above per-clip Filters scope */}
      <ColorimetryPanel
        settings={colorimetrySettings}
        isProcessing={isProcessing}
        videoInfo={videoInfo}
        onSettingsChange={onColorimetryChange}
      />

      {/* Filter Panel — scope welded directly to this section */}
      <DynamicFilterPanel
        title="Filters"
        filters={filters}
        filterTemplates={filterTemplates}
        isProcessing={isProcessing}
        availableModels={availableModels}
        defaultBackend={defaultBackend}
        showBackendOverrides={showBackendOverrides}
        defaultNumStreams={numStreams}
        onFiltersChange={onFiltersChange}
        onSaveTemplate={onSaveTemplate}
        onDeleteTemplate={onDeleteTemplate}
        onRestoreTemplates={onRestoreTemplates}
        onRefreshTemplates={onRefreshTemplates}
        onImportClick={onImportClick}
        onBuildEngine={onBuildEngine}
        onModelsUpdated={onModelsUpdated}
        onOpenFilterEditor={onOpenFilterEditor}
        openEditorId={openEditorId}
        lut={lut}
        beginStepPatch={beginStepPatch}
        chainEpoch={chainEpoch}
        mainVideoPath={videoInfo?.path}
        workflowScope={workflowScope}
      />
    </>
  );
});
