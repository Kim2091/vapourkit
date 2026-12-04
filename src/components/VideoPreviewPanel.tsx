import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { Video, Loader2, XCircle, FolderOpen, GitCompare, Crop, X, Palette, AlertTriangle, Terminal } from 'lucide-react';
import { splitNotificationMessage } from '../utils/notifications';
import { PrivacyVeil } from './PrivacyVeil';
import { CropEditorOverlay } from './CropEditorOverlay';
import { ColorGradeOverlay, type CompareMode, type PickMode } from './ColorGradeOverlay';
import { GradeScopeColumn } from './GradeScopeColumn';
import { PreviewStepRail, type ViewerControls } from './PreviewStepRail';
import { GradeToolHint, useToolShortcuts, type ToolRailControls } from './GradeToolRail';
import { ChainPreviewCanvas } from './ChainPreviewCanvas';
import { sampleFrame, sampleBuffer } from '../utils/gradeRenderer';
import type { GradeValues } from '../utils/colorGrade';
import type { ChainPreviewFrame, ChainPreviewStep } from '../hooks/useChainPreview';
import type { Filter, FilterParameterValues } from '../electron.d';

/** The open preview session, as the panel needs to see it. */
export interface ChainPreview {
  steps: ChainPreviewStep[];
  selected: number;
  frame: ChainPreviewFrame | null;
  isRendering: boolean;
  isStale: boolean;
  /**
   * The one step the live grade belongs on: the output feeding the open grade
   * step. Selected elsewhere, the shader must stay out of the way, or an
   * upstream step would be shown wearing a grade that is not applied to it.
   */
  liveGradeStep: number | null;
  /** True while frames are streaming rather than being asked for one by one. */
  isPlaying: boolean;
  /** Where playing frames come from, bypassing React. */
  frameSource: {
    subscribe: (listener: (frame: ChainPreviewFrame) => void) => () => void;
  } | null;
  /** Another step's picture, pinned as the left of the split. */
  referenceFrame: ChainPreviewFrame | null;
  referenceLabel: string | null;
  /**
   * First step carrying a grade baked in at load. While the dock is open,
   * this step and everything after it show stale values, so they are offered
   * as unavailable rather than as truth.
   */
  bakedFromStep: number | null;
  onSelect: (index: number) => void;
  onReload: () => void;
}

/**
 * Everything the preview needs to show an open grade step.
 *
 * The tool state arrives rather than living here. It used to be panel-local,
 * because the buttons were in this panel's title bar; they are in the grading
 * dock now, and both surfaces have to agree about what is armed. What stays
 * here is the part only this panel can answer — whether the picture on screen
 * is one the tools can act on — which it reports back through
 * onAvailabilityChange.
 */
export interface GradePreview {
  values: GradeValues;
  mode: CompareMode;
  holdingBefore: boolean;
  stepLabel: string;
  /** Which picker is armed, if any. */
  pickMode: PickMode;
  showClipping: boolean;
  /** The view controls, handed to the step rail above the picture. */
  viewer: ViewerControls;
  /** The modal tools, handed to the rail beside it. */
  toolRail: ToolRailControls;
  /** A patch sampled from the picture entering this grade. */
  onPick?: (sample: [number, number, number]) => void;
  onAvailabilityChange?: (available: { canPick: boolean; canShowClipping: boolean }) => void;
}

interface VideoPreviewPanelProps {
  previewFrame: string | null;
  completedVideoPath: string | null;
  completedVideoBlobUrl: string | null;
  videoLoadError: boolean;
  isProcessing: boolean;
  segmentEnabled?: boolean;
  privacyMode: boolean;
  onCompareVideos: () => Promise<void>;
  onOpenOutputFolder: () => Promise<void>;
  onVideoError: () => void;
  /** The selected filter whose template requested an interactive preview editor. */
  activeFilterEditor?: Filter | null;
  onCloseFilterEditor?: () => void;
  onFilterParametersChange?: (filterId: string, parameters: FilterParameterValues) => void;
  /** Original video dimensions. The scrubber preview is downscaled for speed. */
  cropSourceSize?: { width: number; height: number } | null;
  /** Set when the active editor is a colour grade. */
  gradePreview?: GradePreview | null;
  /** Fires with a small RGB sample of the ungraded frame, for the scopes. */
  onFrameSampled?: (sample: Float32Array | null) => void;
  /** That same sample, back again, for the scope column beside the picture. */
  scopeSample?: Float32Array | null;
  /** Width for the scope column, or 0 when the pane is too narrow for one. */
  scopeColumnWidth?: number;
  /** Fires with the width the handle was dragged to. */
  onScopeColumnResize?: (width: number) => void;
  /** Double-clicking the handle gives the width back to the automatic rule. */
  onScopeColumnReset?: () => void;
  /** The grading panel's type base, shared with the dock. */
  gradeBasePx?: number;
  /** Set while a preview session is open, so the panel shows the chain. */
  chainPreview?: ChainPreview | null;
  /** Playhead is parked inside a timeline gap — show black & silent state with close action. */
  gapInfo?: { id: string; duration: string } | null;
  onCloseGap?: (id: string) => void;
  /** Playhead is on a different clip than the clip whose workflow is being edited. */
  scopeMismatch?: { viewingClip: number; editingClip: number; onJump: () => void } | null;
  /** Last chain preview error (e.g. invalid crop dimensions or VapourSynth step failure). */
  previewError?: string | null;
  onOpenConsole?: () => void;
}

/** The step rail takes these unconditionally; with no session there is
    nothing to select and nothing to reload. */
const noop = () => {};

export const VideoPreviewPanel = memo<VideoPreviewPanelProps>(({
  previewFrame,
  completedVideoPath,
  completedVideoBlobUrl,
  videoLoadError,
  isProcessing,
  segmentEnabled,
  privacyMode,
  onCompareVideos,
  onOpenOutputFolder,
  onVideoError,
  activeFilterEditor = null,
  onCloseFilterEditor,
  onFilterParametersChange,
  cropSourceSize,
  gradePreview = null,
  onFrameSampled,
  scopeSample = null,
  scopeColumnWidth = 0,
  onScopeColumnResize,
  onScopeColumnReset,
  gradeBasePx = 12,
  chainPreview = null,
  gapInfo = null,
  onCloseGap,
  scopeMismatch = null,
  previewError = null,
  onOpenConsole,
}: VideoPreviewPanelProps) => {
  const videoPlayerRef = useRef<HTMLVideoElement | null>(null);
  const bindVideoPlayer = useCallback((video: HTMLVideoElement | null) => {
    const previous = videoPlayerRef.current;
    if (previous && previous !== video) {
      previous.pause();
      previous.removeAttribute('src');
      previous.load();
    }
    videoPlayerRef.current = video;
  }, []);
  const previewImageRef = useRef<HTMLImageElement>(null);
  const [previewImageSize, setPreviewImageSize] = useState<{ width: number; height: number } | null>(null);
  const [resizingScopes, setResizingScopes] = useState(false);
  const [dismissedPreviewError, setDismissedPreviewError] = useState<string | null>(null);
  useEffect(() => {
    if (!previewError) setDismissedPreviewError(null);
  }, [previewError]);
  const showPreviewError = previewError ? previewError !== dismissedPreviewError : false;
  const parsedPreviewError = showPreviewError && previewError ? splitNotificationMessage(previewError) : null;
  const showClipping = gradePreview?.showClipping ?? false;
  const picking = gradePreview?.pickMode != null;
  useToolShortcuts(gradePreview?.toolRail ?? null);
  const cropEditor = activeFilterEditor?.editor?.type === 'crop' ? activeFilterEditor.editor : null;
  const scopeResizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { scopeResizeCleanupRef.current?.(); }, []);

  // Dragging left widens the column, so the delta is subtracted. The parent
  // owns the clamping: it is the one that knows the pane's width.
  const beginScopeResize = useCallback((event: React.MouseEvent) => {
    if (!onScopeColumnResize) return;
    event.preventDefault();
    scopeResizeCleanupRef.current?.();
    const startX = event.clientX;
    const startWidth = scopeColumnWidth;
    setResizingScopes(true);
    const onMove = (move: MouseEvent) => onScopeColumnResize(startWidth - (move.clientX - startX));
    const cleanup = () => {
      setResizingScopes(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      scopeResizeCleanupRef.current = null;
    };
    scopeResizeCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
    document.body.style.cursor = 'ew-resize';
    document.body.style.userSelect = 'none';
  }, [onScopeColumnResize, scopeColumnWidth]);

  // A data: URL can finish loading before this effect flushes, so clearing
  // unconditionally would discard a size onLoad had already recorded and
  // leave it null for good. Re-read the element instead of assuming.
  useEffect(() => {
    const image = previewImageRef.current;
    setPreviewImageSize(image?.complete && image.naturalWidth
      ? { width: image.naturalWidth, height: image.naturalHeight }
      : null);
  }, [previewFrame]);

  // The scopes grade a small sample of the frame rather than the frame itself,
  // so it is taken once here when the picture changes.
  const handleImageLoad = useCallback((image: HTMLImageElement) => {
    setPreviewImageSize({ width: image.naturalWidth, height: image.naturalHeight });
    if (!onFrameSampled) return;
    onFrameSampled(sampleFrame(image, image.naturalWidth, image.naturalHeight));
  }, [onFrameSampled]);

  // A session frame never becomes an <img>, so it is sampled from the buffer
  // instead. Same scopes, real pixels.
  const chainFrame = chainPreview?.frame ?? null;

  // The grade belongs on exactly one step: the one feeding it. Anywhere else
  // the picture is shown as it renders.
  const gradeIsLive = Boolean(
    gradePreview &&
    chainPreview &&
    chainPreview.liveGradeStep !== null &&
    chainPreview.selected === chainPreview.liveGradeStep,
  );

  // Clip marks are drawn by the shader, so they need a picture going through
  // it: any session frame, or the scrubber frame once a grade has put the
  // overlay over it. A bare <img> has nothing to stripe.
  const canShowClipping = Boolean(chainFrame || (previewFrame && gradePreview));

  // The picker solves this grade's lift from the picture entering it. In a
  // session that is only true on the step feeding the grade; outside one the
  // <img> is that picture by definition.
  // Not while playing: the picker samples React's frame, which during playback
  // is only whatever was last pushed through state for sizing — so it would
  // solve a lift from a frame that is no longer on screen.
  const canPickBlack = Boolean(
    gradePreview?.onPick
    && !chainPreview?.isPlaying
    && (chainFrame ? gradeIsLive : previewFrame),
  );

  // Reported up rather than acted on here: the buttons are in the dock, and it
  // is the dock that has to grey them out and App that has to disarm a picker
  // when the picture stops being one it can be used on.
  const onAvailabilityChange = gradePreview?.onAvailabilityChange;
  useEffect(() => {
    onAvailabilityChange?.({ canPick: canPickBlack, canShowClipping });
  }, [onAvailabilityChange, canPickBlack, canShowClipping]);

  useEffect(() => {
    if (!chainFrame || !onFrameSampled) return;
    onFrameSampled(sampleBuffer(chainFrame.pixels, chainFrame.width, chainFrame.height));
  }, [chainFrame, onFrameSampled]);

  return (
    <div className="flex-1 bg-ink-950 overflow-hidden flex flex-col min-h-0">
      <div className="flex-shrink-0 h-9 pr-3 border-b border-ink-800 flex items-stretch gap-2.5 bg-ink-850">
        <span className="w-[3px] bg-accent-500 flex-shrink-0" aria-hidden="true" />
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <span className="font-display text-[13px] font-semibold uppercase tracking-[0.14em] text-ink-100 whitespace-nowrap">Preview</span>
          {activeFilterEditor && cropEditor && (
            <span className="inline-flex items-center gap-1 h-5 px-1.5 rounded border border-accent-500/40 bg-accent-500/10 text-[10px] font-semibold uppercase tracking-[0.08em] text-accent-300 truncate">
              <Crop className="w-3 h-3 flex-shrink-0" />
              {cropEditor.label || 'Crop editor'}
            </span>
          )}
          {gradePreview && (
            <span className="inline-flex items-center gap-1 h-5 px-1.5 rounded border border-accent-500/40 bg-accent-500/10 text-[10px] font-semibold uppercase tracking-[0.08em] text-accent-300 truncate flex-shrink-0">
              <Palette className="w-3 h-3 flex-shrink-0" />
              Grade
            </span>
          )}
          {scopeMismatch && !isProcessing && (
            <span className="inline-flex items-center gap-1.5 h-5 px-2 rounded border border-warn-500/45 bg-warn-500/12 text-[11px] text-warn-300 truncate">
              <AlertTriangle className="w-3 h-3 flex-shrink-0 text-warn-400" />
              <span className="truncate">Viewing Clip {scopeMismatch.viewingClip} · Editing Clip {scopeMismatch.editingClip}</span>
              <button
                type="button"
                onClick={scopeMismatch.onJump}
                className="underline text-ink-100 hover:text-accent-300 font-medium flex-shrink-0 ml-0.5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent-500 rounded"
              >
                Jump
              </button>
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 self-center">
          {/* Compare and Open Folder buttons - Only visible after processing */}
          {completedVideoPath && (
            <>
              <button
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onCompareVideos();
                }}
                disabled={segmentEnabled}
                className={`h-[22px] px-2 rounded inline-flex items-center gap-1.5 text-[11px] font-medium border transition-colors ${
                  segmentEnabled 
                    ? 'text-ink-600 cursor-not-allowed bg-ink-850 border-ink-800' 
                    : 'bg-ink-850 border-ink-750 text-ink-400 hover:text-ink-200 hover:border-ink-700'
                }`}
                title={segmentEnabled ? "Compare not available for segment-processed videos" : "Compare input and output videos side-by-side"}
              >
                <GitCompare className="w-3.5 h-3.5" />
                <span>Compare</span>
              </button>
              <button
                onClick={onOpenOutputFolder}
                className="h-[22px] px-2 rounded inline-flex items-center gap-1.5 text-[11px] font-medium border bg-ink-850 border-ink-750 text-ink-400 hover:text-ink-200 hover:border-ink-700 transition-colors"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span>Open Folder</span>
              </button>
            </>
          )}
          {activeFilterEditor && (
            <button
              onClick={onCloseFilterEditor}
              className="h-[22px] px-2 rounded inline-flex items-center gap-1 text-[11px] font-semibold border border-accent-500 bg-accent-500 text-accent-ink hover:bg-accent-400 hover:border-accent-400 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-1 focus-visible:ring-offset-ink-850"
              title="Close visual filter editor"
            >
              <X className="w-3.5 h-3.5" />
              <span>Close editor</span>
            </button>
          )}
        </div>
      </div>
      {(chainPreview || gradePreview) && (
        <PreviewStepRail
          viewer={gradePreview?.viewer ?? null}
          steps={chainPreview?.steps ?? []}
          selected={chainPreview?.selected ?? -1}
          isRendering={chainPreview?.isRendering ?? false}
          isStale={chainPreview?.isStale ?? false}
          bakedFromStep={chainPreview?.bakedFromStep ?? null}
          frame={chainFrame}
          frameSize={chainFrame ? { width: chainFrame.width, height: chainFrame.height } : null}
          onSelect={chainPreview?.onSelect ?? noop}
          onReload={chainPreview?.onReload ?? noop}
        />
      )}
      {parsedPreviewError && (
        <div
          role="alert"
          className="px-3 py-1.5 bg-red-500/10 border-b border-red-500/25 flex items-center gap-2 text-xs text-red-200 flex-shrink-0"
        >
          <XCircle className="w-3.5 h-3.5 text-red-400 flex-shrink-0" />
          <span className="flex-1 min-w-0 truncate" title={parsedPreviewError.details ?? parsedPreviewError.summary}>
            {parsedPreviewError.summary}
          </span>
          {onOpenConsole && (
            <button
              type="button"
              onClick={onOpenConsole}
              className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-red-500/15 hover:bg-red-500/25 text-[11px] font-medium text-red-100 border border-red-500/30 transition-colors flex-shrink-0"
            >
              <Terminal className="w-3 h-3" />
              <span>Console</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setDismissedPreviewError(previewError)}
            className="p-0.5 rounded text-red-300/70 hover:text-red-100 transition-colors flex-shrink-0"
            aria-label="Dismiss preview error"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      <div className="flex-1 flex min-h-0 min-w-0">
      <div className="flex-1 flex flex-col min-h-0 min-w-0">
      <div className="relative flex-1 flex items-center justify-center p-3 min-h-0 min-w-0 overflow-auto">
        {chainFrame ? (
          <PrivacyVeil
            enabled={privacyMode}
            className="w-full h-full"
            label="Preview hidden — click to reveal"
          >
            <div className="relative w-full h-full flex items-center justify-center">
              {/* With a grade step open the session sits on the step below it,
                  so this texture is the picture entering the grade and the
                  shader can apply it live. No round trip, real pixels. */}
              <ChainPreviewCanvas
                frame={chainFrame}
                gradeValues={gradeIsLive ? gradePreview!.values : null}
                holdingBefore={gradeIsLive && gradePreview!.holdingBefore}
                mode={gradePreview?.mode}
                frameSource={chainPreview?.frameSource ?? null}
                // A frozen reference beside a moving picture is a comparison
                // of two different moments, so it sits out playback.
                referenceFrame={chainPreview?.isPlaying ? null : chainPreview?.referenceFrame ?? null}
                referenceLabel={chainPreview?.isPlaying ? null : chainPreview?.referenceLabel ?? null}
                showClipping={showClipping}
                picking={picking}
                onPick={(sample) => gradePreview?.onPick?.(sample)}
                stepLabel={gradePreview?.stepLabel}
              />
            </div>
          </PrivacyVeil>
        ) : previewFrame ? (
          <PrivacyVeil
            enabled={privacyMode}
            className="w-full h-full"
            label="Preview hidden — click to reveal"
          >
            <div className="relative w-full h-full flex items-center justify-center">
              <img
                ref={previewImageRef}
                src={previewFrame}
                alt="Preview"
                className="w-full h-full object-contain rounded-lg shadow-lg"
                draggable={false}
                onDragStart={(e) => e.preventDefault()}
                onLoad={(event) => handleImageLoad(event.currentTarget)}
              />
              {gradePreview && (
                <ColorGradeOverlay
                  imageRef={previewImageRef}
                  frameSize={previewImageSize}
                  values={gradePreview.values}
                  mode={gradePreview.mode}
                  holdingBefore={gradePreview.holdingBefore}
                  stepLabel={gradePreview.stepLabel}
                  showClipping={showClipping}
                  picking={picking}
                  onPick={(sample) => gradePreview.onPick?.(sample)}
                />
              )}
              {cropEditor && activeFilterEditor && (
                <CropEditorOverlay
                  editor={cropEditor}
                  parameters={activeFilterEditor.parameters}
                  sourceSize={cropSourceSize ?? previewImageSize}
                  disabled={isProcessing}
                  onCommit={(parameters) => onFilterParametersChange?.(activeFilterEditor.id, parameters)}
                  onClose={() => onCloseFilterEditor?.()}
                />
              )}
              {isProcessing && (
                <div className="absolute top-3 right-3 bg-ink-950/90 backdrop-blur-sm px-2.5 py-1.5 rounded-lg border border-accent-500/30">
                  <div className="flex items-center gap-2">
                    <Loader2 className="w-4 h-4 text-accent-500 animate-spin" />
                    <span className="text-xs">Processing...</span>
                  </div>
                </div>
              )}
            </div>
          </PrivacyVeil>
        ) : completedVideoPath ? (
          <PrivacyVeil
            enabled={privacyMode}
            className="w-full h-full"
            label="Output hidden — click to reveal"
          >
            <div className="w-full h-full flex flex-col items-center justify-center gap-3">
              {videoLoadError ? (
                <div className="text-center">
                  <XCircle className="w-14 h-14 text-bad-400 mx-auto mb-3 animate-pulse" />
                  <p className="text-ink-400 text-sm">Video format not supported in browser</p>
                  <p className="text-xs text-ink-500 mt-1.5">Use VLC or another player to view</p>
                </div>
              ) : completedVideoBlobUrl ? (
                // No completion badge under the player — an h-full video plus
                // anything else overflows the pane into a scrollbar. Completion
                // already shows via the header's Compare/Folder buttons.
                <video
                  ref={bindVideoPlayer}
                  src={completedVideoBlobUrl}
                  controls
                  className="w-full h-full rounded-lg object-contain shadow-lg"
                  onError={onVideoError}
                />
              ) : (
                <div className="text-center">
                  <Loader2 className="w-8 h-8 text-accent-500 animate-spin mx-auto mb-4" />
                  <p className="text-ink-400">Loading video...</p>
                </div>
              )}
            </div>
          </PrivacyVeil>
        ) : gapInfo && !isProcessing ? (
          <div className="w-full h-full max-w-[540px] max-h-[340px] rounded-lg bg-black border border-ink-800 flex flex-col items-center justify-center text-center p-6 gap-2">
            <span className="px-2.5 py-0.5 rounded bg-ink-900 border border-ink-750 text-ink-300 text-[11px] font-mono tabular-nums uppercase tracking-wider">
              Gap · {gapInfo.duration}
            </span>
            <p className="text-[13px] font-medium text-ink-200">Renders as black &amp; silent</p>
            <p className="text-[11.5px] text-ink-500 max-w-xs">
              Move the playhead onto a clip, or close this gap to ripple-join the surrounding clips.
            </p>
            {onCloseGap && (
              <button
                type="button"
                onClick={() => onCloseGap(gapInfo.id)}
                className="mt-1 h-7 px-3 rounded-md bg-ink-850 hover:bg-ink-800 border border-ink-700 text-ink-200 text-[12px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500"
              >
                Close gap (Delete)
              </button>
            )}
          </div>
        ) : (
          <div className="text-center text-ink-500 px-6 py-5 rounded-xl border border-dashed border-ink-800 bg-ink-900/50">
            <Video className="w-8 h-8 mx-auto mb-2.5 text-ink-600" />
            <p className="text-[12.5px] font-medium text-ink-300">Drop a video file to start</p>
            <p className="text-[11.5px] text-ink-500 mt-1">Or open a source file from the Source panel on the right</p>
          </div>
        )}
        {/* Floating armed-picker HUD over the bottom of the preview — zero vertical space stolen when idle */}
        {gradePreview && <GradeToolHint tools={gradePreview.toolRail} />}
      </div>
      </div>

      {/* Scopes, beside the picture rather than under it. A 16:9 picture is
          bound by the pane's height, so this column is drawn from width the
          picture could not have used anyway. */}
      {gradePreview && scopeColumnWidth > 0 && (
        <>
          <div
            onMouseDown={beginScopeResize}
            onDoubleClick={onScopeColumnReset}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize the scopes"
            title="Drag to resize the scopes — double-click to fit them to the spare width"
            className={`w-[5px] flex-shrink-0 cursor-ew-resize relative transition-colors ${
              resizingScopes ? 'bg-accent-500/30' : 'hover:bg-accent-500/20'
            }`}
          >
            <span className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-ink-800" aria-hidden="true" />
          </div>
          <GradeScopeColumn
            sample={scopeSample}
            values={gradePreview.values}
            width={scopeColumnWidth}
            basePx={gradeBasePx}
          />
        </>
      )}
      </div>
    </div>
  );
});
