import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import type { BackendId, ColorimetrySettings, VideoInfo, UpscaleProgress, Filter, SegmentSelection } from '../electron.d';
import { getBackendDescriptor } from '../utils/backends';
import { getErrorMessage } from '../types/errors';
import { notify } from '../utils/notifications';
import { warnApi3Plugins } from '../utils/api3Warning';
import { ask } from '../utils/dialogs';
import { outputPathFor, withExtension } from '../utils/queueOutputPath';
import type { TimelinePlan } from '../../electron/ipc/types';

interface UseVideoProcessingProps {
  outputFormat: string;
  onLog: (message: string) => void;
  descriptiveNamingEnabled: boolean;
  defaultOutputFolder: string | null;
  filters: Filter[];
  colorimetry: ColorimetrySettings;
  segment: SegmentSelection;
  /** Resolves once the settings edited so far are in app-config.json, which the render reads. */
  whenConfigSaved: () => Promise<void>;
  previewEnabled?: boolean;
}

export function useVideoProcessing({
  outputFormat,
  onLog,
  descriptiveNamingEnabled,
  defaultOutputFolder,
  filters,
  colorimetry,
  segment,
  whenConfigSaved,
  previewEnabled = true,
}: UseVideoProcessingProps) {
  const [videoInfo, setVideoInfo] = useState<VideoInfo | null>(null);
  // A path the user chose. Without one the output is named from the video and
  // the chain, and follows them as they change.
  const [outputPathOverride, setOutputPathOverride] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [upscaleProgress, setUpscaleProgress] = useState<UpscaleProgress | null>(null);
  const [previewFrame, setPreviewFrame] = useState<string | null>(null);
  const [completedVideoPath, setCompletedVideoPath] = useState<string | null>(null);
  const [completedVideoBlobUrl, setCompletedVideoBlobUrl] = useState<string | null>(null);
  const [videoLoadError, setVideoLoadError] = useState(false);
  const [indexingProgress, setIndexingProgress] = useState<number | null>(null);

  const outputPath = useMemo(() => {
    if (!videoInfo) return '';
    if (outputPathOverride) return withExtension(outputPathOverride, outputFormat);
    return outputPathFor(
      videoInfo,
      { colorimetry, filters, segment, outputFormat },
      { defaultOutputFolder, descriptive: descriptiveNamingEnabled },
    );
  }, [videoInfo, outputPathOverride, outputFormat, colorimetry, filters, segment, defaultOutputFolder, descriptiveNamingEnabled]);

  const previewEnabledRef = useRef(previewEnabled);
  previewEnabledRef.current = previewEnabled;

  // Refs to avoid re-subscribing to the progress listener when these values change
  const isProcessingRef = useRef(isProcessing);
  // Set by Stop and Force stop until the next render starts. The main
  // process's "Stopping processing..." message can arrive after the stop has
  // already finished; without this it put the bar back on "Stopping" for good.
  const stopRequestedRef = useRef(false);
  const benchmarkModeRef = useRef(false);
  // The file the running render writes, fixed when it starts.
  const renderOutputRef = useRef<string | null>(null);
  const renderRequestRef = useRef(0);
  // Guard so a failure reported over both the progress channel and the
  // startUpscale return/reject path only pops one toast per run.
  const errorNotifiedForRunRef = useRef(false);
  const partialLoadTimerRef = useRef<number | null>(null);
  const clearPartialLoadTimer = useCallback(() => {
    if (partialLoadTimerRef.current !== null) {
      window.clearTimeout(partialLoadTimerRef.current);
      partialLoadTimerRef.current = null;
    }
  }, []);
  useEffect(() => clearPartialLoadTimer, [clearPartialLoadTimer]);

  // Keep refs in sync
  useEffect(() => {
    isProcessingRef.current = isProcessing;
  }, [isProcessing]);

  // Subscribe to BestSource indexing progress events from the backend
  useEffect(() => {
    const unsubscribe = window.electronAPI.onVideoIndexProgress((progress) => {
      if (progress.complete) {
        setIndexingProgress(null);
      } else {
        setIndexingProgress(progress.percentage);
      }
    });
    return unsubscribe;
  }, []);

  // Load completed video as blob URL
  const loadCompletedVideo = useCallback(async (videoPath: string): Promise<void> => {
    try {
      onLog('Loading completed video for playback...');

      // Reset state first to force the video element to reload
      setCompletedVideoBlobUrl(null);
      setVideoLoadError(false);
      setPreviewFrame(null); // Clear preview frame so video player shows instead

      // Use custom protocol to stream video directly from disk
      // This avoids loading the entire file into memory and bypasses size limits
      // Add timestamp to bust cache and ensure new video loads
      // The whole path is one encoded segment; electron/videoProtocol.ts
      // (videoUrlFor) defines this shape and decodes it.
      const videoUrl = `video://file/${encodeURIComponent(videoPath)}?t=${Date.now()}`;

      // Small delay to ensure React processes the null state first
      await new Promise(resolve => setTimeout(resolve, 50));

      setCompletedVideoBlobUrl(videoUrl);

      onLog('Video loaded successfully');
    } catch (error) {
      onLog(`Error loading video: ${getErrorMessage(error)}`);
      setVideoLoadError(true);
    }
  }, [onLog]);

  // Ref for loadCompletedVideo to avoid re-subscription
  const loadCompletedVideoRef = useRef(loadCompletedVideo);
  useEffect(() => {
    loadCompletedVideoRef.current = loadCompletedVideo;
  }, [loadCompletedVideo]);

  // Pending preview frame ref for requestAnimationFrame batching
  const pendingPreviewFrameRef = useRef<string | null>(null);
  const rafIdRef = useRef<number | null>(null);

  // Upscale progress listener - subscribe once and use refs to access current values
  useEffect(() => {
    const unsubscribe = window.electronAPI.onUpscaleProgress((progress: UpscaleProgress) => {
      if (progress.type === 'warning') {
        warnApi3Plugins(progress.api3Plugins);
        return;
      }
      if (progress.type === 'preview-frame' && !previewEnabledRef.current) return;
      if (progress.type === 'preview-frame' && progress.previewFrame) {
        // Store the pending frame and schedule update via requestAnimationFrame
        // This decouples the IPC handler from the React render cycle,
        // preventing GUI lag during video processing
        pendingPreviewFrameRef.current = `data:image/jpeg;base64,${progress.previewFrame}`;

        if (rafIdRef.current === null) {
          rafIdRef.current = requestAnimationFrame(() => {
            if (previewEnabledRef.current && pendingPreviewFrameRef.current) {
              setPreviewFrame(pendingPreviewFrameRef.current);
              pendingPreviewFrameRef.current = null;
            }
            rafIdRef.current = null;
          });
        }
      } else {
        if (progress.isStopping && stopRequestedRef.current) return;
        setUpscaleProgress(progress);
        onLog(`[Upscale] ${progress.message}`);

        // Update stopping state based on progress
        // Only set isStopping to true if we're still processing (avoid race condition with cancel)
        if (progress.isStopping && isProcessingRef.current) {
          setIsStopping(true);
        }

        if (progress.type === 'complete') {
          // Always reset stopping state when processing completes
          setIsStopping(false);

          // Cancel any pending preview frame updates
          if (rafIdRef.current !== null) {
            cancelAnimationFrame(rafIdRef.current);
            rafIdRef.current = null;
          }
          pendingPreviewFrameRef.current = null;

          // Only auto-load video if we're in a real processing session.
          if (isProcessingRef.current) {
            setIsProcessing(false);
            setPreviewFrame(null);
            // In benchmark mode there's no output file to load
            const written = renderOutputRef.current;
            if (!benchmarkModeRef.current && written) {
              setCompletedVideoPath(written);
              loadCompletedVideoRef.current(written);
            }
            renderOutputRef.current = null;
            benchmarkModeRef.current = false;
          }
        } else if (progress.type === 'error') {
          renderOutputRef.current = null;
          setIsProcessing(false);
          setIsStopping(false);
          // The status chip is a progress readout, not an error log: leaving
          // the message there strands a failure in a one-line truncated pill
          // that nothing ever clears. The toast is what carries it.
          setUpscaleProgress(null);
          errorNotifiedForRunRef.current = true;
          notify.error('Processing failed', progress.message);
        }
      }
    });

    // Cleanup RAF on unmount
    return () => {
      unsubscribe();
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [onLog]); // Only re-subscribe if onLog changes (which it shouldn't)

  /** Load a video into the window, its output named automatically. Resolves to the video's info. */
  const loadVideoInfo = useCallback(async (filePath: string): Promise<VideoInfo> => {
    clearPartialLoadTimer();
    onLog(`Selected video: ${filePath}`);
    setIndexingProgress(0);
    let info: VideoInfo;
    try {
      info = await window.electronAPI.getVideoInfo(filePath);
    } catch (error) {
      setIndexingProgress(null);
      throw error;
    }

    setVideoInfo(info);
    setOutputPathOverride(null);
    onLog(`Video info: ${info.resolution || 'unknown'} @ ${info.fps || 'unknown'} FPS`);

    setPreviewFrame(null);
    setCompletedVideoPath(null);
    setCompletedVideoBlobUrl(null);
    setVideoLoadError(false);
    return info;
  }, [onLog]);

  const handleSelectOutputFile = async (): Promise<void> => {
    if (!videoInfo) return;

    try {
      const defaultPath = outputPath || (videoInfo.name.replace(/\.[^/.]+$/, '') + '_processed.' + outputFormat);
      const selected = await window.electronAPI.selectOutputFile(defaultPath);
      if (selected) {
        setOutputPathOverride(selected);
        onLog(`Output path: ${selected}`);
      }
    } catch (error) {
      onLog(`Error: ${getErrorMessage(error)}`);
    }
  };

  const handleUpscale = async (
    selectedModel: string,
    defaultBackend: BackendId,
    filters: Filter[],
    numStreams: number = 1,
    segment?: SegmentSelection,
    benchmarkMode: boolean = false,
    /** An edited timeline to render in place of the loaded video, which then only names the output. */
    timeline?: TimelinePlan | null,
  ): Promise<void> => {
    if (!videoInfo) return;
    if (!benchmarkMode && !outputPath) return;


    if (!benchmarkMode) {
      try {
        const fileExists = await window.electronAPI.fileExists(outputPath);
        if (fileExists) {
          const shouldOverwrite = await ask({
            title: 'Overwrite output',
            message: `The file "${outputPath}" already exists.\n\nOverwrite it?`,
            confirmLabel: 'Overwrite',
            tone: 'danger',
          });
          if (!shouldOverwrite) {
            onLog('Processing canceled - output file already exists');
            return;
          }
          onLog('Warning: Overwriting existing file');
        }
      } catch (error) {
        onLog(`Warning: Could not check if output file exists: ${getErrorMessage(error)}`);
      }
    }

    benchmarkModeRef.current = benchmarkMode;
    clearPartialLoadTimer();
    const request = ++renderRequestRef.current;
    errorNotifiedForRunRef.current = false;
    renderOutputRef.current = benchmarkMode ? null : outputPath;
    stopRequestedRef.current = false;
    setIsProcessing(true);
    setIsStopping(false);
    setUpscaleProgress(null);
    setPreviewFrame(null);
    setCompletedVideoPath(null);
    setCompletedVideoBlobUrl(null);
    setVideoLoadError(false);
    onLog(benchmarkMode ? '=== Starting benchmark ===' : '=== Starting upscale process ===');
    const backend = getBackendDescriptor(defaultBackend);
    onLog(`Default backend: ${backend.label}`);
    onLog(`num_streams: ${numStreams}`);
    if (benchmarkMode) {
      onLog('Benchmark mode: output will be discarded');
    }
    const timelineSource = timeline?.items.find(item => item.path !== null)?.path;
    if (timeline) {
      onLog(`Timeline: ${timeline.items.filter(item => item.path !== null).length} clip(s), ${timeline.items.reduce((sum, item) => sum + item.length, 0)} frames`);
    } else if (segment?.enabled) {
      onLog(`Segment: frames ${segment.startFrame} to ${segment.endFrame === -1 ? 'end' : segment.endFrame}`);
    }

    try {
      await whenConfigSaved();
      if (request !== renderRequestRef.current) return;
      const result = await window.electronAPI.startUpscale(
        timelineSource ?? videoInfo.path,
        selectedModel,
        outputPath || 'benchmark',
        defaultBackend,
        true,
        filters,
        0,
        numStreams,
        timeline ? undefined : segment,
        benchmarkMode,
        timeline ?? undefined,
      );
      if (request !== renderRequestRef.current) return;
      if (!result.success) {
        const isCanceled = result.error === 'Canceled';
        onLog(isCanceled ? 'Processing cancelled' : `Error: ${result.error}`);
        renderOutputRef.current = null;
        setIsProcessing(false);
        setIsStopping(false);
        setUpscaleProgress(null);
        if (!isCanceled && !errorNotifiedForRunRef.current) {
          errorNotifiedForRunRef.current = true;
          notify.error('Processing failed', result.error || 'An unknown error occurred during processing.');
        }
      }
    } catch (error) {
      if (request !== renderRequestRef.current) return;
      const message = getErrorMessage(error);
      onLog(`Error: ${message}`);
      renderOutputRef.current = null;
      setIsProcessing(false);
      setIsStopping(false);
      setUpscaleProgress(null);
      if (!errorNotifiedForRunRef.current) {
        errorNotifiedForRunRef.current = true;
        notify.error('Processing failed', message);
      }
    }
  };

  const handleCancelUpscale = async (): Promise<void> => {
    renderRequestRef.current++;
    onLog('Canceling upscale...');
    stopRequestedRef.current = true;
    setIsStopping(true);
    await window.electronAPI.cancelUpscale();
    setIsProcessing(false);
    setIsStopping(false);
    setUpscaleProgress(null);
    setPreviewFrame(null);
    setCompletedVideoBlobUrl(null);

    // Only a render started here has a partial file worth showing; a queue
    // item's belongs to the queue, not to the video in the window.
    const cancelRequest = renderRequestRef.current;
    clearPartialLoadTimer();
    const partial = renderOutputRef.current;
    renderOutputRef.current = null;
    if (partial) {
      partialLoadTimerRef.current = window.setTimeout(async () => {
        partialLoadTimerRef.current = null;
        if (renderRequestRef.current !== cancelRequest) return;
        try {
          onLog('Checking for partial output file...');
          const exists = await window.electronAPI.fileExists(partial);
          if (!exists || renderRequestRef.current !== cancelRequest) return;
          await loadCompletedVideo(partial);
          if (renderRequestRef.current !== cancelRequest) return;
          setCompletedVideoPath(partial);
          onLog('Partial output file loaded successfully');
        } catch (error) {
          onLog('No partial output file found or unable to load');
        }
      }, 1000);
    }
  };

  const handleForceStop = async (): Promise<void> => {
    renderRequestRef.current++;
    onLog('Force stopping upscale process...');
    stopRequestedRef.current = true;
    setIsStopping(true);
    await window.electronAPI.killUpscale();
    renderOutputRef.current = null;
    setIsProcessing(false);
    setIsStopping(false);
    setUpscaleProgress(null);
    setPreviewFrame(null);
    onLog('Upscale process force stopped');
  };

  const handleOpenOutputFolder = async (): Promise<void> => {
    if (completedVideoPath) {
      try {
        onLog(`Opening folder for: ${completedVideoPath}`);
        await window.electronAPI.openOutputFolder(completedVideoPath);
      } catch (error) {
        onLog(`Error opening folder: ${getErrorMessage(error)}`);
      }
    }
  };

  const handleCompareVideos = async (): Promise<void> => {
    if (videoInfo && completedVideoPath) {
      try {
        onLog('Launching video comparison tool...');
        const result = await window.electronAPI.compareVideos(videoInfo.path, completedVideoPath);
        if (result.success) {
          onLog('Video comparison tool launched successfully');
        } else {
          onLog(`Error: ${result.error}`);
          notify.error('Comparison Tool Error', `Failed to launch comparison tool: ${result.error}`);
        }
      } catch (error) {
        onLog(`Error launching comparison tool: ${getErrorMessage(error)}`);
        notify.error('Comparison Tool Error', getErrorMessage(error));
      }
    }
  };

  const handleVideoError = (): void => {
    onLog('Video failed to load - incompatible format');
    setVideoLoadError(true);
  };

  // Set a preview frame image directly (used by segment selector)
  const updatePreviewFrame = useCallback((frame: string | null) => {
    setPreviewFrame(frame);
  }, []);

  return {
    videoInfo,
    setVideoInfo,
    outputPath,
    outputPathOverride,
    setOutputPathOverride,
    isProcessing,
    isStopping,
    upscaleProgress,
    previewFrame,
    completedVideoPath,
    completedVideoBlobUrl,
    videoLoadError,
    indexingProgress,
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
  };
}
