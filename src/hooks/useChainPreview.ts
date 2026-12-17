// src/hooks/useChainPreview.ts — the in-app preview of the filter chain.
//
// Holds one warm VapourSynth session while the preview is open. The session
// exposes the chain as numbered outputs — 0 is the untouched source, then one
// per enabled filter — so selecting a step is choosing an output rather than
// re-running anything, and VapourSynth shares the upstream work between them.
//
// Labels come from the filter list here rather than from the script. The app
// built the chain, so it already knows what each step is called.

import {
  isMainChainStep, layoutChains, SIDE_CHAIN_OUTPUT_BASE, GRADE_INPUT_OUTPUT_BASE, sideChainLabel, sideChainLetter, sideChainRuns,
} from '../../electron/chainGraph';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BackendId,
  Filter,
  PreviewLevels,
  PreviewOutput,
  PreviewSourceProps,
  PreviewStreamMessage,
  SegmentSelection,
  VideoInfo,
} from '../electron.d';
import type { TimelinePlan } from '../../electron/ipc/types';
import { toOutputFrame, toSourceFrame, outputFps } from '../utils/previewFrameMap';
import { previewPorts } from '../utils/previewPort';
import { warnApi3Plugins } from '../utils/api3Warning';
import { PlaybackPacer, type PlaybackStats } from '../utils/previewPlayback';
import { canOpenAhead } from '../utils/previewAhead';
import { scrubPictureFrame } from '../utils/scrubPictures';
import { SCRUB_QUIET_MS } from '../utils/sourceFrameLoader';

/** What the session was doing when it failed. */
export type ChainPreviewErrorPhase = 'open' | 'render' | 'select';

export interface ChainPreviewPlayback {
  isPlaying: boolean;
  /** The rate the selected step should run at. */
  targetFps: number;
  /** What the chain actually managed, once it has shown a few frames. */
  achievedFps: number | null;
  /** Sustained under target: the chain is the limit, not the clock. */
  behind: boolean;
  /** Run the clip — or the segment, when one is set — round again at the end. */
  loop: boolean;
  setLoop: (loop: boolean) => void;
  play: () => void;
  pause: () => Promise<void>;
  toggle: () => void;
  /**
   * Playing frames go straight to the canvas, not through React state.
   *
   * At 60 frames a second a setState per frame would re-render the whole app
   * tree sixty times a second to change one texture. The canvas subscribes
   * here and uploads; React hears about the playhead a few times a second
   * instead.
   */
  subscribe: (listener: (frame: ChainPreviewFrame) => void) => () => void;
  /** Where the picture on screen is, in source frames (fractional when a step changes the rate). */
  position: () => number;
}

export interface ChainPreviewStep extends PreviewOutput {
  /** What to call this step in the rail. */
  label: string;
}

/** A delivered frame, with the stream id the pacer routes on. */
interface PacedChainFrame extends ChainPreviewFrame {
  stream: number;
}

export interface ChainPreviewFrame {
  pixels: Uint8Array;
  width: number;
  height: number;
  n: number;
  output: number;
  /** Where the picture sits, per channel and in luma, in 8-bit code values. */
  levels: PreviewLevels | null;
  /** How the clip feeding this step is tagged. */
  source: PreviewSourceProps | null;
}

interface UseChainPreviewOptions {
  videoInfo: VideoInfo | null;
  filters: Filter[];
  selectedModel: string | null;
  defaultBackend: BackendId;
  numStreams: number;
  segment: SegmentSelection;
  /**
   * The edited timeline the chain runs on in place of the one video, when the
   * window is showing one. videoInfo then describes the timeline, and frame
   * numbers are the timeline's.
   */
  timeline?: TimelinePlan | null;
  /** Width to render at. The session downscales; it never upscales. */
  previewWidth: number;
  /**
   * The filter whose values are being dragged right now, if any.
   *
   * Its parameters are left out of the chain key. A grade is applied to the
   * picture by the shader while the session sits on the step below it, so the
   * frames the session is serving do not depend on those values — and treating
   * every trackball delta as a chain change would make grading a reload loop.
   * The moment the editor closes it rejoins the key, so a changed grade does
   * ask for the reload that makes it real.
   */
  liveParameterFilterId?: string | null;
  /**
   * Open the session in the background while the preview is closed, so Play
   * and the first frame do not wait for it (previewAhead.ts says for which
   * chains). Off while a render runs.
   */
  openAhead?: boolean;
  /**
   * `phase` is what the failure was in the middle of. Opening is the one the
   * user is waiting on with nothing on screen yet, so it is the one that has
   * earned an interruption; a frame that fails mid-session already has the
   * rail and the stale picture to say so.
   */
  onError?: (message: string, phase: ChainPreviewErrorPhase) => void;
  /**
   * Where the picture on screen sits, in source frames. Called while playing
   * at a few times a second rather than per frame — it drives the scrubber
   * marker, and React does not need to hear about all sixty.
   */
  onPlayhead?: (sourceFrame: number) => void;
  /**
   * Where the window's playhead is. A session opens there: scrubbing while
   * the preview is closed moves only the window's playhead, and the session
   * used to open (and play) from wherever it was last.
   */
  playheadFrame?: number | null;
}

/** One frame number, as the two steps of a pair render it. */
export interface StepSample {
  n: number;
  /** The step being corrected. */
  from: ChainPreviewFrame;
  /** The step being matched to. */
  to: ChainPreviewFrame;
}

export interface UseChainPreviewResult {
  isOpen: boolean;
  isOpening: boolean;
  isRendering: boolean;
  /** True when the chain changed under an open session, so it must reload. */
  isStale: boolean;
  steps: ChainPreviewStep[];
  /** Grade-input outputs the session has (GRADE_INPUT_OUTPUT_BASE), never tabs. */
  gradeInputs: ReadonlySet<number>;
  selected: number;
  frame: ChainPreviewFrame | null;
  /**
   * The output pinned as the "before" side of a split, or null for the
   * selected step's own picture — which is the classic before/after.
   *
   * Pinning another step turns the comparison from "what did this grade do"
   * into "does this match that", which is the one you want when you are
   * grading a step to sit alongside the source rather than to look good on
   * its own.
   */
  reference: number | null;
  /** That step's frame, at the same frame number. */
  referenceFrame: ChainPreviewFrame | null;
  setReference: (index: number | null) => void;
  /**
   * The same frames as two steps render them, for measuring the colour
   * between them.
   *
   * Both sides come back at the same requested width, which is what makes the
   * pixels comparable at all: the session downscales every output to it, so a
   * 2x model's picture and the source arrive on the same grid and pixel n is
   * the same part of the picture in both. Rejects rather than guesses if the
   * two are shaped differently, which is what a crop between them looks like.
   */
  samplePair: (correctedIndex: number, targetIndex: number, frameNumbers: number[]) => Promise<StepSample[]>;
  error: string | null;
  open: () => Promise<void>;
  /** Stops an open in flight. Safe to call when nothing is opening. */
  cancel: () => Promise<void>;
  close: () => Promise<void>;
  select: (index: number) => void;
  seek: (n: number) => void;
  playback: ChainPreviewPlayback;
}

/**
 * Frames the server may send before it waits to be told they were used.
 *
 * This paces emission, not rendering: the server's ring refills the moment a
 * frame leaves it, so the chain runs at full width from the first frame
 * whatever this is. What the window buys is slack against jitter — each
 * credit is a renderer-to-main-to-python round trip, and at 59.94 one is owed
 * every 16.7 ms. Eight is enough to ride out a slow round trip without making
 * a seek throw away much work.
 */
const PLAY_CREDITS = 8;

/** How often the playhead reaches React while playing. */
const PLAYHEAD_REPORT_MS = 66;

/** Cache key for a reference picture: which output, and which frame of it. */
const referenceKey = (output: number, n: number) => `${output}:${n}`;

/** The basename of a model path, without its extension. */
function modelLabel(modelPath: string): string {
  const base = modelPath.split(/[\\/]/).pop() ?? modelPath;
  return base.replace(/\.(onnx|engine)$/i, '');
}

/**
 * What one step is called, wherever it sits.
 *
 * Split out of stepLabels because a step can need naming while it is disabled
 * — a reference pointed at a step that has since been turned off has to say
 * which step that was — and stepLabels only indexes the enabled ones.
 */
export function stepLabel(filter: Filter): string {
  if (filter.filterType === 'videoSource') {
    return filter.sourcePath ? filter.sourcePath.split(/[\/]/).pop() || filter.sourcePath : 'Load Video';
  }
  return filter.filterType === 'aiModel' && filter.modelPath
    ? modelLabel(filter.modelPath)
    : filter.preset || 'Custom filter';
}

/**
 * Names the steps the generator will emit, in the same order it emits them:
 * output 0 is the source, then one per enabled filter by ascending order.
 *
 * Exported because the numbering is not the preview's private business: a
 * Load LUT names the Create LUT it puts back by the step that marker sits
 * before, and it has to be able to do that with no session open — the labels
 * have to agree either way.
 */
export function stepLabels(filters: Filter[]): string[] {
  const enabled = filters.filter(f => f.enabled && isMainChainStep(f)).sort((a, b) => a.order - b.order);
  return ['Source', ...enabled.map(stepLabel)];
}

/**
 * The tab label for any preview output, side chains included. A side chain
 * hands the preview one output, its last picture, from SIDE_CHAIN_OUTPUT_BASE
 * up in the order the chains run (see the generator).
 */
export function outputLabel(filters: Filter[], labels: string[], index: number): string {
  if (index < SIDE_CHAIN_OUTPUT_BASE) return labels[index] ?? `Step ${index}`;
  const { side } = layoutChains(filters);
  const running = side.filter(sideChainRuns);
  const chain = running[index - SIDE_CHAIN_OUTPUT_BASE];
  if (!chain) return `Side chain ${index - SIDE_CHAIN_OUTPUT_BASE + 1}`;
  return `${sideChainLetter(side.indexOf(chain))}. ${sideChainLabel(chain)}`;
}

/**
 * Everything that changes which pixels a step produces. When this changes, the
 * open session is describing a chain that no longer exists — and worse, the
 * output indices may have moved, so step 3's picture could appear under step
 * 4's label. vs-view answers the same problem with Ctrl+R; so does this.
 */
function chainKey(options: UseChainPreviewOptions, liveParameters: string | null): string {
  const enabled = options.filters
    .filter(f => f.enabled)
    .sort((a, b) => a.order - b.order)
    .map(f => ({
      t: f.filterType,
      // Where a step runs and what a Load Video opens change the pixels as
      // surely as its code does.
      ch: f.chain,
      src: f.sourcePath,
      p: f.preset,
      c: f.code,
      m: f.modelPath,
      b: f.backend,
      s: f.numStreams,
      // The open editor contributes the values it had when it opened, frozen,
      // so dragging does not move the key — and neither does opening, which
      // would otherwise retire a session the instant a saved grade was
      // opened for editing.
      v: f.id === options.liveParameterFilterId && liveParameters !== null
        ? liveParameters
        : JSON.stringify(f.parameters ?? null),
    }));

  return JSON.stringify({
    video: options.videoInfo?.path,
    model: options.selectedModel,
    backend: options.defaultBackend,
    streams: options.numStreams,
    segment: options.segment,
    // An edit changes which frames there are, like a segment does.
    timeline: options.timeline ?? undefined,
    filters: enabled,
  });
}

export function useChainPreview(options: UseChainPreviewOptions): UseChainPreviewResult {
  const { videoInfo, filters, previewWidth, onError, onPlayhead } = options;

  const [isOpen, setIsOpen] = useState(false);
  const [isOpening, setIsOpening] = useState(false);
  const [isRendering, setIsRendering] = useState(false);
  const [isStale, setIsStale] = useState(false);
  const [outputs, setOutputs] = useState<PreviewOutput[]>([]);
  /**
   * Read by the fetch callbacks, which need the clip lengths to turn a
   * timeline position into a frame of the output they are asking for.
   */
  const outputsRef = useRef<PreviewOutput[]>([]);
  outputsRef.current = outputs;
  /**
   * The segment the open script was generated with. It trims at the head of
   * the chain, so output 0 starts at its in point while the scrubber keeps
   * counting from the start of the file.
   */
  const openSegment = useRef<SegmentSelection | null>(null);
  const [selected, setSelected] = useState(0);
  /** For callbacks that must not be rebuilt every time the step changes. */
  const selectedRef = useRef(0);
  selectedRef.current = selected;
  /** Which output index the backend preview server currently has selected. */
  const serverSelectedRef = useRef<number | null>(null);
  const isStaleRef = useRef(false);
  isStaleRef.current = isStale;
  const [frame, setFrame] = useState<ChainPreviewFrame | null>(null);
  const [reference, setReferenceState] = useState<number | null>(null);
  const [referenceFrame, setReferenceFrame] = useState<ChainPreviewFrame | null>(null);
  /** Read inside pump, which must not be rebuilt on every reference change. */
  const referenceRef = useRef<number | null>(null);
  referenceRef.current = reference;
  /** What referenceFrame currently holds, so a re-seek is not a re-fetch. */
  const referenceHeld = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // One request in flight, one pending, newest wins. A seek fires far faster
  // than a chain renders, and the last one asked for is the only one worth
  // painting.
  const inFlight = useRef(false);
  const queued = useRef<{ n: number; index: number; seq: number } | null>(null);
  /**
   * Requests are numbered so a picture never replaces a newer one: a drag
   * paints cached pictures straight away (scrubPictures.ts) while an exact
   * frame asked for earlier may still be rendering.
   */
  const requestSeq = useRef(0);
  const paintedSeq = useRef(0);
  const lastRequestAt = useRef(0);
  /** Source-space frame, the same space the scrubber and the segment use. */
  const playhead = useRef(0);

  // -- playback ----------------------------------------------------------
  const [isPlaying, setIsPlaying] = useState(false);
  /**
   * Authoritative, and deliberately not synced from the state at render time.
   * Callers read this to decide what to do *next* — frame-stepping pauses and
   * then seeks in the same tick, and a ref that waits for a render would have
   * the seek restart the stream it just stopped.
   */
  const isPlayingRef = useRef(false);
  const setPlaying = useCallback((playing: boolean) => {
    isPlayingRef.current = playing;
    setIsPlaying(playing);
  }, []);
  const [stats, setStats] = useState<PlaybackStats | null>(null);
  const [loop, setLoopState] = useState(false);
  const loopRef = useRef(false);
  const setLoop = useCallback((next: boolean) => {
    loopRef.current = next;
    setLoopState(next);
  }, []);

  const portRef = useRef<MessagePort | null>(null);
  const pacerRef = useRef<PlaybackPacer<PacedChainFrame> | null>(null);
  const streamId = useRef(0);
  /**
   * Where playback has reached, in source space and unrounded.
   *
   * Kept as a float because a step can have twice the frames: rounding here
   * and converting back would lose up to a frame on every switch, so a walk
   * across a bob deinterlacer would drift backwards a frame at a time.
   */
  const timeline = useRef(0);
  const playheadOption = useRef(options.playheadFrame);
  playheadOption.current = options.playheadFrame;
  const frameListeners = useRef(new Set<(frame: ChainPreviewFrame) => void>());
  /** Shape of the last painted frame, so a resize reaches React exactly once. */
  const lastShape = useRef<string | null>(null);
  const lastPlayheadReport = useRef(0);

  // Snapshot of the open editor's parameters, held for as long as it is open.
  const frozenLive = useRef<{ id: string; json: string } | null>(null);
  const liveId = options.liveParameterFilterId ?? null;
  if (liveId === null) {
    frozenLive.current = null;
  } else if (frozenLive.current?.id !== liveId) {
    const target = options.filters.find(f => f.id === liveId);
    frozenLive.current = { id: liveId, json: JSON.stringify(target?.parameters ?? null) };
  }

  const key = chainKey(options, frozenLive.current?.json ?? null);
  const openKey = useRef<string | null>(null);
  // An open can sit in a preflight for minutes, so a cancel usually lands
  // while one is still running. This is what stops the abandoned open from
  // reporting success over the top of it.
  const openToken = useRef(0);

  const labels = useMemo(() => stepLabels(filters), [filters]);

  const allCustomTimeline = useMemo(() => {
    if (!options.timeline) return false;
    const clips = options.timeline.items.filter(item => item.path !== null);
    return clips.length > 0 && clips.every(item => Boolean(item.workflow));
  }, [options.timeline]);

  const steps = useMemo<ChainPreviewStep[]>(
    // A grade input is a picture from inside a step, not a step of its own,
    // so it never becomes a tab (GRADE_INPUT_OUTPUT_BASE).
    () => outputs.filter(output => output.index < GRADE_INPUT_OUTPUT_BASE).map(output => ({
      ...output,
      label: allCustomTimeline && output.index === 1 ? 'Timeline' : outputLabel(filters, labels, output.index),
    })),
    [outputs, labels, filters, allCustomTimeline],
  );

  /** The grade-input outputs this session has, by index. */
  const gradeInputs = useMemo(
    () => new Set(outputs.filter(output => output.index >= GRADE_INPUT_OUTPUT_BASE).map(output => output.index)),
    [outputs],
  );

  const fail = useCallback((message: string, phase: ChainPreviewErrorPhase) => {
    setError(message);
    onError?.(message, phase);
  }, [onError]);

  /**
   * A timeline frame, as the frame of `index`'s own clip that shows the same
   * moment. Every previewFrame call goes through this.
   */
  const frameFor = useCallback((index: number, timelineFrame: number) => {
    const trim = openSegment.current?.enabled ? openSegment.current.startFrame : 0;
    return toOutputFrame(outputsRef.current, index, timelineFrame - trim);
  }, []);

  const pump = useCallback(async () => {
    if (inFlight.current || isStaleRef.current) return;
    const next = queued.current;
    if (!next) return;
    queued.current = null;
    inFlight.current = true;
    setIsRendering(true);

    try {
      if (serverSelectedRef.current !== next.index) {
        const picked = await window.electronAPI.previewSelect(next.index);
        if (!picked.success) {
          fail(picked.error ?? 'Could not select that step', 'select');
          return;
        }
        serverSelectedRef.current = next.index;
      }
      const result = await window.electronAPI.previewFrame(
        frameFor(next.index, next.n),
        previewWidth,
      );
      if (result.success && result.data && next.seq >= paintedSeq.current) {
        paintedSeq.current = next.seq;
        setFrame({
          pixels: result.data,
          width: result.width!,
          height: result.height!,
          n: result.n!,
          output: result.output!,
          levels: result.levels ?? null,
          source: result.source ?? null,
        });
        setError(null);
      } else if (result.error) {
        fail(result.error, 'render');
      }

      // The reference, after the picture the user is actually working on, so
      // it fills in behind rather than delaying it. It is fetched by borrowing
      // the session's selection and putting it straight back — the session
      // renders whichever output is selected, and there is only one of it.
      //
      // Cached on (output, frame): the reference cannot change while a grade
      // is dragged, because the grade is a shader and the session is not
      // re-rendering anything. So this costs two round trips on a seek and
      // nothing at all on the path that matters.
      const ref = referenceRef.current;
      const wanted = ref === null || ref === next.index ? null : referenceKey(ref, next.n);
      if (wanted === null) {
        referenceHeld.current = null;
        setReferenceFrame(null);
      } else if (referenceHeld.current !== wanted) {
        const picked = await window.electronAPI.previewSelect(ref!);
        if (picked.success) {
          serverSelectedRef.current = ref!;
          // Mapped for the reference's own clip, not the selected one: a
          // step either side of a deinterlacer counts frames differently, and
          // a comparison of two different moments is not a comparison.
          const refResult = await window.electronAPI.previewFrame(
            frameFor(ref!, next.n),
            previewWidth,
          );
          if (refResult.success && refResult.data) {
            referenceHeld.current = wanted;
            setReferenceFrame({
              pixels: refResult.data,
              width: refResult.width!,
              height: refResult.height!,
              n: refResult.n!,
              output: refResult.output!,
              levels: refResult.levels ?? null,
              source: refResult.source ?? null,
            });
          }
        }
        // Put the selection back to the latest selected tab (not stale next.index),
        // or a tab switch during the reference fetch would be clobbered.
        const restoreIndex = selectedRef.current;
        const restored = await window.electronAPI.previewSelect(restoreIndex);
        if (restored.success) serverSelectedRef.current = restoreIndex;
      }
    } catch (caught) {
      fail(caught instanceof Error ? caught.message : String(caught), 'render');
    } finally {
      inFlight.current = false;
      setIsRendering(false);
      if (queued.current) void pump();
    }
  }, [previewWidth, fail, frameFor]);

  const queueExact = useCallback((n: number, index: number) => {
    queued.current = { n, index, seq: ++requestSeq.current };
    void pump();
  }, [pump]);

  /**
   * Show frame `n` of step `index`.
   *
   * The step's exact frame is always asked for; the session works through
   * them one at a time, newest first, as before. Requests closer together
   * than SCRUB_QUIET_MS are a drag, and a drag also paints the cached small
   * picture of the source straight away (scrubPictures.ts): a jump renders
   * from the last keyframe through the whole chain, 100 ms to seconds, so a
   * drag otherwise showed a few frames a second. A rendered frame older than
   * the picture on screen is not painted, and the one for where the drag
   * stops is. Only while the source itself is shown: on a later step the
   * source picture would pass for that step's output, which it is not. Not
   * on an edited timeline, whose frames are not the source's.
   */
  const request = useCallback((n: number, index: number) => {
    playhead.current = n;
    const now = performance.now();
    const dragging = now - lastRequestAt.current < SCRUB_QUIET_MS;
    lastRequestAt.current = now;
    const sourcePath = videoInfo?.path;
    if (dragging && sourcePath && !options.timeline && index === 0) {
      const seq = ++requestSeq.current;
      void scrubPictureFrame(sourcePath, n).then(picture => {
        if (!picture || seq <= paintedSeq.current || isStaleRef.current) return;
        paintedSeq.current = seq;
        setFrame({
          pixels: picture.pixels,
          width: picture.width,
          height: picture.height,
          n: frameFor(index, picture.n),
          output: index,
          levels: null,
          source: null,
        });
      });
    }
    queueExact(n, index);
  }, [queueExact, videoInfo?.path, options.timeline, frameFor]);


  // -- playback ----------------------------------------------------------

  /**
   * Where playback begins, and where a loop returns to.
   *
   * The segment is trimmed at the head of the chain, so a trimmed clip's
   * frame 0 is the in point — which is also why the end of the stream is the
   * out point, and looping needs nothing more than starting over.
   */
  const inPoint = useCallback(() => (
    openSegment.current?.enabled ? openSegment.current.startFrame : 0
  ), []);

  /** The rate `index` should run at, which is not the source rate. */
  const targetFpsFor = useCallback((index: number) => (
    outputFps(outputsRef.current, index, videoInfo?.fps || 24)
  ), [videoInfo?.fps]);

  /**
   * Paint one frame.
   *
   * Straight to the listeners, not through setState: a re-render per frame
   * would put the whole tree through React sixty times a second to change one
   * texture. React is told the shape once per stream, so the canvas can size
   * itself, and the playhead a few times a second.
   */
  const emitFrame = useCallback((frame: PacedChainFrame) => {
    const trim = openSegment.current?.enabled ? openSegment.current.startFrame : 0;
    timeline.current = toSourceFrame(outputsRef.current, frame.output, frame.n) + trim;
    playhead.current = Math.round(timeline.current);

    for (const listener of frameListeners.current) listener(frame);

    const shape = `${frame.width}x${frame.height}`;
    if (lastShape.current !== shape) {
      lastShape.current = shape;
      setFrame(frame);
    }

    const now = performance.now();
    if (now - lastPlayheadReport.current >= PLAYHEAD_REPORT_MS) {
      lastPlayheadReport.current = now;
      onPlayhead?.(playhead.current);
    }
  }, [onPlayhead]);

  /**
   * Back to a paused picture.
   *
   * The re-request is the point: a pframe carries no levels and no frame
   * props, because computing them per frame costs more than the frame does
   * and answers a question nobody can read at playing speed. Pausing asks for
   * the frame properly, which brings the scopes and the pinned reference back
   * in one go.
   */
  const settleAfterPlayback = useCallback(() => {
    setPlaying(false);
    setStats(null);
    lastShape.current = null;
    onPlayhead?.(playhead.current);
    request(playhead.current, selectedRef.current);
  }, [request, onPlayhead, setPlaying]);

  const startStream = useCallback(async (index: number, sourceFrame: number) => {
    const port = portRef.current;
    const pacer = pacerRef.current;
    if (!port || !pacer) return;

    const stream = ++streamId.current;
    timeline.current = sourceFrame;

    // Started before the request goes out: the server can push its first
    // frames before the acknowledgement gets back here, and a pacer that is
    // not listening yet would drop them.
    pacer.start(stream, targetFpsFor(index), {
      onPresent: emitFrame,
      onCredit: (count) => port.postMessage({ type: 'credit', stream, count }),
      onStats: setStats,
      onEnd: () => {
        // Read from the ref, not from a captured value: the toggle can be
        // flipped in the middle of a run and should take effect at this end,
        // not the next one.
        if (loopRef.current && isPlayingRef.current) void startStreamRef.current(index, inPoint());
        else settleAfterPlayback();
      },
    });
    // A queued single-frame request would repaint over the stream.
    queued.current = null;

    const result = await window.electronAPI.previewPlay({
      stream,
      output: index,
      from: frameFor(index, sourceFrame),
      width: previewWidth,
      credits: PLAY_CREDITS,
    });

    if (!result.success && streamId.current === stream) {
      pacer.stop();
      setPlaying(false);
      fail(result.error ?? 'Could not start playback', 'render');
    }
  }, [targetFpsFor, emitFrame, settleAfterPlayback, frameFor, previewWidth, fail,
      setPlaying, inPoint]);

  const startStreamRef = useRef(startStream);
  startStreamRef.current = startStream;

  const pause = useCallback(async () => {
    const pacer = pacerRef.current;
    if (!pacer || !isPlayingRef.current) return;
    const stream = pacer.currentStream;
    pacer.stop();
    settleAfterPlayback();
    if (stream >= 0) {
      await window.electronAPI.previewStop(stream).catch(() => {});
    }
  }, [settleAfterPlayback]);

  const play = useCallback(() => {
    if (!portRef.current || isPlayingRef.current) return;
    const trim = inPoint();
    const total = outputsRef.current.find(output => output.index === 0)?.frames ?? 0;
    // Pressing play on the last frame starts over rather than doing nothing.
    const atEnd = total > 0 && playhead.current >= trim + total - 1;
    setPlaying(true);
    void startStream(selectedRef.current, atEnd ? trim : playhead.current);
  }, [startStream, setPlaying, inPoint]);

  const togglePlayback = useCallback(() => {
    if (isPlayingRef.current) void pause();
    else play();
  }, [pause, play]);

  const readPosition = useCallback(() => timeline.current, []);

  const subscribeFrames = useCallback((listener: (frame: ChainPreviewFrame) => void) => {
    frameListeners.current.add(listener);
    return () => { frameListeners.current.delete(listener); };
  }, []);

  /** Everything the port delivers, routed by stream id inside the pacer. */
  const onPortMessage = useCallback((event: MessageEvent) => {
    const pacer = pacerRef.current;
    if (!pacer) return;
    const message = event.data as PreviewStreamMessage;

    if (message.type === 'pframe') {
      pacer.push({
        stream: message.stream,
        n: message.n,
        output: message.output,
        width: message.width,
        height: message.height,
        pixels: message.data,
        levels: null,
        source: null,
      });
      return;
    }
    if (message.type === 'end') {
      pacer.end(message.stream);
      return;
    }
    pacer.stop();
    setPlaying(false);
    fail(message.error, 'render');
  }, [fail, setPlaying]);

  /** Drop the channel without asking the server anything. */
  const teardownPlayback = useCallback(() => {
    pacerRef.current?.stop();
    portRef.current?.close();
    portRef.current = null;
    setPlaying(false);
    setStats(null);
    lastShape.current = null;
  }, [setPlaying]);

  const open = useCallback(async () => {
    if (!videoInfo || isOpening) return;
    const token = ++openToken.current;
    setIsOpening(true);
    setError(null);

    try {
      const result = await window.electronAPI.previewOpen(
        videoInfo.path,
        options.selectedModel,
        options.defaultBackend,
        true,
        filters,
        options.numStreams,
        options.segment,
        options.timeline ?? undefined,
      );

      if (token !== openToken.current) return;

      if (!result.success || !result.outputs) {
        // A cancel is not a failure; it does not belong in the console.
        if (!result.cancelled) fail(result.error ?? 'Could not open the preview session', 'open');
        return;
      }

      warnApi3Plugins(result.api3Plugins);
      const tabs = result.outputs.filter(output => output.index < GRADE_INPUT_OUTPUT_BASE);
      const mainTabs = tabs.filter(output => output.index < SIDE_CHAIN_OUTPUT_BASE);
      const last = mainTabs[mainTabs.length - 1] ?? tabs[tabs.length - 1] ?? result.outputs[result.outputs.length - 1];
      // Before the request below, which runs ahead of the render that would
      // otherwise put these in the ref.
      outputsRef.current = result.outputs;
      openSegment.current = options.segment;
      setOutputs(result.outputs);

      // The playback channel. Taken now rather than on the first play so a
      // session that cannot stream says so while the user is still looking at
      // the thing they asked to open.
      teardownPlayback();
      if (result.token) {
        try {
          const port = await previewPorts().await(result.token);
          if (token !== openToken.current) {
            port.close();
            return;
          }
          port.onmessage = onPortMessage;
          port.start();
          portRef.current = port;
          pacerRef.current = pacerRef.current ?? new PlaybackPacer<PacedChainFrame>();
        } catch (caught) {
          // Not fatal: single frames and scrubbing still work without it.
          const message = caught instanceof Error ? caught.message : String(caught);
          console.warn('Chain preview opened without playback:', message);
        }
      }
      setSelected(last.index);
      selectedRef.current = last.index;
      setIsOpen(true);
      isStaleRef.current = false;
      setIsStale(false);
      openKey.current = key;

      await window.electronAPI.previewSelect(last.index);
      if (token !== openToken.current) return;
      serverSelectedRef.current = last.index;
      const start = playheadOption.current;
      if (typeof start === 'number' && Number.isFinite(start) && start >= 0) {
        playhead.current = start;
        timeline.current = start;
      }
      request(playhead.current, last.index);
    } catch (caught) {
      if (token === openToken.current) {
        fail(caught instanceof Error ? caught.message : String(caught), 'open');
      }
    } finally {
      if (token === openToken.current) setIsOpening(false);
    }
    // `key` is read for the staleness marker, not to re-run this callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoInfo, filters, options.selectedModel, options.defaultBackend,
      options.numStreams, options.segment, options.timeline, isOpening, fail, request, key,
      onPortMessage, teardownPlayback]);

  const cancel = useCallback(async () => {
    openToken.current++;
    queued.current = null;
    teardownPlayback();
    setIsOpening(false);
    setError(null);
    try {
      await window.electronAPI.previewCancel();
    } catch {
      // Nothing to stop, or it is already stopping.
    }
  }, [teardownPlayback]);

  const close = useCallback(async () => {
    openToken.current++;
    queued.current = null;
    teardownPlayback();
    setIsOpen(false);
    setIsStale(false);
    setOutputs([]);
    openSegment.current = null;
    setFrame(null);
    setReferenceState(null);
    setReferenceFrame(null);
    referenceHeld.current = null;
    setError(null);
    openKey.current = null;
    try {
      await window.electronAPI.previewClose();
    } catch {
      // The session is going away regardless.
    }
  }, [teardownPlayback]);

  const select = useCallback((index: number) => {
    if (!isOpen || isStaleRef.current) return;
    setSelected(index);
    selectedRef.current = index;
    if (isPlayingRef.current) {
      void window.electronAPI
        .previewSelect(index)
        .then(result => {
          if (isStaleRef.current) return;
          if (!result.success) {
            fail(result.error ?? 'Could not select that step', 'select');
            return;
          }
          serverSelectedRef.current = index;
          // Carry on from the same moment, not the same frame number: the
          // new step may count frames at twice the rate. The float timeline
          // is what makes the wall-clock position survive the switch.
          void startStream(index, timeline.current);
        })
        .catch(caught => fail(caught instanceof Error ? caught.message : String(caught), 'select'));
      return;
    }
    request(playhead.current, index);
  }, [isOpen, request, fail, startStream]);

  /**
   * Take the session over for a moment.
   *
   * There is one session and it renders whichever output is selected, so
   * sampling a pair has to borrow it — the same borrow the reference fetch
   * makes, held for longer. Waiting rather than barging matters: a frame
   * arriving for the wrong output would be painted as the step on screen.
   */
  const claimSession = useCallback(async (): Promise<boolean> => {
    for (let attempt = 0; attempt < 200 && inFlight.current; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (inFlight.current) return false;
    inFlight.current = true;
    return true;
  }, []);

  const samplePair = useCallback(async (
    correctedIndex: number,
    targetIndex: number,
    frameNumbers: number[],
  ): Promise<StepSample[]> => {
    if (!isOpen || isStaleRef.current) throw new Error('The preview is not open, so there is nothing to measure.');
    if (correctedIndex === targetIndex) throw new Error('Those are the same step.');

    // Measuring needs the chain still: the two grabs must be the same moment,
    // and a running stream is also competing for the session.
    if (isPlayingRef.current) await pause();

    // A queued seek is about to be overtaken anyway, and letting it run after
    // the borrow would repaint from whichever output was selected last.
    queued.current = null;
    if (!await claimSession()) {
      throw new Error('The preview is still rendering. Try again in a moment.');
    }
    setIsRendering(true);

    const grab = async (index: number, n: number): Promise<ChainPreviewFrame> => {
      const picked = await window.electronAPI.previewSelect(index);
      if (!picked.success) throw new Error(picked.error ?? `Could not select step ${index}`);
      const result = await window.electronAPI.previewFrame(
        frameFor(index, n),
        previewWidth,
      );
      if (!result.success || !result.data) {
        throw new Error(result.error ?? `Could not render frame ${n} of step ${index}`);
      }
      return {
        pixels: result.data,
        width: result.width!,
        height: result.height!,
        n: result.n!,
        output: result.output!,
        levels: result.levels ?? null,
        source: result.source ?? null,
      };
    };

    try {
      const samples: StepSample[] = [];
      for (const n of frameNumbers) {
        const from = await grab(correctedIndex, n);
        const to = await grab(targetIndex, n);
        if (from.width !== to.width || from.height !== to.height) {
          throw new Error(
            `Those two steps are ${from.width}×${from.height} and ${to.width}×${to.height} at the same width, `
            + 'so their pixels do not line up — something between them crops or changes the shape of the picture.',
          );
        }
        samples.push({ n, from, to });
      }
      return samples;
    } finally {
      // Put the selection back whatever happened, or every later frame would
      // come from whichever step was sampled last.
      const restore = selectedRef.current;
      await window.electronAPI.previewSelect(restore).then(r => { if (r.success) serverSelectedRef.current = restore; }).catch(() => {});
      inFlight.current = false;
      setIsRendering(false);
      if (queued.current) void pump();
    }
  }, [isOpen, claimSession, previewWidth, pump, frameFor, pause]);

  const setReference = useCallback((index: number | null) => {
    setReferenceState(index);
    if (index === null) {
      referenceHeld.current = null;
      setReferenceFrame(null);
      return;
    }
    // The held key belongs to the old reference, so drop it and ask again for
    // the frame already on screen. Not while playing: a frozen reference beside
    // a moving picture compares two different moments, so the canvas is shown
    // none until the pause fetch brings one back.
    referenceHeld.current = null;
    if (isOpen && !isStaleRef.current && !isPlayingRef.current) request(playhead.current, selectedRef.current);
  }, [isOpen, request]);

  const seek = useCallback((n: number) => {
    playhead.current = n;
    timeline.current = n;
    if (!isOpen || isStaleRef.current) return;
    // Seeking while playing keeps playing, from there.
    if (isPlayingRef.current) void startStream(selected, n);
    else request(n, selected);
  }, [isOpen, request, selected, startStream]);

  // The chain moved under an open session. Stop rather than keep serving
  // frames from a script that no longer describes the filter list.
  useEffect(() => {
    if (!isOpen || openKey.current === null || openKey.current === key) return;
    isStaleRef.current = true;
    serverSelectedRef.current = null;
    setIsStale(true);
    queued.current = null;
    teardownPlayback();
    void window.electronAPI.previewClose().catch(() => {});
  }, [key, isOpen, teardownPlayback]);

  // A session opened ahead of Play, for previewOpen to take over (see
  // previewWarm in previewHandlers.ts). Asked for once the chain has been
  // still for a moment, so typing in a step does not start one per key.
  const openAhead = !!options.openAhead && !!videoInfo && (!isOpen || isStale) && !isOpening && canOpenAhead(filters);
  // Where Play would start, decoded ahead too. Source frames only match the
  // session's own numbering without a segment or an edited timeline.
  const aheadFrame = !options.segment?.enabled && !options.timeline && typeof options.playheadFrame === 'number' ? options.playheadFrame : null;
  useEffect(() => {
    if (!openAhead || !videoInfo) return;
    const timer = setTimeout(() => {
      void window.electronAPI.previewWarm(
        videoInfo.path,
        options.selectedModel,
        options.defaultBackend,
        true,
        filters,
        options.numStreams,
        options.segment,
        options.timeline ?? undefined,
        aheadFrame,
      ).catch(() => {});
    }, 600);
    return () => clearTimeout(timer);
    // `key` stands for the chain and its options.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openAhead, key, aheadFrame]);
  const wantedAhead = !!options.openAhead;
  useEffect(() => {
    if (!wantedAhead) void window.electronAPI.previewUnwarm().catch(() => {});
  }, [wantedAhead]);

  // A session holds a decoder and its cache. Never leave one behind.
  useEffect(() => () => {
    pacerRef.current?.stop();
    portRef.current?.close();
    portRef.current = null;
    void window.electronAPI.previewClose().catch(() => {});
  }, []);

  return {
    isOpen,
    isOpening,
    isRendering,
    isStale,
    steps,
    gradeInputs,
    selected,
    frame,
    reference,
    referenceFrame,
    setReference,
    samplePair,
    error,
    open,
    cancel,
    close,
    select,
    seek,
    playback: {
      isPlaying,
      targetFps: stats?.targetFps ?? 0,
      achievedFps: stats?.achievedFps ?? null,
      behind: stats?.behind ?? false,
      loop,
      setLoop,
      play,
      pause,
      toggle: togglePlayback,
      subscribe: subscribeFrames,
      position: readPosition,
    },
  };
}
