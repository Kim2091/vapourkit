// src/components/AppModals.tsx - Extracted modal renderings from App.tsx

import { memo, type Dispatch, type SetStateAction } from 'react';
import type { ModelImportProgress } from '../electron.d';
import type { CustomSize, ImportForm, SizeChoice } from '../utils/engineBuildForm';
import { ImportModelModal } from './ImportModelModal';
import { SettingsModal } from './SettingsModal';
import { AboutModal } from './AboutModal';
import { PluginsModal } from './PluginsModal';
import { UpdateNotificationModal } from './UpdateNotificationModal';
import { VsMlrtUpdateModal } from './VsMlrtUpdateModal';
import { UpdateReportModal } from './UpdateReportModal';
import { FilterImportModal } from './FilterImportModal';
import type { BackendId, DiscordRichPresenceSettings, UpdateInfo, VsMlrtVersionInfo } from '../electron';

interface AppModalsProps {
  onModelsUpdated?: () => Promise<void>;
  // Import Model
  showImportModal: boolean;
  onCloseImportModal: () => void;
  isImporting: boolean;
  importForm: ImportForm;
  setImportForm: Dispatch<SetStateAction<ImportForm>>;
  handleSelectOnnxFile: () => void;
  handleImportModel: () => void;
  handleCancelBuild: () => void;
  handleModelTypeChange: (type: 'vsr' | 'image') => void;
  handlePrecisionChange: (precision: 'fp16' | 'bf16' | 'fp32') => void;
  handleTemporalFramesChange: (frames: number) => void;
  handleSizeChoiceChange: (choice: SizeChoice) => void;
  handleCustomSizeChange: (size: CustomSize) => void;
  importProgress: ModelImportProgress | null;
  modalMode: 'import' | 'build';
  defaultBackend: BackendId;

  // Settings
  showSettings: boolean;
  onCloseSettings: () => void;
  numStreams: number;
  onUpdateNumStreams: (streams: number) => void;
  onChangeBackend: (backend: BackendId) => void;
  showBackendOverrides: boolean;
  onToggleBackendOverrides: (value: boolean) => void;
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

  // About
  showAbout: boolean;
  onCloseAbout: () => void;

  // Plugins
  showPlugins: boolean;
  onClosePlugins: () => void;
  onInstallationComplete: () => void;

  // Update
  showUpdateModal: boolean;
  updateInfo: UpdateInfo | null;
  onCloseUpdateModal: () => void;

  // VsMlrt
  showVsMlrtModal: boolean;
  vsMlrtVersionInfo: VsMlrtVersionInfo | null;
  onCloseVsMlrtModal: () => void;
  onEnginesCleared: () => Promise<void>;

  // Post-update notice
  showUpdateReport: boolean;
  onCloseUpdateReport: () => void;

  // Filter Import
  importModalState: { isOpen: boolean; workflowName: string; filters: any[] };
  closeImportModal: () => void;
  confirmImportFilters: (selectedFilters: { name: string; code: string; description?: string; category?: string | string[] }[]) => void;
}

export const AppModals = memo(function AppModals(props: AppModalsProps) {
  return (
    <>
      <ImportModelModal
        show={props.showImportModal}
        onClose={props.onCloseImportModal}
        isImporting={props.isImporting}
        importForm={props.importForm}
        setImportForm={props.setImportForm}
        handleSelectOnnxFile={props.handleSelectOnnxFile}
        handleImportModel={props.handleImportModel}
        handleCancelBuild={props.handleCancelBuild}
        handleModelTypeChange={props.handleModelTypeChange}
        handlePrecisionChange={props.handlePrecisionChange}
        handleTemporalFramesChange={props.handleTemporalFramesChange}
        handleSizeChoiceChange={props.handleSizeChoiceChange}
        handleCustomSizeChange={props.handleCustomSizeChange}
        importProgress={props.importProgress}
        mode={props.modalMode}
      />

      <SettingsModal
        onModelsUpdated={props.onModelsUpdated}
        show={props.showSettings}
        onClose={props.onCloseSettings}
        defaultBackend={props.defaultBackend}
        onChangeBackend={props.onChangeBackend}
        showBackendOverrides={props.showBackendOverrides}
        onToggleBackendOverrides={props.onToggleBackendOverrides}
        numStreams={props.numStreams}
        onUpdateNumStreams={props.onUpdateNumStreams}
        videoCompareArgs={props.videoCompareArgs}
        onUpdateVideoCompareArgs={props.onUpdateVideoCompareArgs}
        onResetVideoCompareArgs={props.onResetVideoCompareArgs}
        defaultOutputFolder={props.defaultOutputFolder}
        onUpdateDefaultOutputFolder={props.onUpdateDefaultOutputFolder}
        onResetDefaultOutputFolder={props.onResetDefaultOutputFolder}
        descriptiveNamingEnabled={props.descriptiveNamingEnabled}
        onUpdateDescriptiveNamingEnabled={props.onUpdateDescriptiveNamingEnabled}
        discordRichPresenceSettings={props.discordRichPresenceSettings}
        onUpdateDiscordRichPresenceSettings={props.onUpdateDiscordRichPresenceSettings}
        mainColor={props.mainColor}
        onChangeMainColor={props.onChangeMainColor}
        onResetMainColor={props.onResetMainColor}
        accentColor={props.accentColor}
        onChangeAccentColor={props.onChangeAccentColor}
        onResetAccentColor={props.onResetAccentColor}
        onOpenUpdateReport={props.onOpenUpdateReport}
      />

      <AboutModal
        show={props.showAbout}
        onClose={props.onCloseAbout}
      />

      <PluginsModal
        show={props.showPlugins}
        onClose={props.onClosePlugins}
        onInstallationComplete={props.onInstallationComplete}
      />

      {props.showUpdateModal && props.updateInfo && (
        <UpdateNotificationModal
          updateInfo={props.updateInfo}
          onClose={props.onCloseUpdateModal}
        />
      )}

      {props.showVsMlrtModal && props.vsMlrtVersionInfo && (
        <VsMlrtUpdateModal
          versionInfo={props.vsMlrtVersionInfo}
          onClose={props.onCloseVsMlrtModal}
          onEnginesCleared={props.onEnginesCleared}
        />
      )}

      <UpdateReportModal
        show={props.showUpdateReport}
        onClose={props.onCloseUpdateReport}
      />

      <FilterImportModal
        isOpen={props.importModalState.isOpen}
        onClose={props.closeImportModal}
        workflowName={props.importModalState.workflowName}
        filters={props.importModalState.filters}
        onImport={props.confirmImportFilters}
      />
    </>
  );
});
