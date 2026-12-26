import { MediaTracksPanel } from './components/MediaTracksPanel';
// src/App.tsx - Refactored with extracted components and hooks

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { NotificationContainer } from './components/NotificationContainer';
import { ConfirmDialogHost } from './components/ConfirmDialogHost';
import { ask } from './utils/dialogs';
import { notify } from './utils/notifications';
import { cutAudioFor, outputProblemsFor } from './utils/trackStudio';
import { createSourceFrameLoader, draftFrameWidth } from './utils/sourceFrameLoader';
import { shouldShowFrameUnderPlayhead } from './utils/stageFrame';
import { fromTemplate, prepareForEditor } from './utils/stepFromTemplate';
import { isMainChainStep } from '../electron/chainGraph';
import { QueuePanel } from './components/QueuePanel';
import { AppModals } from './components/AppModals';
import { ActionBar } from './components/ActionBar';
import { ConsoleDrawer } from './components/ConsoleDrawer';
import { Scrubber, frameToTimecode } from './components/Scrubber';
import { EngineBuildBanner } from './components/EngineBuildBanner';
import type { BackendId, ColorimetrySettings, EncodingSettings, EngineBuildStatus, UpdateInfo, SegmentSelection, VsMlrtVersionInfo, Filter, FilterParameterValues, VideoInfo } from './electron';
import { TimelinePanel, timelineTimecode } from './components/TimelinePanel';
import type { WorkflowScopeInfo } from './components/ClipWorkflowSwitch';
import { TrackPopover, type TrackPopoverTarget } from './components/TrackPopover';
import { timelineSourceOf, useTimeline } from './hooks/useTimeline';
import { useTimelineShortcuts, type TimelineKeyAction } from './hooks/useTimelineShortcuts';
import { useUndoRedoShortcuts } from './hooks/useUndoRedoShortcuts';
import { useStaleEngines } from './hooks/useStaleEngines';
import type { TimelinePlan } from '../electron/ipc/types';
import { addClip, EMPTY_TIMELINE, itemLength, placedAt, placedById, setClipWorkflow, liftDelete, neighbouringCut, rippleDelete, sourceFrameAt, splitAt, trimToFrame, videoToRestore, type Timeline } from './utils/timeline';
import { timelineTrackRows } from './utils/timelineTracks';
import { getBackendDescriptor, normalizeBackendForCurrentPlatform } from './utils/backends';
import { takeWithdrawnBackendNotice } from './utils/workflowStores';
import { diffusionModelIn, engineStartProblem, hasUnbuiltEngineModel } from './utils/modelUtils';
import { AppRail } from './components/AppRail';
import { TitleStrip } from './components/TitleStrip';
import { ModelBuildNotification } from './components/ModelBuildNotification';
import { useModels } from './hooks/useModels';
import { useSettings } from './hooks/useSettings';
import { usePrivacyMode } from './hooks/usePrivacyMode';
import { useConsoleLog } from './hooks/useConsoleLog';
import { useModelImport } from './hooks/useModelImport';
import { useVideoDragDrop } from './hooks/useVideoDragDrop';
import { useFilterTemplates } from './hooks/useFilterTemplates';
import { useWorkflow } from './hooks/useWorkflow';
import { useSetup } from './hooks/useSetup';
import { useVideoProcessing } from './hooks/useVideoProcessing';
import { useOutputResolution } from './hooks/useOutputResolution';
import { useFilterConfig } from './hooks/useFilterConfig';
import { useUIState } from './hooks/useUIState';
import { useBackendOperations, type EngineBuildRequest } from './hooks/useBackendOperations';
import { useAppEffects } from './hooks/useAppEffects';
import { useQueueStore } from './hooks/useQueueStore';
import { useQueueOperations } from './hooks/useQueueOperations';
import { useQueueProcessing } from './hooks/useQueueProcessing';
import { useBatchConfig } from './hooks/useBatchConfig';
import { useProcessingConfig } from './hooks/useProcessingConfig';
import { getErrorMessage } from './types/errors';
import { ChevronLeft, Loader2, Pause, Play } from 'lucide-react';
import { SetupScreen } from './components/SetupScreen';
import { VideoPreviewPanel } from './components/VideoPreviewPanel';
import { ColorGradeDock, GRADE_COMPACT_BELOW } from './components/ColorGradeDock';
import { clampScopeColumnWidth } from './components/GradeScopeColumn';
import { gradeBasePx } from './components/gradeType';
import { useLutSteps } from './hooks/useLutSteps';
import type { LutPanelActions } from './components/DynamicFilterPanel';
import { useChainPreview } from './hooks/useChainPreview';
import { VideoInputPanel } from './components/VideoInputPanel';
import { ProfileModal, type ProfileTarget } from './components/ProfileModal';
import { VideoInfoPanel } from './components/VideoPanel';
import { OutputSettingsPanel } from './components/OutputSettingsPanel';
import { ModelSelectionPanel } from './components/ModelSelectionPanel';
import { getPortableModelName } from './utils/modelUtils';
import { useAccentColor } from './hooks/useAccentColor';
import { useMainColor } from './hooks/useMainColor';
import { useDiscordRichPresence } from './hooks/useDiscordRichPresence';
import { useDiscordActivity } from './hooks/useDiscordActivity';
import { useResizableColumn } from './hooks/useResizableColumn';
import { useGradeWorkspace } from './hooks/useGradeWorkspace';
import { useLutImport } from './hooks/useLutImport';
import { projectOutputOverride, type QueueSession } from './utils/projectSnapshot';
import { useWorkflowDocument } from './hooks/useWorkflowDocument';
import { viewOf } from './utils/workflowDocument';
import { encodingForVideo, fromQueueWorkflow, toQueueWorkflow, WHOLE_VIDEO } from './utils/workflowSettings';
import { useSettingsProfiles } from './hooks/useSettingsProfiles';
import { applyProfile, applyProfileToQueueWorkflow, matchingProfile, profileSettingsOf } from './utils/settingsProfiles';
import { switcherState } from './components/profileMenu';
import { ProfileSwitcher } from './components/ProfileSwitcher';
import { ProfilesModal } from './components/ProfilesModal';
import type { ModelFile, SettingsProfile } from './electron.d';
import { isVideoQueued } from './utils/queueOutputPath';
import { timelineLabel } from './utils/queueRun';

/** The editing keys App answers; zoom and snapping are the timeline panel's own. */
const APP_TIMELINE_KEYS: readonly TimelineKeyAction[] = [
  'split', 'lift', 'ripple-delete', 'trim-in', 'trim-out',
  'play', 'pause', 'back', 'previous-cut', 'next-cut', 'deselect',
];

function parseFrameSize(resolution: string | undefined): { width: number; height: number } | null {
  const match = resolution?.match(/(\d+)\s*[xX]\s*(\d+)/);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return width > 0 && height > 0 ? { width, height } : null;
}

function App() {
  // Ref to preserve scroll position in right panel
  const rightPanelRef = useRef<HTMLDivElement>(null);

  // Runtime TensorRT engine builds happening inside vspipe. These take minutes
  // and produce no other feedback, so the main process forwards the [vk-build]
  // protocol it parses off stderr and the banner explains the wait.
  const [engineBuild, setEngineBuild] = useState<EngineBuildStatus | null>(null);
  useEffect(() => {
    return window.electronAPI.onEngineBuildProgress((status) => {
      setEngineBuild(status.status === 'building' ? status : null);
    });
  }, []);

  // Setup and initialization hooks
  const { consoleOutput, consoleEndRef, addConsoleLog } = useConsoleLog();
  const { isSetupComplete, isCheckingDeps, hasCudaSupport, recommendedBackend, setupProgress, isSettingUp, handleSetup, pluginInstallError, setupError, setupWarnings, handleRetryPlugins, handleContinueWithoutPlugins } = useSetup(addConsoleLog);

  // An NVIDIA driver too old for the bundled FFmpeg's NVENC fails every NVENC
  // encode before its first frame, so say so at launch. Raised once the main
  // screen is up: the notification container only mounts with it.
  const nvencCheckedRef = useRef(false);
  useEffect(() => {
    if (nvencCheckedRef.current || isCheckingDeps || !isSetupComplete) return;
    nvencCheckedRef.current = true;
    window.electronAPI.getNvencDriverProblem()
      .then(problem => {
        if (problem) {
          addConsoleLog(problem);
          notify.warning('NVIDIA Driver Too Old for NVENC', problem);
        }
      })
      .catch(() => { /* the check is advisory */ });
    // A saved backend this platform no longer offers was switched; say so once.
    const withdrawn = takeWithdrawnBackendNotice();
    if (withdrawn) {
      addConsoleLog(withdrawn.message);
      notify.warning(withdrawn.title, withdrawn.message);
    }
  }, [isCheckingDeps, isSetupComplete, addConsoleLog]);
  const { showBackendOverrides, setShowBackendOverrides } = useSettings();
  const { privacyMode, togglePrivacyMode } = usePrivacyMode();
  const {
    discordRichPresenceSettings,
    updateDiscordRichPresenceSettings,
    publishDiscordRichPresence,
    clearDiscordRichPresence,
  } = useDiscordRichPresence(isSetupComplete);
  const { accentColor, setAccentColor, resetAccentColor } = useAccentColor();
  const { mainColor, setMainColor, resetMainColor } = useMainColor();
  const {
    defaultOutputFolder,
    descriptiveNamingEnabled,
    handleUpdateDefaultOutputFolder,
    handleResetDefaultOutputFolder,
    handleUpdateDescriptiveNamingEnabled,
  } = useProcessingConfig(isSetupComplete);

  // Queue store (data + UI state)
  const outputNaming = useMemo(
    () => ({ defaultOutputFolder, descriptive: descriptiveNamingEnabled }),
    [defaultOutputFolder, descriptiveNamingEnabled],
  );
  const queueStore = useQueueStore({ onLog: addConsoleLog, naming: outputNaming });

  // The workflow settings the window works on: the project's, or the queue
  // item being edited, whose edits are saved to the item.
  const workflow = useWorkflowDocument({
    isSetupComplete,
    recommendedBackend,
    onLog: addConsoleLog,
    onItemChange: queueStore.updateItemWorkflow,
  });
  const {
    selectedModel,
    encoding,
    processingFormat,
    outputFormat,
    videoCompareArgs,
    defaultBackend,
    numStreams,
    segment,
    colorimetry: colorimetrySettings,
  } = workflow.view;
  const { patch: patchWorkflow } = workflow;
  const setSelectedModel = useCallback((model: string | null) => patchWorkflow({ selectedModel: model }), [patchWorkflow]);
  const handleUpdateEncoding = useCallback((next: EncodingSettings) => patchWorkflow({ encoding: next }), [patchWorkflow]);
  const handleUpdateProcessingFormat = useCallback((format: string) => patchWorkflow({ processingFormat: format }), [patchWorkflow]);
  const handleUpdateOutputFormat = useCallback((format: string) => patchWorkflow({ outputFormat: format }), [patchWorkflow]);
  const handleUpdateVideoCompareArgs = useCallback((args: string) => patchWorkflow({ videoCompareArgs: args }), [patchWorkflow]);
  const handleResetVideoCompareArgs = useCallback(async () => {
    try {
      const result = await window.electronAPI.getDefaultVideoCompareArgs();
      patchWorkflow({ videoCompareArgs: result.args });
    } catch (error) {
      console.error('Error resetting video compare args:', error);
    }
  }, [patchWorkflow]);
  const setDefaultBackend = useCallback(
    (backend: BackendId) => patchWorkflow({ defaultBackend: normalizeBackendForCurrentPlatform(backend) }),
    [patchWorkflow],
  );
  const updateNumStreams = useCallback((streams: number) => patchWorkflow({ numStreams: streams }), [patchWorkflow]);
  const setSegment = useCallback((next: SegmentSelection) => patchWorkflow({ segment: next }), [patchWorkflow]);
  const handleColorimetryChange = useCallback((settings: ColorimetrySettings) => {
    patchWorkflow({ colorimetry: settings });
    addConsoleLog(`Colorimetry settings updated: ${settings.overwriteMatrix ? (settings.matrix709 ? 'BT.709' : 'BT.601') : 'disabled'}`);
  }, [patchWorkflow, addConsoleLog]);

  // Model management hooks
  const {
    availableModels,
    loadModels,
    loadUninitializedModels,
    uninitializedModels,
  } = useModels(isSetupComplete, {
    get: () => viewOf(workflow.getState()).selectedModel,
    set: setSelectedModel,
  });
  const { templates: filterTemplates, saveTemplate, deleteTemplate, restoreTemplates, loadTemplates } = useFilterTemplates(isSetupComplete);

  // The timeline: an edit of one or more videos, rendered through the same
  // chain in place of the loaded video while its pane is open and has clips.
  const tl = useTimeline();
  // Ctrl+Z undoes where the last edit was made: the timeline after an edit
  // there, the chain after a change to it.
  const [undoOwner, setUndoOwner] = useState<'chain' | 'timeline'>('chain');
  const timelineOwnsUndo = tl.show && undoOwner === 'timeline';
  const { apply: applyTimeline } = tl;
  const applyTimelineEdit = useCallback((next: Timeline | ((current: Timeline) => Timeline)) => {
    applyTimeline(next);
    setUndoOwner('timeline');
  }, [applyTimeline]);

  // State management hooks
  const {
    filters, handleSetFilters, beginStepPatch, chainEpoch,
    canUndo, canRedo, handleUndo, handleRedo,
  } = useFilterConfig(workflow, isSetupComplete, addConsoleLog, !timelineOwnsUndo);
  useEffect(() => {
    setUndoOwner('chain');
  }, [filters]);
  useUndoRedoShortcuts({ onUndo: tl.undo, onRedo: tl.redo, enabled: isSetupComplete && timelineOwnsUndo });
  const [activeFilterEditorId, setActiveFilterEditorId] = useState<string | null>(null);
  const {
    showConsole,
    setShowConsole,
    showPreview,
    setShowPreview,
    showAbout,
    setShowAbout,
    showSettings,
    setShowSettings,
    showPlugins,
    setShowPlugins,
    showVideoInfo,
    handleToggleVideoInfo,
    isReloading,
    setIsReloading,
  } = useUIState();
  
  // Benchmark mode state
  const [benchmarkMode, setBenchmarkMode] = useState(false);

  // Update notification state
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [showUpdateModal, setShowUpdateModal] = useState(false);
  
  // vs-mlrt version mismatch notification state
  const [vsMlrtVersionInfo, setVsMlrtVersionInfo] = useState<VsMlrtVersionInfo | null>(null);
  const [showVsMlrtModal, setShowVsMlrtModal] = useState(false);
  const [showUpdateReport, setShowUpdateReport] = useState(false);

  // vs-view loading state
  const [isLaunchingPreviewer, setIsLaunchingPreviewer] = useState(false);
  const [previewerStatus, setPreviewerStatus] = useState<'idle' | 'success' | 'error'>('idle');

  // Video processing hooks
  const {
    videoInfo,
    setVideoInfo,
    outputPath: projectOutputPath,
    outputPathOverride,
    setOutputPathOverride,
    isProcessing,
    isStopping,
    upscaleProgress,
    previewFrame,
    completedVideoPath,
    completedVideoBlobUrl,
    videoLoadError,
    loadVideoInfo,
    handleSelectOutputFile,
    handleUpscale,
    handleCancelUpscale,
    handleForceStop,
    handleOpenOutputFolder,
    handleCompareVideos,
    handleVideoError,
    loadCompletedVideo,
    setCompletedVideoPath,
    updatePreviewFrame,
    indexingProgress,
  } = useVideoProcessing({
    outputFormat,
    onLog: addConsoleLog,
    descriptiveNamingEnabled,
    defaultOutputFolder,
    filters,
    colorimetry: colorimetrySettings,
    segment,
    whenConfigSaved: workflow.whenConfigSaved,
    previewEnabled: showPreview,
  });

  useDiscordActivity({
    isSetupComplete,
    privacyMode,
    isProcessing,
    upscaleProgress,
    videoInfo,
    publishDiscordRichPresence,
    clearDiscordRichPresence,
  });
  
  // What the chain is working on: the timeline while one is being edited,
  // the loaded video otherwise. Everything that previews, validates or
  // renders reads these; the settings column keeps describing the loaded
  // video, which still names the output.
  const timelinePlan = tl.show && !queueStore.showQueue ? tl.plan : null;
  const timelineActive = timelinePlan !== null;
  const timelineFrames = tl.frames;
  const stageVideo = useMemo<VideoInfo | null>(() => {
    if (!timelinePlan) return videoInfo;
    return {
      path: timelinePlan.items.find(item => item.path !== null)?.path ?? '',
      name: 'Timeline',
      size: 0,
      sizeFormatted: '',
      resolution: `${timelinePlan.width}x${timelinePlan.height}`,
      fps: timelinePlan.fps,
      frameCount: timelineFrames,
    };
  }, [timelinePlan, timelineFrames, videoInfo]);
  const stageSegment = timelinePlan ? WHOLE_VIDEO : segment;

  // The clip selected in the track editor, and the workflow being edited:
  // its own when it has one, the whole video's otherwise. The Filters column,
  // the visual editors and the grade all work on this one.
  const selectedClipIndex = tl.show && !queueStore.showQueue
    ? tl.timeline.items.filter(item => item.kind === 'clip').findIndex(item => item.id === tl.selectedId)
    : -1;
  const selectedPlaced = selectedClipIndex >= 0 && tl.selectedId ? placedById(tl.timeline, tl.selectedId) : null;
  const selectedClip = selectedPlaced?.item.kind === 'clip' ? selectedPlaced.item : undefined;
  const clipWorkflow = selectedClip?.workflow;
  const selectedClipId = selectedClip?.id ?? null;
  const handleClipWorkflowChange = useCallback((next: Filter[]) => {
    if (!selectedClipId) return;
    // A write that changes nothing (an editor settling its step as it opens)
    // must not give a clip that shares the whole video's steps a copy.
    if (!clipWorkflow && JSON.stringify(next) === JSON.stringify(filters)) return;
    applyTimelineEdit(current => setClipWorkflow(current, selectedClipId, next));
  }, [selectedClipId, clipWorkflow, filters, applyTimelineEdit]);
  // A clip with enabled steps of its own means the edit is not a plain
  // re-encode, whatever the whole video's steps are.
  const timelineClips = useMemo(
    () => (timelineActive ? tl.timeline.items.filter(item => item.kind === 'clip') : []),
    [timelineActive, tl.timeline.items],
  );
  const customClipCount = timelineClips.filter(item => item.workflow).length;
  const clipsHaveSteps = timelineClips.some(item => item.workflow?.some(step => step.enabled) ?? false);
  const defaultHasSteps = filters.some(step => step.enabled);
  const unfilteredClipCount = timelineActive
    ? timelineClips.filter(item => (item.workflow ? !item.workflow.some(step => step.enabled) : !defaultHasSteps)).length
    : 0;

  const workflowScope = useMemo<WorkflowScopeInfo | null>(() => {
    if (!timelineActive) return null;
    return {
      clipNumber: selectedClip ? selectedClipIndex + 1 : null,
      custom: Boolean(clipWorkflow),
      totalClips: timelineClips.length,
      customClips: customClipCount,
      disabled: isProcessing,
      onEditWhole: () => tl.select(null),
      onReset: () => {
        if (selectedClip) applyTimelineEdit(current => setClipWorkflow(current, selectedClip.id, undefined));
      },
    };
  }, [timelineActive, selectedClip, selectedClipIndex, clipWorkflow, timelineClips.length, customClipCount, isProcessing, tl, applyTimelineEdit]);
  // The selection is the scope: with a clip selected, every edit is that
  // clip's. Until it has a workflow of its own it shows the whole video's,
  // and the first change makes that change on its own copy, so the other
  // clips never see it. With nothing selected, edits are the whole video's.
  const workflowFilters = clipWorkflow ?? filters;
  const setWorkflowFilters = selectedClip ? handleClipWorkflowChange : handleSetFilters;

  // While a clip with its own workflow is selected, the preview looks at that
  // clip through its own steps: its frames of the edit, as a segment, with
  // its workflow as the chain. The tabs are its steps, so the grade, the crop
  // editor and a grade's input work on it as they do on the whole video.
  // The workflows ride in `filters`, not in the plan, so dragging a grade
  // does not change what the session is keyed on.
  const focusClip = clipWorkflow && selectedPlaced ? selectedPlaced : null;
  const focusing = focusClip !== null;
  const previewPlan = useMemo<TimelinePlan | null>(() => (
    timelinePlan && focusing
      ? { ...timelinePlan, items: timelinePlan.items.map(({ workflow: _workflow, ...item }) => item) }
      : timelinePlan
  ), [timelinePlan, focusing]);
  const focusStart = focusClip?.start ?? 0;
  const focusEnd = focusClip?.end ?? 0;
  const previewSegment = useMemo<SegmentSelection>(() => (
    focusEnd > 0 ? { enabled: true, startFrame: focusStart, endFrame: focusEnd } : stageSegment
  ), [focusStart, focusEnd, stageSegment]);

  // Destructure queue store for convenience
  const {
    queue,
    addToQueue,
    removeFromQueue,
    updateQueueItem,
    clearQueue,
    clearCompletedItems,
    reorderQueue,
    requeueItem,
    duplicateQueueItem,
  } = queueStore;

  // While a queue item is shown the window shows the file that item writes.
  const shownItem = workflow.shownItemId
    ? queue.find(item => item.id === workflow.shownItemId)
    : undefined;
  const outputPath = shownItem ? shownItem.outputPath : projectOutputPath;

  const handleSelectOutputFileForView = async (): Promise<void> => {
    if (!shownItem) {
      await handleSelectOutputFile();
      return;
    }
    // A queue item that has started or finished keeps the file it was given.
    if (shownItem.id !== workflow.editingItemId) return;
    try {
      const selected = await window.electronAPI.selectOutputFile(shownItem.outputPath);
      if (selected) {
        updateQueueItem(shownItem.id, { outputPath: selected, customOutputPath: true });
        addConsoleLog(`Output path for queue item: ${selected}`);
      }
    } catch (error) {
      addConsoleLog(`Error: ${getErrorMessage(error)}`);
    }
  };

  /**
   * Load a video into the project. A different video starts with the whole of
   * it selected, and without the track files and per-track titles, languages
   * and delays set for another video; which tracks are kept carries over.
   */
  const loadProjectVideo = async (path: string): Promise<void> => {
    const previousPath = videoInfo?.path;
    await loadVideoInfo(path);
    if (path !== previousPath) setSegment(WHOLE_VIDEO);
    const encoding = viewOf(workflow.getState()).encoding;
    const forVideo = encodingForVideo(encoding, path);
    if (forVideo !== encoding) {
      patchWorkflow({ encoding: forVideo });
      if (encoding.externalTracks?.length) {
        const files = new Set(encoding.externalTracks.map(track => track.path)).size;
        addConsoleLog(`Removed ${files} added audio/subtitle file(s) that were set for another video`);
      }
    }
  };

  // Batch configuration hook
  const {
    handleSelectVideoWithQueue,
    handleBatchFiles,
    handleAddCurrentVideoToQueue,
  } = useBatchConfig({
    getWorkflow: () => toQueueWorkflow(viewOf(workflow.getState())),
    showQueue: queueStore.showQueue,
    whenReady: workflow.whenReady,
    onAddToQueue: (videoPaths, itemWorkflow, output) => {
      addToQueue(videoPaths, itemWorkflow, output);
      // Adding several videos opens the queue; it has to set the project's
      // video aside like the queue button does, or closing it has nothing to put back.
      openQueue();
    },
    onLoadVideoInfo: loadProjectVideo,
    onLog: addConsoleLog,
  });

  const handleApplyToPending = async () => {
    const count = queue.filter(item => item.status === 'pending').length;
    const currentSettings = toQueueWorkflow(viewOf(workflow.getState()));
    if (!count || !(await ask({
      title: 'Apply settings to pending videos',
      message: `Replace the settings of ${count} pending video(s) with the currently shown models, filters, encoding, trim and track selections? Processing and finished videos keep their settings.`,
      confirmLabel: 'Apply to all pending',
    }))) return;
    queueStore.applyToPending(currentSettings);
    addConsoleLog(`Applied current settings to ${count} pending video(s)`);
  };

  // Queue operations hook
  const {
    handleSelectQueueItem,
    handleStartQueue,
    handleStopQueue,
    handleCancelQueueItem,
    handleRequeueItem,
    handleCompareQueueItem,
    handleOpenQueueItemFolder,
  } = useQueueOperations({
    queue,
    openItem: workflow.openItem,
    pendingItemSave: workflow.pendingItemSave,
    runningItemId: queueStore.runningItemId,
    setRunStatus: queueStore.setRunStatus,
    updateQueueItem,
    flushQueue: queueStore.flushQueue,
    requeueItem,
    loadVideoInfo,
    handleCancelUpscale,
    onLog: addConsoleLog,
    loadCompletedVideo,
    setCompletedVideoPath,
  });

  // Queue processing effects
  // Set further down, once the preview exists: closes it before a render that needs the card.
  const releasePreviewRef = useRef<(renderChains: Filter[][]) => Promise<void>>(async () => {});
  useQueueProcessing({
    queue,
    runStatus: queueStore.runStatus,
    setRunStatus: queueStore.setRunStatus,
    runningItemId: queueStore.runningItemId,
    setRunningItemId: queueStore.setRunningItemId,
    upscaleProgress,
    updateQueueItem,
    beginItemRender: async itemWorkflow => {
      // Before the item's render loads its models, not beside it.
      await releasePreviewRef.current([
        itemWorkflow.filters,
        ...(itemWorkflow.timeline?.items ?? []).flatMap(clip => (clip.workflow ? [clip.workflow as Filter[]] : [])),
      ]);
      await workflow.beginItemRender(itemWorkflow);
    },
    endItemRender: workflow.endItemRender,
    onLog: addConsoleLog,
  });
  
  // Workflow management hook
  const {
    currentWorkflow,
    handleLoadWorkflow,
    handleClearWorkflow,
    handleExportWorkflow,
    handleImportWorkflow,
    importModalState,
    closeImportModal,
    confirmImportFilters,
  } = useWorkflow({
    settings: workflow.view,
    patch: patchWorkflow,
    addConsoleLog,
    filterTemplates,
    refreshFilterTemplates: loadTemplates,
    // A workflow loaded into a queue item is that item's to clear, not the project's.
    context: workflow.shownItemId ?? 'project',
    videoPath: videoInfo?.path ?? null,
  });

  // Profiles: named sets of chain, encoding and processing settings. One
  // applies to what the window shows, the project or the queue item being
  // edited, like any other settings change; or straight to a pending item.
  const settingsProfiles = useSettingsProfiles(isSetupComplete, addConsoleLog);
  const { profiles } = settingsProfiles;
  const profileContext = workflow.shownItemId ?? 'project';
  const profileTargetLabel = workflow.shownItemId ? 'this queue item' : 'the project';
  const canApplyProfile = !isProcessing && (!workflow.shownItemId || workflow.editingItemId !== null);
  // The profile last applied to each context, so the switcher can offer to
  // update it once the settings have been changed. Not saved: after a restart
  // the settings either match a profile or they do not.
  const [lastAppliedProfiles, setLastAppliedProfiles] = useState<Record<string, string>>({});
  const [profilesModal, setProfilesModal] = useState<{ startWithSave: boolean } | null>(null);
  const activeProfile = useMemo(() => matchingProfile(workflow.view, profiles, availableModels), [workflow.view, profiles, availableModels]);
  const profileSwitcherState = useMemo(
    () => switcherState(profiles, activeProfile, lastAppliedProfiles[profileContext] ?? null),
    [profiles, activeProfile, lastAppliedProfiles, profileContext],
  );
  const itemProfileNames = useMemo(() => {
    const names: Record<string, string> = {};
    if (profiles.length === 0) return names;
    for (const item of queue) {
      const match = matchingProfile(fromQueueWorkflow(item.workflow, workflow.view), profiles, availableModels);
      if (match) names[item.id] = match.name;
    }
    return names;
  }, [queue, profiles, workflow.view, availableModels]);

  /** The models on disk now, for finding the ones a profile names. */
  const currentModels = useCallback(async (): Promise<ModelFile[]> => {
    try {
      return await window.electronAPI.getAvailableModels();
    } catch {
      return availableModels;
    }
  }, [availableModels]);

  const reportMissingModels = useCallback((profile: SettingsProfile, missing: string[]) => {
    if (missing.length === 0) return;
    addConsoleLog(`Profile "${profile.name}": model(s) not found: ${missing.join(', ')}`);
    notify.warning('Missing Models', `"${profile.name}" uses model(s) this machine does not have. Pick a model for these steps:\n\n- ${missing.join('\n- ')}`);
  }, [addConsoleLog]);

  const handleApplyProfile = useCallback(async (profile: SettingsProfile) => {
    if (!canApplyProfile) return;
    const models = await currentModels();
    const { patch, missingModels } = applyProfile(viewOf(workflow.getState()), profile.settings, models);
    patchWorkflow(patch);
    setLastAppliedProfiles(previous => ({ ...previous, [profileContext]: profile.id }));
    addConsoleLog(`Applied profile "${profile.name}" to ${profileTargetLabel}`);
    reportMissingModels(profile, missingModels);
  }, [canApplyProfile, currentModels, workflow, patchWorkflow, profileContext, profileTargetLabel, addConsoleLog, reportMissingModels]);

  const handleApplyProfileToItem = useCallback(async (itemId: string, profileId: string) => {
    const profile = profiles.find(candidate => candidate.id === profileId);
    const item = queue.find(candidate => candidate.id === itemId);
    if (!profile || !item || item.status !== 'pending') return;
    // The item on screen takes it like any edit there, so what is shown and
    // what is saved to the item stay one.
    if (itemId === workflow.editingItemId) {
      await handleApplyProfile(profile);
      return;
    }
    const models = await currentModels();
    const applied = applyProfileToQueueWorkflow(item.workflow, profile.settings, models, viewOf(workflow.getState()));
    queueStore.updateItemWorkflow(itemId, applied.workflow);
    setLastAppliedProfiles(previous => ({ ...previous, [itemId]: profile.id }));
    addConsoleLog(`Applied profile "${profile.name}" to ${item.videoName}`);
    reportMissingModels(profile, applied.missingModels);
  }, [profiles, queue, workflow, handleApplyProfile, currentModels, queueStore, addConsoleLog, reportMissingModels]);

  const handleSaveProfile = useCallback(async (name: string) => {
    const saved = await settingsProfiles.saveProfile(name, profileSettingsOf(viewOf(workflow.getState())));
    if (saved) setLastAppliedProfiles(previous => ({ ...previous, [profileContext]: saved.id }));
    return saved !== null;
  }, [settingsProfiles, workflow, profileContext]);

  const handleUpdateProfile = useCallback(async (profile: SettingsProfile) => {
    await settingsProfiles.saveProfile(profile.name, profileSettingsOf(viewOf(workflow.getState())), profile.id);
  }, [settingsProfiles, workflow]);

  // The step that asked for the engine being built (the model picker's
  // "Build new engine" or "Rebuild", or the missing-engine bar): it switches
  // to the new engine when the build is done.
  const buildForStepRef = useRef<string | null>(null);
  /** Set once the chain preview exists (below); called when an engine finishes building. */
  const afterEngineBuilt = useRef<() => void>(() => {});
  const loadedVideoSize = useMemo(() => {
    const match = /(\d+)\s*x\s*(\d+)/.exec(videoInfo?.resolution ?? '');
    return match ? { width: Number(match[1]), height: Number(match[2]) } : null;
  }, [videoInfo?.resolution]);

  // Model import hook
  const {
    showImportModal,
    setShowImportModal,
    modalMode,
    setModalMode,
    importProgress,
    isImporting,
    importForm,
    setImportForm,
    handleSelectOnnxFile,
    handleImportModel,
    handleCancelBuild,
    handleModelTypeChange,
    handlePrecisionChange,
    handleTemporalFramesChange,
    handleSizeChoiceChange,
    handleCustomSizeChange,
  } = useModelImport(defaultBackend, async (enginePath?: string) => {
    await loadModels();
    await loadUninitializedModels();
    afterEngineBuilt.current();
    const forStep = buildForStepRef.current;
    buildForStepRef.current = null;
    // Auto-select the imported/built model
    if (enginePath) {
      setSelectedModel(enginePath);
      addConsoleLog(`Auto-selected model: ${enginePath}`);
      
      // Steps still on this model's ONNX, and the step the engine was built
      // for, use the new engine. Steps on another engine of it keep theirs.
      if (filters.length > 0) {
        const enginePortableName = getPortableModelName(enginePath);
        const updatedFilters = filters.map(filter => {
          if (filter.filterType !== 'aiModel' || !filter.modelPath || filter.modelPath === enginePath) return filter;
          const onItsOnnx = /\.onnx$/i.test(filter.modelPath) && getPortableModelName(filter.modelPath) === enginePortableName;
          if (onItsOnnx || filter.id === forStep) {
            addConsoleLog(`Updated filter to use built engine: ${enginePath}`);
            return { ...filter, modelPath: enginePath };
          }
          return filter;
        });
        
        if (JSON.stringify(updatedFilters) !== JSON.stringify(filters)) {
          handleSetFilters(updatedFilters);
        }
      }
    }
  }, addConsoleLog, loadedVideoSize);
  
  // Backend operations hook
  const { handleReloadBackend, handleBuildModel } = useBackendOperations({
    onLog: addConsoleLog,
    loadModels,
    loadUninitializedModels,
    loadTemplates,
    setImportForm,
    setModalMode,
    setShowImportModal,
    defaultBackend,
    setIsReloading,
  });

  // Engines to build again (failed to load, or built for another TensorRT, GPU or driver).
  const staleEngines = useStaleEngines(availableModels, isSetupComplete);

  /** Opens the build page for a model's engine, for the step that asked (if one did). */
  const handleBuildEngine = useCallback((request: EngineBuildRequest, stepId?: string) => {
    buildForStepRef.current = stepId ?? null;
    void handleBuildModel(request);
  }, [handleBuildModel]);

  // Drag and drop hook
  const { isDragging, handleDragOver, handleDragLeave, handleDrop } = useVideoDragDrop(
    isProcessing,
    async (filePaths: string[]) => {
      try {
        addConsoleLog(`Dropped ${filePaths.length} video(s)`);
        await handleBatchFiles(filePaths);
      } catch (error) {
        addConsoleLog(`Error: ${getErrorMessage(error)}`);
      }
    }
  );
  
  // Whether the queue is open, as of the last open or close asked for. The
  // state only flips a render later, and adding several videos asks once per
  // video, so this is what keeps the project from being set aside twice.
  const queueOpenRef = useRef(false);
  /** Whether Tracks was open when the queue opened, to open it again when the queue closes. */
  const timelineShownBeforeQueueRef = useRef(false);
  useEffect(() => {
    queueOpenRef.current = queueStore.showQueue;
  }, [queueStore.showQueue]);

  /**
   * Open the queue, setting the project's video aside to be put back when it
   * closes: editing a queue item shows that item's video. The project's
   * settings need no setting aside, since editing an item never touches them.
   * Every way of opening the queue comes through here.
   */
  const openQueue = (options: { addCurrentVideo?: boolean } = {}) => {
    if (queueOpenRef.current) return;
    queueOpenRef.current = true;
    // The timeline being edited, which the loaded video is queued as: what Start would render.
    const timeline = timelinePlan;
    // The editor waits, as it is, until the queue closes, and comes back then.
    timelineShownBeforeQueueRef.current = tl.show;
    tl.setShow(false);
    workflow.openSession({
      videoPath: videoInfo?.path || null,
      outputPath: projectOutputPath || null,
      outputPathOverride,
    });
    queueStore.setShowQueue(true);

    // If a video is loaded, add it to the queue: as the edited timeline when Tracks is open.
    if (options.addCurrentVideo && videoInfo && projectOutputPath) {
      const alreadyQueued = isVideoQueued(queue, videoInfo.path);
      handleAddCurrentVideoToQueue(videoInfo.path, { path: projectOutputPath, custom: outputPathOverride !== null }, timeline);
      if (timeline && alreadyQueued) {
        notify.warning('Timeline not queued', `${videoInfo.name} is already waiting in the queue, so the edited timeline was not added. Remove that item and queue again to render the timeline.`);
      } else if (timeline) {
        notify.info('Timeline queued', `${timelineLabel(timeline)}. The queue item renders the edit as Start would; clips on Default use the item's filters. Tracks opens again when you close the queue.`);
      }
    }
  };

  /** Put the project's video back in the window, with the output path it had. */
  const restoreProjectVideo = async (session: QueueSession) => {
    if (!session.videoPath) {
      setVideoInfo(null);
      setOutputPathOverride(null);
      return;
    }
    try {
      const info = await loadVideoInfo(session.videoPath);
      setOutputPathOverride(projectOutputOverride(session, info, workflow.getState().project, outputNaming));
    } catch (error) {
      addConsoleLog(`Could not reload the project's video: ${getErrorMessage(error)}`);
    }
  };

  /** Show the project again: its settings, and its video when another is in the window. */
  const showProject = async () => {
    workflow.showProject();
    const session = workflow.getState().session;
    if (session && session.videoPath !== (videoInfo?.path ?? null)) await restoreProjectVideo(session);
  };

  /** Close the queue and put the project's video back as it was when the queue opened. */
  const closeQueue = async () => {
    queueOpenRef.current = false;
    const session = workflow.getState().session;
    workflow.showProject();
    queueStore.setShowQueue(false);
    workflow.closeSession();
    if (session) await restoreProjectVideo(session);
    if (timelineShownBeforeQueueRef.current) {
      timelineShownBeforeQueueRef.current = false;
      tl.setShow(true);
    }
  };

  const handleToggleQueue = async () => {
    if (queueStore.showQueue) await closeQueue();
    else openQueue({ addCurrentVideo: true });
  };

  const handleToggleTimeline = async () => {
    if (tl.show) {
      tl.setShow(false);
      return;
    }
    if (queueStore.showQueue) await closeQueue();
    tl.setShow(true);
    // Opening the editor is opening the loaded video in it.
    if (getTimeline().items.length === 0) handleAddLoadedVideo();
  };

  // The queue item shown stopped being what it was opened as: an edited item
  // started processing (it is encoded with the settings it had then, so later
  // edits would describe a render that never ran), or it was removed. Show the
  // project, which is what the open queue shows when nothing is being edited.
  // A finished item shown and then requeued can be edited from here on.
  const shownItemStatus = shownItem?.status ?? (workflow.shownItemId ? 'removed' : null);
  const shownItemEditable = workflow.editingItemId !== null;
  useEffect(() => {
    if (!shownItemStatus) return;
    if (shownItemStatus === (shownItemEditable ? 'pending' : 'completed')) return;
    if (shownItem && !shownItemEditable && shownItemStatus === 'pending') {
      workflow.openItem(shownItem.id, shownItem.workflow, true);
      return;
    }
    addConsoleLog(shownItemStatus === 'removed'
      ? 'The queue item shown was removed; showing the project'
      : shownItemStatus === 'processing'
        ? 'The queue item being edited has started processing; showing the project'
        : 'The queue item shown changed status; showing the project');
    void showProject();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownItemStatus, shownItemEditable]);

  // A restart in the middle of editing a queue item goes back to editing it,
  // once the queue and the saved settings have loaded; if it can no longer be
  // edited, the project is shown. A pre-queue record left with the queue
  // closed has nothing to put back.
  const resumeTriedRef = useRef(false);
  useEffect(() => {
    if (resumeTriedRef.current) return;
    if (!isSetupComplete || queueStore.isLoadingQueue || !queueStore.isShowQueueLoaded || !workflow.isLoaded) return;
    resumeTriedRef.current = true;

    if (!queueStore.showQueue) workflow.closeSession();
    const id = workflow.resumeEditingId;
    if (!id) return;
    const item = queue.find(candidate => candidate.id === id);
    if (queueStore.showQueue && item?.status === 'pending') {
      addConsoleLog(`Resumed editing queue item: ${item.videoName}`);
      void handleSelectQueueItem(id);
      return;
    }
    workflow.forgetResume();
  });

  // Output resolution validation hook (manual trigger only)
  const { isValidating, validationStatus, validationError, validateWorkflow, cancelValidation, clearValidationStatus } = useOutputResolution({
    videoInfo: stageVideo,
    selectedModel: selectedModel || '',
    defaultBackend,
    filters,
    numStreams,
    timeline: timelinePlan,
    onLog: addConsoleLog,
    // The output details shown belong to the loaded video, not to an edit.
    onUpdateVideoInfo: timelineActive ? () => {} : setVideoInfo,
    onError: (message) => notify.error('Workflow Validation Error', message),
  });

  // Clear validation status when workflow or loaded video changes
  useEffect(() => {
    clearValidationStatus();
    setPreviewerStatus('idle');
  }, [filters, selectedModel, defaultBackend, numStreams, videoInfo?.path, timelinePlan, clearValidationStatus]);

  // App-level side effects (update check, vs-mlrt version check, error handlers, focus recovery)
  const { closeModalWithFocusRestore } = useAppEffects({
    isSetupComplete,
    hasCudaSupport,
    previewFrame,
    rightPanelRef,
    addConsoleLog,
    setUpdateInfo,
    setShowUpdateModal,
    setVsMlrtVersionInfo,
    setShowVsMlrtModal,
    setShowUpdateReport,
  });

  const handleChangeBackend = (backend: BackendId): void => {
    setDefaultBackend(backend);
    addConsoleLog(`Default inference backend changed to: ${getBackendDescriptor(backend).label}`);
  };

  // Segment selection handlers
  const handleSegmentChange = useCallback((newSegment: SegmentSelection) => {
    setSegment(newSegment);
    if (newSegment.enabled) {
      addConsoleLog(`Segment selection: frames ${newSegment.startFrame} to ${newSegment.endFrame === -1 ? 'end' : newSegment.endFrame}`);
    }
  }, [addConsoleLog]);

  // Launch vs-view with current workflow
  const handleLaunchPreviewer = useCallback(async () => {
    if (!stageVideo || isLaunchingPreviewer) return;
    
    setIsLaunchingPreviewer(true);
    setPreviewerStatus('idle');
    addConsoleLog('Launching vs-view with current workflow...');
    
    try {
      const result = await window.electronAPI.launchVsePreviewer(
        stageVideo.path,
        selectedModel,
        defaultBackend,
        true,
        workflowFilters,
        numStreams,
        previewSegment,
        previewPlan ?? undefined,
      );
      
      if (result.success) {
        addConsoleLog('vs-view launched successfully');
        notify.success('Previewer Launched', 'vs-view opened successfully');
        setPreviewerStatus('success');
      } else {
        const errorMsg = result.error || 'Unknown error occurred';
        addConsoleLog(`Failed to launch previewer: ${errorMsg}`);
        notify.error('Previewer Launch Failed', errorMsg);
        setPreviewerStatus('error');
      }
    } catch (error) {
      const errorMsg = getErrorMessage(error);
      addConsoleLog(`Error launching previewer: ${errorMsg}`);
      notify.error('Previewer Error', errorMsg);
      setPreviewerStatus('error');
    } finally {
      setIsLaunchingPreviewer(false);
    }
  }, [stageVideo, selectedModel, defaultBackend, workflowFilters, numStreams, previewSegment, previewPlan, addConsoleLog, isLaunchingPreviewer]);

  // Settings column width — pixel-based drag on its left edge, persisted.
  const {
    width: settingsWidth,
    isResizing: isResizingSettings,
    handleResizeStart: handleSettingsResizeStart,
  } = useResizableColumn();

  // Which frame the preview is showing — drives the scrubber playhead.
  const [playheadFrame, setPlayheadFrame] = useState<number | null>(null);

  // What is currently under the playhead: a gap (show black & silent + close button)
  // or a different clip than the selected clip (show amber mismatch warning).
  const itemUnderPlayhead = useMemo(
    () => (timelineActive ? placedAt(tl.timeline, playheadFrame ?? 0) : null),
    [timelineActive, tl.timeline, playheadFrame],
  );
  const gapInfo = useMemo(() => {
    if (!itemUnderPlayhead || itemUnderPlayhead.item.kind !== 'gap') return null;
    const fps = tl.timeline.format?.fps ?? 24;
    const len = itemLength(tl.timeline, itemUnderPlayhead.item);
    return { id: itemUnderPlayhead.item.id, duration: timelineTimecode(len, fps, true) };
  }, [itemUnderPlayhead, tl.timeline]);
  const viewingClipNumber = useMemo(() => {
    if (!itemUnderPlayhead || itemUnderPlayhead.item.kind !== 'clip') return null;
    const idx = timelineClips.findIndex(item => item.id === itemUnderPlayhead.item.id);
    return idx >= 0 ? idx + 1 : null;
  }, [itemUnderPlayhead, timelineClips]);
  const scopeMismatchInfo = useMemo(() => {
    if (!timelineActive || !selectedClip || !selectedPlaced || viewingClipNumber === null) return null;
    const editingClip = selectedClipIndex + 1;
    if (viewingClipNumber === editingClip) return null;
    return {
      viewingClip: viewingClipNumber,
      editingClip,
      targetFrame: selectedPlaced.start,
    };
  }, [timelineActive, selectedClip, selectedPlaced, viewingClipNumber, selectedClipIndex]);

  // The in-app previewer. While its session is open the picture comes from
  // VapourSynth at real resolution, through the same script the render uses,
  // rather than from ffmpeg's decode of the source.
  //
  // A fixed width for now; sizing it to the pane arrives with the zoom work,
  // which is when the difference starts to matter.
  const chainPreview = useChainPreview({
    videoInfo: stageVideo,
    filters: workflowFilters,
    selectedModel,
    defaultBackend,
    numStreams,
    segment: previewSegment,
    timeline: previewPlan,
    previewWidth: 1280,
    liveParameterFilterId: activeFilterEditorId,
    onError: (message, phase) => {
      addConsoleLog(`Preview: ${message}`);
      if (phase === 'open') {
        notify.error('Inspect could not open', message);
      } else if (phase === 'render' || phase === 'select') {
        notify.error('Preview error', message);
      }
    },
    // Throttled inside the hook, so this is a few updates a second rather
    // than one per frame.
    onPlayhead: setPlayheadFrame,
  });

  // A preview that failed (an engine that would not load) tries again once
  // an engine is built: a rebuild keeps the engine's name, so the chain
  // itself does not change and nothing else would reopen it.
  afterEngineBuilt.current = () => {
    if (chainPreview.error && !chainPreview.isOpening) void chainPreview.open();
  };

  const {
    isOpen: chainPreviewOpen,
    open: openChainPreview,
    close: closeChainPreview,
    cancel: cancelChainPreview,
    seek: seekChainPreview,
    isOpening: isOpeningChainPreview,
  } = chainPreview;

  // A diffusion model fills most of a graphics card by itself, so the preview
  // and a render never hold one each at the same time: a render that needs
  // the card closes the preview first, and the preview waits for the render.
  // What the running render uses is noted when it starts.
  const renderChainsRef = useRef<Filter[][]>([]);
  const releasePreview = useCallback(async (renderChains: Filter[][]) => {
    renderChainsRef.current = renderChains;
    if (!chainPreviewOpen && !isOpeningChainPreview) return;
    const name = diffusionModelIn([...renderChains, workflowFilters]);
    if (!name) return;
    addConsoleLog(`Closed the preview so ${name} has the graphics card's memory for the render`);
    notify.info('Preview closed for the render', `${name} needs most of the graphics card's memory. Open the preview again when the render has finished.`);
    await (isOpeningChainPreview ? cancelChainPreview() : closeChainPreview());
  }, [chainPreviewOpen, isOpeningChainPreview, workflowFilters, addConsoleLog, cancelChainPreview, closeChainPreview]);
  releasePreviewRef.current = releasePreview;

  /** Says why the preview can't open during this render, and returns true; false when it can. */
  const previewWaitsForRender = useCallback((): boolean => {
    if (!isProcessing) return false;
    const name = diffusionModelIn([...renderChainsRef.current, workflowFilters]);
    if (!name) return false;
    notify.info('The preview opens after the render', `${name} needs most of the graphics card's memory while it renders.`);
    return true;
  }, [isProcessing, workflowFilters]);

  useEffect(() => {
    void window.electronAPI.setPreviewEnabled(showPreview).catch(error => addConsoleLog(`Preview setting: ${error}`));
    if (!showPreview) {
      setActiveFilterEditorId(null);
      void closeChainPreview();
      updatePreviewFrame(null);
    }
  }, [showPreview, closeChainPreview, addConsoleLog, updatePreviewFrame]);

  const handleToggleChainPreview = useCallback(() => {
    setShowPreview(true);
    // Mid-open the button is a cancel: a preflight can sit in an engine build
    // for minutes, and there is otherwise no way out of it.
    if (isOpeningChainPreview) {
      addConsoleLog('Cancelled opening the chain preview');
      void cancelChainPreview();
      return;
    }
    if (chainPreviewOpen) {
      void closeChainPreview();
      return;
    }
    if (previewWaitsForRender()) return;
    addConsoleLog('Opening the chain preview...');
    void openChainPreview();
  }, [isOpeningChainPreview, chainPreviewOpen, openChainPreview, closeChainPreview,
      cancelChainPreview, addConsoleLog, previewWaitsForRender]);

  /**
   * Play, opening the session first if there is not one.
   *
   * Playback needs the warm VapourSynth session that Inspect opens, but
   * making the user press Inspect before they can press play is a rule about
   * our plumbing, not about what they asked for. Pressing play opens it.
   *
   * The captured `play` stays valid across the await: everything it reads —
   * the port, the outputs, the playhead, the selected step — lives in refs,
   * and a failed or cancelled open leaves the port null so it does nothing.
   */
  const handleTogglePlayback = useCallback(() => {
    if (chainPreview.playback.isPlaying) {
      void chainPreview.playback.pause();
      return;
    }
    if (chainPreviewOpen) {
      chainPreview.playback.play();
      return;
    }
    if (isOpeningChainPreview) return;
    if (previewWaitsForRender()) return;
    addConsoleLog('Opening the chain preview to play...');
    void openChainPreview().then(() => chainPreview.playback.play());
  }, [chainPreview.playback, chainPreviewOpen, isOpeningChainPreview,
      openChainPreview, addConsoleLog, previewWaitsForRender]);

  /**
   * Put one frame of a file in the preview, as ffmpeg decodes it. One decode
   * at a time and the newest request wins, so a drag on the scrubber neither
   * starts a decode per mouse move nor ends on an older frame than the last
   * one asked for. While the drag goes on the frames are small drafts; the
   * frame it stops on is decoded again in full (sourceFrameLoader.ts).
   */
  const updatePreviewFrameRef = useRef(updatePreviewFrame);
  updatePreviewFrameRef.current = updatePreviewFrame;
  const sourceFrames = useMemo(() => createSourceFrameLoader({
    decode: (request, quality) => window.electronAPI.getVideoFrameAt(
      request.path, request.frame, request.fps || 24,
      { lane: 'stage', ...(quality === 'draft' ? { draftWidth: draftFrameWidth() } : {}) },
    ),
    paint: image => updatePreviewFrameRef.current(image),
  }), []);
  useEffect(() => () => sourceFrames.cancel(), [sourceFrames]);
  const showSourceFrame = useCallback((path: string, frame: number, fps: number) => {
    sourceFrames.request({ path, frame, fps: fps || 24 });
  }, [sourceFrames]);

  const { getTimeline } = tl;
  const handleSeekFrame = useCallback(async (frameNumber: number) => {
    if (!stageVideo) return;

    // With a session open the frame comes from the chain, not from ffmpeg.
    if (chainPreviewOpen) {
      sourceFrames.cancel();
      seekChainPreview(frameNumber);
      setPlayheadFrame(frameNumber);
      return;
    }

    // On a timeline the playhead moves at once and the picture follows: the
    // frame is whichever file's the edit puts there, and a gap has none.
    if (timelineActive) {
      setPlayheadFrame(frameNumber);
      const at = sourceFrameAt(getTimeline(), frameNumber);
      if (at) {
        showSourceFrame(at.source.path, at.frame, at.source.fps);
      } else {
        sourceFrames.cancel();
        updatePreviewFrame(null);
      }
      return;
    }
    if (!videoInfo) return;

    // The playhead follows the pointer at once; the picture catches up.
    setPlayheadFrame(frameNumber);
    showSourceFrame(videoInfo.path, frameNumber, videoInfo.fps || 24);
  }, [videoInfo, stageVideo, timelineActive, getTimeline, showSourceFrame, sourceFrames, updatePreviewFrame, chainPreviewOpen, seekChainPreview]);

  // ---- Timeline editing -----------------------------------------------------

  // For work that finishes after the render it started in: a seek then must
  // be the current one, to the current playhead.
  const seekFrameRef = useRef(handleSeekFrame);
  seekFrameRef.current = handleSeekFrame;
  const playheadRef = useRef(playheadFrame);
  playheadRef.current = playheadFrame;

  // Switching between the loaded video and the timeline changes what every
  // frame number means, so the preview session and the playhead start over.
  const wasTimelineActive = useRef(timelineActive);
  useEffect(() => {
    if (wasTimelineActive.current === timelineActive) return;
    wasTimelineActive.current = timelineActive;
    updatePreviewFrame(null);
    // Either way there is a picture to show: the edit's first frame, or the
    // loaded video's. Leaving it blank read as the video having gone.
    setPlayheadFrame(0);
    if (chainPreviewOpen) {
      void closeChainPreview().then(() => seekFrameRef.current(0));
    } else {
      void seekFrameRef.current(0);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timelineActive]);

  // A timeline restored from the last session, the video under it loading,
  // a video loaded on its own, or a render that ended without a video to
  // show (it failed, was stopped, or was a benchmark: starting one clears
  // the picture), leaves nothing on screen until something asks for a frame
  // (the stage read "Drop a video file to start" with the video loaded). Ask
  // for the one under the playhead. A finished render's video is shown
  // instead, so not then.
  const stagePath = stageVideo?.path ?? null;
  useEffect(() => {
    if (!shouldShowFrameUnderPlayhead({ isProcessing, completedVideoPath, timelineActive, stagePath, hasVideo: !!videoInfo })) return;
    const last = timelineActive ? timelineFrames - 1 : (videoInfo?.frameCount ?? 1) - 1;
    const at = Math.max(0, Math.min(playheadRef.current ?? 0, last));
    // Loading clears the stage, but the frame loader still remembers the
    // frame it painted before and would skip asking for it again (on a
    // restored timeline, the same frame 0 it showed before the video was
    // loaded): forget it, so it is painted again.
    sourceFrames.cancel();
    setPlayheadFrame(at);
    void handleSeekFrame(at);
  // Loading the video clears the preview even when it is the one the edit
  // already cuts, so a load asks again.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timelineActive, stagePath, videoInfo, isProcessing, completedVideoPath]);

  // After an edit the picture under the playhead may be another one. An open
  // preview session was built on the edit as it was, so it is closed rather
  // than left showing frames that are no longer there; scrubbing falls back
  // to the sources, and Play or Inspect opens a session on the new edit.
  const editedTimeline = tl.timeline;
  const seenTimeline = useRef(editedTimeline);
  useEffect(() => {
    if (seenTimeline.current === editedTimeline) return;
    seenTimeline.current = editedTimeline;
    if (!timelineActive) return;
    const at = Math.max(0, Math.min(playheadFrame ?? 0, timelineFrames - 1));
    if (chainPreviewOpen) {
      void closeChainPreview().then(() => seekFrameRef.current(at));
    } else {
      void seekFrameRef.current(at);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editedTimeline]);

  /** Put the loaded video on the end of the timeline: its segment when one is set, all of it otherwise. */
  const handleAddLoadedVideo = () => {
    if (!videoInfo) return;
    const source = timelineSourceOf(videoInfo);
    if (!source) {
      notify.warning('Clip not added', 'The loaded video could not be indexed, so its frames cannot be cut.');
      return;
    }
    const range = segment.enabled
      ? { in: segment.startFrame, out: segment.endFrame === -1 ? source.frames : segment.endFrame }
      : undefined;
    applyTimelineEdit(current => addClip(current, source, range));
  };

  // The editor cuts the loaded video and nothing else. A timeline saved from
  // another video (the last session's, or one loaded since) is not this
  // video's edit, so it starts again from this one.
  // Never wipe the project timeline while browsing single videos inside the Queue.
  const loadedPath = videoInfo?.path ?? null;
  useEffect(() => {
    if (!loadedPath || queueStore.showQueue) return;
    const sources = Object.keys(getTimeline().sources);
    if (sources.length === 0 || (sources.length === 1 && sources[0] === loadedPath)) return;
    applyTimelineEdit(EMPTY_TIMELINE);
    if (tl.show) handleAddLoadedVideo();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadedPath]);

  // An edit left from the last session comes back without the video it cuts,
  // which leaves it unable to render and its tracks unset until the video is
  // loaded again. Load it once on start, as it was left; a missing file only
  // logs, and the edit stays for when the video is back.
  const restoredVideo = useRef(false);
  useEffect(() => {
    if (restoredVideo.current) return;
    restoredVideo.current = true;
    const path = videoToRestore(getTimeline());
    if (!path || videoInfo || queueStore.showQueue) return;
    void (async () => {
      try {
        await workflow.whenReady?.();
        await loadProjectVideo(path);
        addConsoleLog(`Loaded the timeline's video: ${path}`);
      } catch (error) {
        addConsoleLog(`The timeline's video could not be loaded again (${path}): ${getErrorMessage(error)}`);
      }
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pausePlayback = () => {
    if (chainPreview.playback.isPlaying) void chainPreview.playback.pause();
  };
  const handleTimelineSeek = (frame: number) => {
    pausePlayback();
    void handleSeekFrame(frame);
  };
  const handleTimelinePeek = (path: string, frame: number, fps: number) => {
    if (chainPreviewOpen) void closeChainPreview();
    showSourceFrame(path, frame, fps);
  };

  const handleTimelineKey = (action: TimelineKeyAction) => {
    const current = getTimeline();
    const at = playheadFrame ?? 0;
    const last = Math.max(0, timelineFrames - 1);
    switch (action) {
      case 'play':
        if (!chainPreview.playback.isPlaying) handleTogglePlayback();
        return;
      case 'pause':
        pausePlayback();
        return;
      case 'back':
        handleTimelineSeek(Math.max(0, at - Math.max(1, Math.round(stageVideo?.fps || 24))));
        return;
      case 'previous-cut':
        handleTimelineSeek(neighbouringCut(current, at, -1));
        return;
      case 'next-cut':
        handleTimelineSeek(Math.min(neighbouringCut(current, at, 1), last));
        return;
      case 'deselect':
        tl.select(null);
        return;
    }
    // The rest change the edit, which a run in progress was started with.
    if (isProcessing) return;
    switch (action) {
      case 'split':
        applyTimelineEdit(splitAt(current, at));
        return;
      case 'lift':
        if (tl.selectedId) applyTimelineEdit(liftDelete(current, tl.selectedId));
        return;
      case 'ripple-delete':
        if (tl.selectedId) applyTimelineEdit(rippleDelete(current, tl.selectedId));
        return;
      case 'trim-in':
      case 'trim-out': {
        const trimmed = trimToFrame(current, at, action === 'trim-in' ? 'in' : 'out');
        if (trimmed.timeline === current) return;
        applyTimelineEdit(trimmed.timeline);
        setPlayheadFrame(trimmed.playhead);
        return;
      }
    }
  };

  const activeFilterEditor = activeFilterEditorId
    ? workflowFilters.find(filter => filter.id === activeFilterEditorId) ?? null
    : null;
  const cropSourceSize = parseFrameSize(stageVideo?.resolution);
  // A visual editor has keys of its own; the editing keys wait until it closes.
  useTimelineShortcuts(timelineActive && !activeFilterEditorId, handleTimelineKey, APP_TIMELINE_KEYS);

  // Scrubber owns Space/Arrow/Home/End while closed; when the Track Editor
  // replaces Scrubber, keep those same transport/stepping keys active.
  const togglePlaybackRef = useRef(handleTogglePlayback);
  togglePlaybackRef.current = handleTogglePlayback;
  const pausePlaybackRef = useRef(pausePlayback);
  pausePlaybackRef.current = pausePlayback;
  const trackEditorOpen = tl.show && !queueStore.showQueue;
  useEffect(() => {
    if (!trackEditorOpen || !stageVideo || isProcessing) return;
    const maxFrame = Math.max(0, (stageVideo.frameCount ?? 1) - 1);
    const fps = stageVideo.fps || 24;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (target?.isContentEditable) return;
      if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
        e.preventDefault();
        pausePlaybackRef.current();
        const grain = e.shiftKey ? Math.max(1, Math.round(fps)) : 1;
        const delta = e.code === 'ArrowRight' ? grain : -grain;
        const next = Math.max(0, Math.min(maxFrame, (playheadRef.current ?? 0) + delta));
        void seekFrameRef.current(next);
        return;
      }
      if (e.code === 'Home' || e.code === 'End') {
        e.preventDefault();
        pausePlaybackRef.current();
        void seekFrameRef.current(e.code === 'Home' ? 0 : maxFrame);
        return;
      }
      if (e.code === 'Space' && !e.repeat && tag !== 'BUTTON') {
        e.preventDefault();
        togglePlaybackRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [trackEditorOpen, stageVideo, isProcessing]);

  const handleOpenFilterEditor = useCallback(async (filter: Filter) => {
    if (!stageVideo) {
      notify.warning('Select a video first', 'A source frame is needed to use the visual filter editor.');
      return;
    }

    setShowPreview(true);
    // Crop overlays render on the unprocessed source frame, not the chain preview canvas.
    if (filter.editor?.type !== 'colorGrade' && chainPreviewOpen) {
      void closeChainPreview();
    }
    setActiveFilterEditorId(filter.id);

    const frameNumber = playheadFrame ?? 0;
    // On a timeline, the frame of whichever file is under the playhead.
    const cut = timelineActive ? sourceFrameAt(getTimeline(), frameNumber) : null;
    // A scrub decode still running must not land on top of the editor's frame.
    sourceFrames.cancel();
    try {
      // Always use an unprocessed source frame. A processed preview might have
      // already been cropped or resized, which would make pixel values wrong.
      const frameImage = await window.electronAPI.getVideoFrameAt(
        cut ? cut.source.path : stageVideo.path,
        cut ? cut.frame : frameNumber,
        (cut ? cut.source.fps : stageVideo.fps) || 24,
      );
      if (frameImage) {
        updatePreviewFrame(frameImage);
        setPlayheadFrame(frameNumber);
      } else {
        notify.error('Crop editor unavailable', 'Could not load a source frame for the editor.');
      }
    } catch (error) {
      console.warn('Failed to load frame for visual filter editor:', error);
      notify.error('Crop editor unavailable', 'Could not load a source frame for the editor.');
    }
  }, [playheadFrame, updatePreviewFrame, stageVideo, timelineActive, getTimeline, chainPreviewOpen, closeChainPreview, sourceFrames]);

  const handleFilterParametersChange = useCallback((filterId: string, parameters: FilterParameterValues) => {
    setWorkflowFilters(workflowFilters.map(filter => filter.id === filterId ? { ...filter, parameters } : filter));
  }, [workflowFilters, setWorkflowFilters]);


  const {
    colorGrade,
    gradeCompareMode,
    holdingBefore,
    scopeSample,
    setScopeSample,
    dockScope,
    setDockScope,
    pickMode,
    showClipping,
    windowHeight,
    gradeFocus,
    setSettingsRevealed,
    scopeColumnWidth,
    setScopeColumnOverride,
    gradePaneWidth,
    dockBeside,
    gradeStepLabel,
    handlePick,
    handleAutoBalance,
    handleToolAvailability,
    viewerControls,
    toolRail,
    gradeUpstreamOutput,
    gradeStepOutput,
  } = useGradeWorkspace({
    activeFilterEditor,
    activeFilterEditorId,
    setActiveFilterEditorId,
    onParametersChange: handleFilterParametersChange,
    filters: workflowFilters,
    chainPreview,
    cropSourceSize,
    showQueue: queueStore.showQueue,
    settingsWidth,
    timelineOpen: tl.show && !queueStore.showQueue,
    addConsoleLog,
  });

  // The Grade button. Opens the chain's grade (the last one in the main chain
  // when there are several), or adds a Color Grade at the end of the chain,
  // where it sees everything the chain did, and opens that.
  const handleToggleGrade = useCallback(() => {
    if (colorGrade.editor) {
      setActiveFilterEditorId(null);
      return;
    }
    if (!stageVideo) {
      notify.warning('Select a video first', 'Grading needs a frame to look at.');
      return;
    }
    const templateOf = (filter: Filter) => filterTemplates.find(t => t.name === filter.preset);
    const grades = workflowFilters
      .filter(f => f.enabled && isMainChainStep(f) && (f.editor ?? templateOf(f)?.editor)?.type === 'colorGrade')
      .sort((a, b) => b.order - a.order);
    if (grades.length > 0) {
      const prepared = prepareForEditor(grades[0], templateOf(grades[0]));
      if (!prepared) return;
      setWorkflowFilters(workflowFilters.map(f => (f.id === prepared.id ? prepared : f)));
      void handleOpenFilterEditor(prepared);
      return;
    }
    const template = filterTemplates.find(t => t.editor?.type === 'colorGrade');
    if (!template) {
      notify.warning(
        'Color Grade is missing',
        'The Color Grade filter is not installed. Restore the built-in filters from the filter picker to bring it back.',
      );
      return;
    }
    const step: Filter = {
      id: `filter-${Date.now()}`,
      enabled: true,
      filterType: 'custom',
      preset: template.name,
      order: workflowFilters.reduce((max, f) => Math.max(max, f.order), -1) + 1,
      ...fromTemplate(template),
    };
    setWorkflowFilters([...workflowFilters, step]);
    void handleOpenFilterEditor(step);
  }, [colorGrade.editor, setActiveFilterEditorId, stageVideo, filterTemplates, workflowFilters, setWorkflowFilters, handleOpenFilterEditor]);

  const { handlePickLutFile, handleImportLut } = useLutImport({
    filterTemplates,
    filters: workflowFilters,
    activeFilterEditorId,
    handleSetFilters: setWorkflowFilters,
  });

  // The tables the chain's LUT steps ask for. Its own hook because it owns
  // two engines and a job per step, and App is long enough already. The
  // filter panel gets one object, so a memo'd panel is not re-rendered by a
  // fresh closure every time App is.
  // A clip's own steps get their tables the same way: the result lands on
  // the step in that clip's workflow when the job ends, or nowhere if the
  // clip, its workflow or the step is gone by then.
  const defaultFiltersRef = useRef(filters);
  defaultFiltersRef.current = filters;
  const beginClipStepPatch = useCallback((stepId: string) => {
    const clipId = selectedClipId;
    return (change: (step: Filter) => Filter): boolean => {
      if (!clipId) return false;
      let applied = false;
      applyTimelineEdit(current => {
        const clip = current.items.find(item => item.id === clipId);
        if (!clip || clip.kind !== 'clip') return current;
        const baseSteps = clip.workflow ?? defaultFiltersRef.current;
        if (!baseSteps.some(step => step.id === stepId)) return current;
        applied = true;
        return setClipWorkflow(
          current,
          clipId,
          baseSteps.map(step => (step.id === stepId ? change(step) : step)),
        );
      });
      return applied;
    };
  }, [selectedClipId, applyTimelineEdit]);
  const lutSteps = useLutSteps({
    filters: workflowFilters,
    beginStepPatch: selectedClip ? beginClipStepPatch : beginStepPatch,
    videoInfo: stageVideo,
    segment: previewSegment,
    playheadFrame,
    currentWorkflow,
    samplePair: chainPreview.samplePair,
    previewOpen: chainPreview.isOpen && !chainPreview.isStale,
    addConsoleLog,
  });
  const lutPanel = useMemo<LutPanelActions>(() => ({
    pickFile: async () => (await handlePickLutFile())?.path ?? null,
    restore: lutSteps.restore,
    bake: lutSteps.bake,
    clear: lutSteps.clear,
    jobs: lutSteps.jobs,
    previewOpen: chainPreview.isOpen,
  }), [handlePickLutFile, lutSteps, chainPreview.isOpen]);


  // Determine if processing should be disabled
  // Console drawer — stable identities so the memoised bar and drawer don't
  // re-render on every parent tick.
  const handleToggleConsole = useCallback(() => setShowConsole(!showConsole), [showConsole, setShowConsole]);
  const handleCloseConsole = useCallback(() => setShowConsole(false), [setShowConsole]);

  // Determine if processing should be disabled
  // With the queue a persistent selectable list, the Source header states
  // which item these settings apply to — the old editing banner is gone.
  const queueEditingLabel = (() => {
    if (!workflow.editingItemId) return undefined;
    const index = queue.findIndex(q => q.id === workflow.editingItemId);
    return index === -1 ? undefined : `editing ${index + 1} of ${queue.length}`;
  })();

  // A visual editor owns the preview pane, and processing wants it back: the
  // dock disables itself the moment a run starts, so an editor left open is
  // one you are locked out of, sitting on top of the frames you want to
  // watch. Guarded on isProcessing, because this must never reach the Stop
  // the same button turns into.
  const startBlockedByEditor = !isProcessing && Boolean(activeFilterEditorId);

  // A format that cannot hold what is asked of it (AV1, FLAC or Opus in MOV):
  // FFmpeg would fail at its first write, so Start says why instead.
  const outputProblems = useMemo(
    () => (benchmarkMode ? [] : outputProblemsFor({ encoding, outputFormat, sourceTracks: videoInfo?.tracks, timeline: timelineActive })),
    [benchmarkMode, encoding, outputFormat, videoInfo?.tracks, timelineActive],
  );

  // A step's engine that is missing, or that can't take this video's size:
  // the render would fail, so Start says why instead.
  const engineProblem = useMemo(() => {
    if (isProcessing) return null;
    const allCustom = timelineActive && timelineClips.length > 0 && customClipCount === timelineClips.length;
    const chains: Filter[][] = timelineActive
      ? [...(allCustom ? [] : [filters]), ...timelineClips.flatMap(item => (item.workflow ? [item.workflow] : []))]
      : [filters];
    for (const chain of chains) {
      const problem = engineStartProblem(chain, availableModels, defaultBackend, timelineActive ? null : loadedVideoSize);
      if (problem) return problem;
    }
    return null;
  }, [isProcessing, timelineActive, timelineClips, customClipCount, filters, availableModels, defaultBackend, loadedVideoSize]);

  const isStartDisabled = (() => {
    // Disable if stopping
    if (isStopping) return true;
    if (startBlockedByEditor) return true;
    if (outputProblems.length > 0) return true;
    if (engineProblem) return true;

    // Basic validation - benchmark mode doesn't need outputPath
    if (!videoInfo) return true;
    if (!benchmarkMode && !outputPath) return true;
    
    // Check only the workflows actually used by at least one clip: when every
    // clip on the timeline has a custom workflow, the Default workflow is skipped.
    const allClipsCustom = timelineActive && timelineClips.length > 0 && customClipCount === timelineClips.length;
    const activeChains: Filter[][] = timelineActive
      ? [
        ...(allClipsCustom ? [] : [filters]),
        ...timelineClips.flatMap(item => (item.workflow ? [item.workflow] : [])),
      ]
      : [filters];

    // Prevent processing when an active workflow's effective backend needs a built
    // engine but the filter still points at a raw ONNX model
    if (activeChains.some(chain => hasUnbuiltEngineModel(chain, defaultBackend))) return true;

    // Allow processing without AI model as long as there's at least one enabled filter or no filters at all
    if (activeChains.every(chain => chain.length === 0)) return false;

    // Allow if at least one filter is enabled across active workflows
    const hasEnabledFilter = activeChains.some(chain => chain.some(f => f.enabled));
    return !hasEnabledFilter;
  })();

  // A profile run of what Start would render, from the playhead. With a
  // segment the run starts inside it: at the playhead when it is in the
  // segment, at the segment's start when it is not.
  const [showProfile, setShowProfile] = useState(false);
  const profileTarget = useMemo<ProfileTarget | null>(() => {
    if (!stageVideo?.path) return null;
    const playhead = playheadFrame ?? 0;
    const segmentActive = !timelinePlan && segment.enabled;
    const inSegment = playhead >= segment.startFrame && (segment.endFrame === -1 || playhead < segment.endFrame);
    const from = segmentActive && !inSegment ? segment.startFrame : playhead;
    return {
      videoPath: stageVideo.path,
      defaultBackend,
      filters,
      numStreams,
      segment: timelinePlan ? undefined : segment,
      timeline: timelinePlan ?? undefined,
      playhead,
      sourceFrames: stageVideo.frameCount ?? 0,
      startLabel: `frame ${from} (${frameToTimecode(from, stageVideo.fps ?? 24)})${segmentActive ? ', in the segment' : ''}`,
    };
  }, [stageVideo, playheadFrame, timelinePlan, segment, defaultBackend, filters, numStreams]);
  const profileBlockedReason = !stageVideo
    ? 'Load a video to measure its workflow'
    : isProcessing || queueStore.isQueueStarted
      ? 'A render is running. Measure once it has finished.'
      : null;

  /** Start a run: of the timeline while one is being edited, of the loaded video otherwise. */
  const handleStart = async (model: string, backend: BackendId, steps: Filter[], streams: number, selection: SegmentSelection, benchmark: boolean) => {
    await releasePreview([
      steps,
      ...(timelinePlan?.items ?? []).flatMap(clip => (clip.workflow ? [clip.workflow as Filter[]] : [])),
    ]);
    return handleUpscale(model, backend, steps, streams, selection, benchmark, timelinePlan);
  };

  // The track whose settings are open from its name in the track editor.
  const [trackPopover, setTrackPopover] = useState<TrackPopoverTarget | null>(null);
  const closeTrackPopover = useCallback(() => setTrackPopover(null), []);

  // The video's audio and subtitle tracks as the timeline's rows.
  const timelineTracks = useMemo(() => timelineTrackRows(videoInfo, encoding), [videoInfo, encoding]);

  // Setup Screen
  if (isCheckingDeps || !isSetupComplete) {
    return (
      <SetupScreen
        isCheckingDeps={isCheckingDeps}
        isSetupComplete={isSetupComplete}
        hasCudaSupport={hasCudaSupport}
        setupProgress={setupProgress}
        isSettingUp={isSettingUp}
        onSetup={handleSetup}
        pluginInstallError={pluginInstallError}
        setupError={setupError}
        setupWarnings={setupWarnings}
        onRetryPlugins={handleRetryPlugins}
        onContinueWithoutPlugins={handleContinueWithoutPlugins}
      />
    );
  }

  // While the track editor is open it is the time control: the scrubber row
  // goes, and its play button, timecode and the Tracks and Grade buttons ride
  // on the timeline's top line instead, so there is one place for time.
  const editorOpen = tl.show && !queueStore.showQueue;
  const toggleButton = (label: string, open: boolean, onClick: () => void, title: string) => (
    <button
      type="button"
      onClick={onClick}
      disabled={!stageVideo || isProcessing}
      aria-pressed={open}
      title={title}
      className={`h-[24px] px-2 rounded inline-flex items-center border text-[11.5px] font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 ${
        open
          ? 'bg-accent-500/12 border-accent-500/45 text-accent-400 hover:bg-accent-500/20'
          : 'bg-ink-850 border-ink-750 text-ink-400 hover:border-ink-700 hover:text-ink-200'
      }`}
    >
      {label}
    </button>
  );
  const timelineToggles = (
    <span className="inline-flex items-center gap-1.5">
      {toggleButton('Tracks', true, () => { void handleToggleTimeline(); }, 'Close the track editor')}
      {toggleButton('Grade', Boolean(colorGrade.editor), handleToggleGrade, colorGrade.editor ? 'Close the grade' : selectedClip ? `Colour grade Clip ${selectedClipIndex + 1}` : 'Colour grade this video')}
    </span>
  );
  const timelineTransport = (
    <span className="inline-flex items-center gap-2 mr-2">
      <button
        type="button"
        onClick={handleTogglePlayback}
        disabled={!stageVideo || isProcessing}
        aria-label={chainPreview.playback.isPlaying ? 'Pause' : 'Play'}
        title={chainPreview.playback.isPlaying ? 'Pause — Space' : 'Play — Space'}
        className="h-[24px] w-[24px] grid place-items-center rounded border border-ink-750 bg-ink-850 text-ink-300 hover:text-ink-100 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500"
      >
        {isOpeningChainPreview
          ? <Loader2 className="w-3 h-3 animate-spin" />
          : chainPreview.playback.isPlaying ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
      </button>
      <span className="font-mono tabular-nums text-[11.5px] text-ink-200">
        {frameToTimecode(playheadFrame ?? 0, stageVideo?.fps ?? 24)}
      </span>
    </span>
  );

  // The grading controls, under the picture or beside it (dockBeside).
  // Grade for the whole video or the selected clip alone. A clip's own
  // workflow starts as a copy of the whole video's, ids and all, so the grade
  // open now carries over to the clip's copy of it, and back.
  const gradeScope = selectedClip ? {
    clipNumber: selectedClipIndex + 1,
    isClip: true,
    onWhole: () => tl.select(null),
    onClip: () => {},
  } : null;
  const gradeDock = (orientation: 'row' | 'column') => (
    <ColorGradeDock
      orientation={orientation}
      values={colorGrade.values}
      scopeSample={scopeSample}
      stepLabel={gradeStepLabel}
      compact={windowHeight < GRADE_COMPACT_BELOW}
      scopesInColumn={scopeColumnWidth > 0}
      disabled={isProcessing}
      dockScope={dockScope}
      onDockScopeChange={setDockScope}
      onAutoBalance={handleAutoBalance}
      canAutoBalance={scopeSample !== null}
      onImportLut={handleImportLut}
      tools={toolRail}
      scope={gradeScope}
      match={activeFilterEditor && activeFilterEditor.variables?.match_colours ? {
        filter: activeFilterEditor,
        filters: workflowFilters,
        onSetParameter: (name, value) => handleFilterParametersChange(
          activeFilterEditor.id, { ...activeFilterEditor.parameters, [name]: value }),
      } : null}
      onChange={colorGrade.setValues}
      onCommit={colorGrade.commit}
      onApply={colorGrade.apply}
    />
  );

  // Main App UI
  return (
    <div className="h-screen flex bg-ink-950 overflow-hidden">
      <NotificationContainer />
      <ConfirmDialogHost privacyMode={privacyMode} />

      {/* Tool rail — full height, left edge */}
      <AppRail
        isProcessing={isProcessing}
        showQueue={queueStore.showQueue}
        queueCount={queue.length}
        onToggleQueue={handleToggleQueue}
        showPreview={showPreview}
        onTogglePreview={() => setShowPreview(!showPreview)}
        isReloading={isReloading}
        privacyMode={privacyMode}
        onSettingsClick={() => setShowSettings(true)}
        onPluginsClick={() => setShowPlugins(true)}
        onReloadBackend={handleReloadBackend}
        onTogglePrivacyMode={togglePrivacyMode}
        onAboutClick={() => setShowAbout(true)}
      />

      <div className="flex-1 flex flex-col min-w-0">
        {/* Title strip */}
        <TitleStrip
          isProcessing={isProcessing}
          defaultBackend={defaultBackend}
          onChangeBackend={handleChangeBackend}
          workflowName={currentWorkflow}
          onClearWorkflow={handleClearWorkflow}
          onLoadWorkflow={handleLoadWorkflow}
          onImportWorkflow={handleImportWorkflow}
          onExportWorkflow={handleExportWorkflow}
          profileSwitcher={isSetupComplete ? (
            <ProfileSwitcher
              profiles={profiles}
              state={profileSwitcherState}
              disabled={!canApplyProfile}
              targetLabel={profileTargetLabel}
              onApply={handleApplyProfile}
              onSaveCurrent={() => setProfilesModal({ startWithSave: true })}
              onUpdateFromCurrent={handleUpdateProfile}
              onManage={() => setProfilesModal({ startWithSave: false })}
            />
          ) : undefined}
          canUndo={canUndo}
          canRedo={canRedo}
          onUndo={handleUndo}
          onRedo={handleRedo}
          privacyMode={privacyMode}
        />

        {/* Notification Bar for Uninitialized Models */}
        <ModelBuildNotification
          defaultBackend={defaultBackend}
          availableModels={availableModels}
          uninitializedModels={uninitializedModels}
          filters={filters}
          staleEngines={staleEngines}
          onBuildEngine={handleBuildEngine}
        />

        {/* Main Content */}
        <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Queue — a pane you show or hide, not a mode that reshapes the window */}
        {queueStore.showQueue && (
          <div className="w-[240px] flex-shrink-0 min-h-0">
            <QueuePanel
              queue={queue}
              isQueueStarted={queueStore.isQueueStarted}
              editingItemId={workflow.editingItemId}
              privacyMode={privacyMode}
              onRemoveItem={removeFromQueue}
              onSelectItem={handleSelectQueueItem}
              onClearCompleted={clearCompletedItems}
              onClearAll={clearQueue}
              onReorder={reorderQueue}
              onCancelItem={handleCancelQueueItem}
              onRequeueItem={handleRequeueItem}
              onCompareItem={handleCompareQueueItem}
              onOpenItemFolder={handleOpenQueueItemFolder}
              onDropFiles={handleBatchFiles}
              onDuplicateItem={duplicateQueueItem}
              onApplyToPending={handleApplyToPending}
              profiles={profiles}
              itemProfileNames={itemProfileNames}
              onApplyProfileToItem={handleApplyProfileToItem}
            />
          </div>
        )}
        {/* Flush panes separated by hairlines — the strip and action bar are
            edge-to-edge, so the middle is too. No floating cards. */}
        <div className="flex-1 min-w-0 flex overflow-hidden relative">
              {/* Preview pane — the console opens over it, the scrubber sits under it */}
              <div role="region" aria-label="Video preview panel" className="relative flex flex-col flex-1 min-w-0 min-h-0 overflow-hidden">
                  <div className="flex-1 min-h-0 flex">
                  {showPreview && colorGrade.editor && dockBeside && gradeDock('column')}
                  {showPreview ? <VideoPreviewPanel
                    previewFrame={previewFrame}
                    completedVideoPath={completedVideoPath}
                    completedVideoBlobUrl={completedVideoBlobUrl}
                    videoLoadError={videoLoadError}
                    isProcessing={isProcessing}
                    segmentEnabled={segment.enabled}
                    privacyMode={privacyMode}
                    onCompareVideos={handleCompareVideos}
                    onOpenOutputFolder={handleOpenOutputFolder}
                    onVideoError={handleVideoError}
                    activeFilterEditor={activeFilterEditor}
                    onCloseFilterEditor={() => setActiveFilterEditorId(null)}
                    onFilterParametersChange={handleFilterParametersChange}
                    cropSourceSize={cropSourceSize}
                    gradePreview={colorGrade.editor ? {
                      values: colorGrade.values,
                      mode: gradeCompareMode,
                      holdingBefore,
                      stepLabel: gradeStepLabel,
                      pickMode,
                      showClipping,
                      viewer: viewerControls,
                      toolRail,
                      onPick: handlePick,
                      onAvailabilityChange: handleToolAvailability,
                    } : null}
                    onFrameSampled={setScopeSample}
                    scopeSample={scopeSample}
                    scopeColumnWidth={scopeColumnWidth}
                    onScopeColumnResize={(width) =>
                      setScopeColumnOverride(clampScopeColumnWidth(width, gradePaneWidth))}
                    onScopeColumnReset={() => setScopeColumnOverride(null)}
                    gradeBasePx={gradeBasePx(gradePaneWidth, windowHeight < GRADE_COMPACT_BELOW)}
                    gapInfo={gapInfo}
                    onCloseGap={(gapId) => applyTimelineEdit(current => rippleDelete(current, gapId))}
                    scopeMismatch={scopeMismatchInfo ? {
                      viewingClip: scopeMismatchInfo.viewingClip,
                      editingClip: scopeMismatchInfo.editingClip,
                      onJump: () => handleTimelineSeek(scopeMismatchInfo.targetFrame),
                    } : null}
                    previewError={chainPreview.error}
                    onOpenConsole={() => setShowConsole(true)}
                    chainPreview={chainPreview.isOpen ? {
                      steps: chainPreview.steps,
                      selected: chainPreview.selected,
                      frame: chainPreview.frame,
                      isRendering: chainPreview.isRendering,
                      isStale: chainPreview.isStale,
                      isPlaying: chainPreview.playback.isPlaying,
                      frameSource: chainPreview.playback,
                      liveGradeStep: gradeUpstreamOutput,
                      referenceFrame: chainPreview.referenceFrame,
                      referenceLabel: chainPreview.reference === null
                        ? null
                        : chainPreview.steps.find(s => s.index === chainPreview.reference)?.label ?? null,
                      // The grade's own output and everything above it were
                      // built with the values the script loaded with.
                      bakedFromStep: gradeStepOutput,
                      onSelect: chainPreview.select,
                      onReload: () => void chainPreview.open(),
                    } : null}
                  /> : <div className="flex-1 min-h-0 grid place-items-center text-ink-500 text-sm">Preview is disabled</div>}
                  </div>

                  {showPreview && colorGrade.editor && !dockBeside && gradeDock('row')}

                  {showPreview && !editorOpen && <Scrubber
                    grade={{ isOpen: Boolean(colorGrade.editor), onToggle: handleToggleGrade }}
                    tracks={{ isOpen: false, onToggle: () => { void handleToggleTimeline(); } }}
                    videoInfo={stageVideo}
                    segment={stageSegment}
                    programme={timelineActive}
                    isProcessing={isProcessing}
                    playhead={playheadFrame}
                    onSegmentChange={handleSegmentChange}
                    onSeekFrame={handleSeekFrame}
                    // Always present, disabled until there is something to
                    // play. Withholding the transport until a video loads
                    // left a hole where it belongs and shifted the whole bar
                    // sideways the moment one arrived.
                    playback={{
                      isPlaying: chainPreview.playback.isPlaying,
                      isOpening: isOpeningChainPreview,
                      targetFps: chainPreview.playback.targetFps,
                      achievedFps: chainPreview.playback.achievedFps,
                      behind: chainPreview.playback.behind,
                      onToggle: handleTogglePlayback,
                      onPause: () => { void chainPreview.playback.pause(); },
                      loop: chainPreview.playback.loop,
                      onLoopChange: chainPreview.playback.setLoop,
                    }}
                  />}

                  <ConsoleDrawer
                    open={showConsole}
                    onClose={handleCloseConsole}
                    consoleOutput={consoleOutput}
                    consoleEndRef={consoleEndRef}
                    privacyMode={privacyMode}
                    fill={!showPreview}
                  />
              </div>

              {/* Drag handle — a hairline with a 5px grab area */}
              <div
                onMouseDown={handleSettingsResizeStart}
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize the settings column"
                title="Drag to resize the settings column"
                className={`w-[5px] flex-shrink-0 cursor-ew-resize relative transition-colors ${
                  (gradeFocus && showPreview) ? 'hidden' : ''
                } ${isResizingSettings ? 'bg-accent-500/30' : 'hover:bg-accent-500/20'}`}
              >
                <span className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-ink-800" aria-hidden="true" />
              </div>

              {/* Folded settings — the grade has the window; this brings it back */}
              {gradeFocus && showPreview && (
                <button
                  type="button"
                  onClick={() => setSettingsRevealed(true)}
                  title="Show the settings column"
                  aria-label="Show the settings column"
                  className="w-[34px] flex-shrink-0 flex flex-col items-center gap-2 py-2.5 bg-ink-900 border-l border-ink-800 text-ink-500 hover:text-ink-200 hover:bg-ink-850 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-inset"
                >
                  <ChevronLeft className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
                  <span className="font-display text-[10px] font-semibold uppercase tracking-[0.16em] [writing-mode:vertical-rl]">
                    Settings
                  </span>
                </button>
              )}

              {/* Settings column — pixel width, dragged at its left edge */}
                <div ref={rightPanelRef} style={{ width: settingsWidth }} className={`flex-shrink-0 flex-col overflow-y-auto overflow-x-hidden min-h-0 bg-ink-950 ${gradeFocus && showPreview ? 'hidden' : 'flex'}`}>
                  {/* Video Input */}
                  <VideoInputPanel
                    editingLabel={queueEditingLabel}
                    videoInfo={videoInfo}
                    isDragging={isDragging}
                    isProcessing={isProcessing}
                    indexingProgress={indexingProgress}
                    privacyMode={privacyMode}
                    onSelectVideo={handleSelectVideoWithQueue}
                    onDragOver={handleDragOver}
                    onDragLeave={handleDragLeave}
                    onDrop={handleDrop}
                  />
                  
                  <ModelSelectionPanel
                    key={clipWorkflow ? `clip:${selectedClip?.id}` : 'video'}
                    availableModels={availableModels}
                    isProcessing={isProcessing}
                    defaultBackend={defaultBackend}
                    showBackendOverrides={showBackendOverrides}
                    numStreams={numStreams}
                    colorimetrySettings={colorimetrySettings}
                    videoInfo={videoInfo}
                    filterTemplates={filterTemplates}
                    filters={workflowFilters}
                    workflowScope={workflowScope}
                    onImportClick={() => {
                      buildForStepRef.current = null;
                      setImportForm(prev => ({ ...prev, targetEnginePath: undefined }));
                      setModalMode('import');
                      setShowImportModal(true);
                    }}
                    onBuildEngine={handleBuildEngine}
                    onModelsUpdated={async () => {
                      await loadModels();
                      await loadUninitializedModels();
                    }}
                    onColorimetryChange={handleColorimetryChange}
                    onFiltersChange={setWorkflowFilters}
                    onSaveTemplate={saveTemplate}
                    onDeleteTemplate={deleteTemplate}
                    onRestoreTemplates={restoreTemplates}
                    onRefreshTemplates={loadTemplates}
                    onOpenFilterEditor={handleOpenFilterEditor}
                    openEditorId={activeFilterEditorId}
                    lut={lutPanel}
                    beginStepPatch={selectedClip ? beginClipStepPatch : beginStepPatch}
                    chainEpoch={chainEpoch}
                  />

                  {/* Output Settings */}
                  <OutputSettingsPanel
                    videoInfo={videoInfo}
                    outputPath={outputPath}
                    outputFormat={outputFormat}
                    encoding={encoding}
                    processingFormat={processingFormat}
                    isProcessing={isProcessing}
                    benchmarkMode={benchmarkMode}
                    privacyMode={privacyMode}
                    onFormatChange={handleUpdateOutputFormat}
                    onSelectOutputFile={handleSelectOutputFileForView}
                    onEncodingChange={handleUpdateEncoding}
                    onProcessingFormatChange={handleUpdateProcessingFormat}
                    onBenchmarkModeChange={setBenchmarkMode}
                    onProfile={() => setShowProfile(true)}
                    profileDisabledReason={profileBlockedReason}
                    formatProblems={outputProblems}
                  />

                  <div id="audio-subtitles-panel">
                  <MediaTracksPanel
                    video={videoInfo}
                    encoding={encoding}
                    onChange={handleUpdateEncoding}
                    disabled={isProcessing}
                    outputFormat={outputFormat}
                    isBatch={queueStore.showQueue || queue.length > 0}
                    timeline={timelineActive}
                  />

                  </div>

                  {/* Video Info */}
                  <VideoInfoPanel
                    videoInfo={videoInfo}
                    showVideoInfo={showVideoInfo}
                    onToggle={handleToggleVideoInfo}
                  />



                </div>
        </div>
        </div>

        {/* The edit, under everything it is made from */}
        {tl.show && !queueStore.showQueue && (
          <TimelinePanel
            timeline={tl.timeline}
            selectedId={tl.selectedId}
            playhead={timelineActive ? playheadFrame ?? 0 : 0}
            disabled={isProcessing}
            privacyMode={privacyMode}
            canUndo={tl.canUndo}
            canRedo={tl.canRedo}
            tracks={timelineTracks}
            onTrackClick={(kind, index, name, rect) => setTrackPopover(current =>
              current?.kind === kind && current.index === index
                ? null
                : { kind, index, name, anchor: { left: rect.left, top: rect.top, bottom: rect.bottom } })}
            openTrack={trackPopover}
            leading={timelineTransport}
            trailing={timelineToggles}
            onSelect={tl.select}
            onChange={applyTimelineEdit}
            onSeek={handleTimelineSeek}
            onPeek={handleTimelinePeek}
            onUndo={tl.undo}
            onRedo={tl.redo}
            defaultFilters={filters}
            playheadWarning={Boolean(scopeMismatchInfo)}
            renderProgress={isProcessing && upscaleProgress ? {
              currentFrame: upscaleProgress.currentFrame,
              totalFrames: upscaleProgress.totalFrames,
              percentage: upscaleProgress.percentage,
              fps: upscaleProgress.fps,
            } : null}
          />
        )}
        {trackPopover && videoInfo && editorOpen && (
          <TrackPopover
            target={trackPopover}
            video={videoInfo}
            encoding={encoding}
            disabled={isProcessing}
            onChange={handleUpdateEncoding}
            onClose={closeTrackPopover}
            cut={timelineActive ? cutAudioFor(encoding, outputFormat) : null}
            onMore={() => {
              setTrackPopover(null);
              document.getElementById('audio-subtitles-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }}
          />
        )}

        {/* Engine build notice, then the one action bar */}
        <EngineBuildBanner engineBuild={engineBuild} />
        <ActionBar
          isProcessing={isProcessing}
          isStopping={isStopping}
          isStartDisabled={isStartDisabled}
          startDisabledReason={startBlockedByEditor
            ? 'Close the editor above the preview before processing'
            : outputProblems[0] ?? engineProblem ?? undefined}
          startBlockedNotice={engineProblem}
          upscaleProgress={upscaleProgress}
          isValidating={isValidating}
          validationStatus={validationStatus}
          validationError={validationError}
          validateWorkflow={validateWorkflow}
          cancelValidation={cancelValidation}
          isLaunchingPreviewer={isLaunchingPreviewer}
          chainPreviewOpen={chainPreview.isOpen}
          isOpeningChainPreview={isOpeningChainPreview}
          previewerStatus={previewerStatus}
          videoInfo={stageVideo}
          selectedModel={selectedModel}
          defaultBackend={defaultBackend}
          filters={filters}
          clipsHaveSteps={clipsHaveSteps}
          unfilteredClipCount={unfilteredClipCount}
          numStreams={numStreams}
          segment={stageSegment}
          benchmarkMode={benchmarkMode}
          showQueue={queueStore.showQueue}
          isQueueStarted={queueStore.isQueueStarted}
          isQueueStopping={queueStore.isQueueStopping}
          queue={queue}
          handleForceStop={handleForceStop}
          handleLaunchPreviewer={handleLaunchPreviewer}
          handleToggleChainPreview={handleToggleChainPreview}
          handleUpscale={handleStart}
          handleCancelUpscale={handleCancelUpscale}
          handleStartQueue={handleStartQueue}
          handleStopQueue={handleStopQueue}
          showConsole={showConsole}
          onToggleConsole={handleToggleConsole}
        />
      </div>

      {/* Modals */}
      {profilesModal && (
        <ProfilesModal
          profiles={profiles}
          activeId={activeProfile?.id ?? null}
          notice={settingsProfiles.notice}
          canApply={canApplyProfile}
          targetLabel={profileTargetLabel}
          startWithSave={profilesModal.startWithSave}
          onSaveCurrent={handleSaveProfile}
          onUpdateFromCurrent={handleUpdateProfile}
          onRename={settingsProfiles.renameProfile}
          onDelete={settingsProfiles.deleteProfile}
          onApply={handleApplyProfile}
          onExport={settingsProfiles.exportProfile}
          onImport={async () => { await settingsProfiles.importProfile(); }}
          onClose={() => closeModalWithFocusRestore(() => setProfilesModal(null))}
        />
      )}
      <ProfileModal
        show={showProfile}
        target={profileTarget}
        blockedReason={profileBlockedReason}
        onClose={() => closeModalWithFocusRestore(() => setShowProfile(false))}
        onLog={addConsoleLog}
      />
      <AppModals
        onModelsUpdated={async () => { await loadModels(); await loadUninitializedModels(); }}
        showImportModal={showImportModal}
        onCloseImportModal={() => closeModalWithFocusRestore(() => { buildForStepRef.current = null; setShowImportModal(false); })}
        isImporting={isImporting}
        importForm={importForm}
        setImportForm={setImportForm}
        handleSelectOnnxFile={handleSelectOnnxFile}
        handleImportModel={handleImportModel}
        handleCancelBuild={handleCancelBuild}
        handleModelTypeChange={handleModelTypeChange}
        handlePrecisionChange={handlePrecisionChange}
        handleTemporalFramesChange={handleTemporalFramesChange}
        handleSizeChoiceChange={handleSizeChoiceChange}
        handleCustomSizeChange={handleCustomSizeChange}
        importProgress={importProgress}
        modalMode={modalMode}
        defaultBackend={defaultBackend}
        showSettings={showSettings}
        onCloseSettings={() => closeModalWithFocusRestore(() => setShowSettings(false))}
        numStreams={numStreams}
        onUpdateNumStreams={updateNumStreams}
        onChangeBackend={handleChangeBackend}
        showBackendOverrides={showBackendOverrides}
        onToggleBackendOverrides={setShowBackendOverrides}
        videoCompareArgs={videoCompareArgs}
        onUpdateVideoCompareArgs={handleUpdateVideoCompareArgs}
        onResetVideoCompareArgs={handleResetVideoCompareArgs}
        defaultOutputFolder={defaultOutputFolder}
        onUpdateDefaultOutputFolder={handleUpdateDefaultOutputFolder}
        onResetDefaultOutputFolder={handleResetDefaultOutputFolder}
        descriptiveNamingEnabled={descriptiveNamingEnabled}
        onUpdateDescriptiveNamingEnabled={handleUpdateDescriptiveNamingEnabled}
        discordRichPresenceSettings={discordRichPresenceSettings}
        onUpdateDiscordRichPresenceSettings={updateDiscordRichPresenceSettings}
        mainColor={mainColor}
        onChangeMainColor={setMainColor}
        onResetMainColor={resetMainColor}
        accentColor={accentColor}
        onChangeAccentColor={setAccentColor}
        onResetAccentColor={resetAccentColor}
        onOpenUpdateReport={() => setShowUpdateReport(true)}
        showAbout={showAbout}
        onCloseAbout={() => closeModalWithFocusRestore(() => setShowAbout(false))}
        showPlugins={showPlugins}
        onClosePlugins={() => closeModalWithFocusRestore(() => setShowPlugins(false))}
        onInstallationComplete={loadTemplates}
        showUpdateModal={showUpdateModal}
        updateInfo={updateInfo}
        onCloseUpdateModal={() => closeModalWithFocusRestore(() => setShowUpdateModal(false))}
        showVsMlrtModal={showVsMlrtModal}
        vsMlrtVersionInfo={vsMlrtVersionInfo}
        onCloseVsMlrtModal={() => closeModalWithFocusRestore(() => setShowVsMlrtModal(false))}
        onEnginesCleared={async () => { await loadModels(); await loadUninitializedModels(); }}
        showUpdateReport={showUpdateReport}
        onCloseUpdateReport={() => closeModalWithFocusRestore(() => setShowUpdateReport(false))}
        importModalState={importModalState}
        closeImportModal={closeImportModal}
        confirmImportFilters={confirmImportFilters}
      />
    </div>
  );
}

export default App;
