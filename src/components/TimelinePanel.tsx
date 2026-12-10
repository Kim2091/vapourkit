// src/components/TimelinePanel.tsx — the edit, laid out along the bottom of the window.
//
// The scrubber above it is the whole programme at a glance; this is the same
// programme at the scale you cut it at. One picture track and the sound that
// travels with it, because a clip here is a piece of a file and its audio is
// part of the piece — there is nothing to unlink, so there is no second set
// of things to keep in sync.
//
// Every gesture is one edit. A drag shows where it is going while it is held
// (the trimmed clip, the slot a moved clip will take) and becomes a single
// undo step when it is let go; nothing is written to the timeline in between.
//
// All the decisions live in utils/timeline.ts. This file is the pixels.

import { useTimelineShortcuts, type TimelineKeyAction } from '../hooks/useTimelineShortcuts';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Film, Magnet, Maximize2, Plus, Redo, Scissors, Trash2, Undo, VolumeX, ZoomIn, ZoomOut,
  ArrowLeftToLine, ArrowRightToLine, ListX, FileVideo, GitBranch, Lock, Check,
} from 'lucide-react';
import type { Filter } from '../electron.d';
import { getPortableModelName } from '../utils/modelUtils';
import { trackAreaHeightFor } from '../utils/timelineTracks';
import {
  dropPoints,
  itemLength,
  layoutOf,
  liftDelete,
  moveItem,
  placedAt,
  rippleDelete,
  snapFrame,
  splitAt,
  totalFrames,
  trimItem,
  trimToFrame,
  withItem,
  withoutItem,
  type PlacedItem,
  type Timeline,
} from '../utils/timeline';

/** One of the video's audio or subtitle tracks, as its row shows it. */
export interface TrackRow {
  name: string;
  /** Off tracks are drawn dim: they are not in the output. */
  enabled: boolean;
  /** The output's default track of its kind. */
  isDefault?: boolean;
  /** Embedded audio stream ordinal in the source file (preserves identity when rows are reordered). */
  sourceOrdinal?: number;
  /** External audio file path when this row comes from an added external track. */
  externalPath?: string;
  /** Which audio stream of that file the row is. */
  externalStream?: number;
}

interface TimelinePanelProps {
  timeline: Timeline;
  selectedId: string | null;
  /** The timeline frame the preview shows. */
  playhead: number;
  /** A run is going: the edit is what it was started with, so it is locked. */
  disabled: boolean;
  privacyMode: boolean;
  canUndo: boolean;
  canRedo: boolean;
  /** The video loaded in the window, offered as a clip: its name and what of it would be added. */
  loaded?: { name: string; range: string } | null;
  /** Files are being read before they can be added. */
  isAdding?: boolean;
  onSelect: (id: string | null) => void;
  /** One edit, as a step undo can go back over. */
  onChange: (next: Timeline) => void;
  onSeek: (frame: number) => void;
  /** Show one frame of a source: the frame a trim is landing on. */
  onPeek: (sourcePath: string, frame: number, fps: number) => void;
  onAddLoaded?: () => void;
  /** Add these files, or ask for some when none are given. */
  /** Offering other files is optional: the editor cuts the loaded video, so the app passes none. */
  onAddFiles?: (paths?: string[]) => void;
  /**
   * The video's own audio and subtitle tracks, one row each under the
   * picture. They follow the cuts; what each one does is set from its name.
   */
  tracks?: {
    audio: TrackRow[];
    subtitles: TrackRow[];
  };
  /** The transport, at the start of the panel's top line: the timeline is the time control while open. */
  leading?: ReactNode;
  /** At the end of the top line: the buttons that open and close the panel and the grade. */
  trailing?: ReactNode;
  /** A track's name was clicked: open its settings beside it. */
  onTrackClick?: (kind: 'audio' | 'subtitle', index: number, name: string, rect: DOMRect) => void;
  /** The track whose settings are open, drawn as selected. */
  openTrack?: { kind: 'audio' | 'subtitle'; index: number } | null;
  onUndo: () => void;
  onRedo: () => void;
  /** Default workflow filters, used to display chain summaries on timeline clips. */
  defaultFilters?: Filter[];
  /** True when the playhead is on a different clip than the currently selected clip. */
  playheadWarning?: boolean;
  /** Live render progress mapped onto V1 clips while processing. */
  renderProgress?: { currentFrame?: number; totalFrames?: number; percentage?: number; fps?: number } | null;
}

const GUTTER = 150;
const RULER_H = 24;
const DEFAULT_VIDEO_H = 54;
const DEFAULT_AUDIO_H = 26;
const SUBTITLE_H = 14;
/** Space between rows. */
const ROW_GAP = 6;
/** Min/max draggable height of the track viewport below the toolbar. */
const MIN_TRACK_AREA_H = 84;
const MAX_TRACK_AREA_H = 380;
const TIMELINE_HEIGHT_KEY = 'vk-timeline-height';
/** Room after the last clip, so there is somewhere to drop one at the end. */
const TAIL = 120;
const MAX_PX_PER_FRAME = 24;
const PANEL_KEYS: readonly TimelineKeyAction[] = ['zoom-fit', 'snap'];

/** How close, in pixels, a drag has to come to something to snap to it. */
const SNAP_PX = 8;
/** A press becomes a move only after this much travel, so a click stays a click. */
const MOVE_THRESHOLD = 4;

const TOOL = 'h-[24px] min-w-[24px] px-1 rounded grid place-items-center text-ink-400 hover:text-ink-100 hover:bg-ink-800 disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-ink-400 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500';
const TOOL_ICON = 'w-3.5 h-3.5';
const LABEL = 'font-display text-[10px] font-semibold uppercase tracking-[0.12em] text-ink-500';

/** A position as h:mm:ss, with frames when the scale is fine enough to need them. */
export function timelineTimecode(frame: number, fps: number, withFrames = false): string {
  if (!(fps > 0)) return '--:--';
  const whole = Math.max(0, Math.round(frame));
  const rate = Math.max(1, Math.round(fps));
  const seconds = Math.floor(whole / fps + 1e-6);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const pad = (n: number) => n.toString().padStart(2, '0');
  const base = h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  if (!withFrames) return base;
  const frames = Math.max(0, Math.min(rate - 1, Math.round(whole - seconds * fps)));
  return `${base}:${pad(frames)}`;
}

/** Seconds between ruler labels, so they sit no closer than `minPx`. 0 means label single frames. */
export function rulerStep(pxPerFrame: number, fps: number, minPx = 76): number {
  const pxPerSecond = pxPerFrame * fps;
  if (pxPerSecond <= 0) return 60;
  if (pxPerFrame >= minPx / 4) return 0;
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
  return steps.find(step => step * pxPerSecond >= minPx) ?? steps[steps.length - 1];
}

/**
 * The ruler's labels for the stretch in view (`left` and `width` in pixels),
 * and the spacing of the unlabelled marks between them. A label sits on the
 * first frame at or after its moment: at 23.976 fps, 30 s falls between
 * frames 719 and 720, and frame 720 reads 00:30 where 719 read 00:29.
 */
export function rulerTicks(pxPerFrame: number, fps: number, left: number, width: number): {
  ticks: { frame: number; label: string }[];
  minorStepPx: number;
} {
  const stepSeconds = rulerStep(pxPerFrame, fps);
  const stepFrames = stepSeconds === 0 ? Math.max(1, Math.ceil(76 / pxPerFrame)) : stepSeconds * fps;
  const first = Math.max(0, Math.floor(left / pxPerFrame / stepFrames) - 1);
  const last = Math.ceil((left + width) / pxPerFrame / stepFrames) + 1;
  const ticks: { frame: number; label: string }[] = [];
  for (let i = first; i <= last; i++) {
    const frame = Math.max(0, Math.ceil(i * stepFrames - 1e-6));
    ticks.push({ frame, label: timelineTimecode(frame, fps, stepSeconds === 0) });
  }
  const stepPx = stepFrames * pxPerFrame;
  return { ticks, minorStepPx: stepPx >= 28 ? stepPx / 2 : 0 };
}

/** One poster per file, fetched once. A miss is remembered too. */
const posters = new Map<string, Promise<string | null>>();
function posterFor(path: string): Promise<string | null> {
  let poster = posters.get(path);
  if (!poster) {
    poster = window.electronAPI.getVideoThumbnail(path).catch(() => null);
    posters.set(path, poster);
  }
  return poster;
}

function usePosters(paths: string[], enabled: boolean): Record<string, string> {
  const [loaded, setLoaded] = useState<Record<string, string>>({});
  const key = paths.join('\n');
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    for (const path of paths) {
      void posterFor(path).then(url => {
        if (live && url) setLoaded(current => current[path] === url ? current : { ...current, [path]: url });
      });
    }
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);
  return loaded;
}

/** One waveform peak array per (file, audio stream ordinal), cached on success only. */
const waveforms = new Map<string, Promise<number[] | null>>();
function waveformFor(path: string, audioIndex: number): Promise<number[] | null> {
  const key = `${path}::${audioIndex}`;
  let entry = waveforms.get(key);
  if (!entry) {
    entry = (window.electronAPI.getAudioWaveform?.(path, audioIndex).catch(() => null) ?? Promise.resolve(null))
      .then(peaks => {
        if (!peaks || peaks.length === 0) waveforms.delete(key);
        return peaks;
      });
    waveforms.set(key, entry);
  }
  return entry;
}

function useWaveforms(requests: Array<{ path: string; audioIndex: number }>): Record<string, number[]> {
  const [loaded, setLoaded] = useState<Record<string, number[]>>({});
  const key = requests.map(r => `${r.path}::${r.audioIndex}`).join('\n');
  useEffect(() => {
    if (requests.length === 0) return;
    let live = true;
    for (const { path, audioIndex } of requests) {
      const cacheKey = `${path}::${audioIndex}`;
      void waveformFor(path, audioIndex).then(peaks => {
        if (live && peaks && peaks.length > 0) {
          setLoaded(current => current[cacheKey] === peaks ? current : { ...current, [cacheKey]: peaks });
        }
      });
    }
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return loaded;
}

/** Crisp mirrored peak waveform for one trimmed audio clip range. */
const WaveformCanvas = memo<{
  peaks: number[];
  startRatio: number;
  endRatio: number;
  width: number;
  height: number;
  selected: boolean;
}>(({ peaks, startRatio, endRatio, width, height, selected }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || width <= 2 || height <= 2 || peaks.length === 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const drawW = Math.min(Math.ceil(width), 4096);
    const drawH = Math.ceil(height);
    if (canvas.width !== Math.round(drawW * dpr) || canvas.height !== Math.round(drawH * dpr)) {
      canvas.width = Math.round(drawW * dpr);
      canvas.height = Math.round(drawH * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, drawW, drawH);

    const s = Math.max(0, Math.min(1, startRatio));
    const e = Math.max(s + 1e-4, Math.min(1, endRatio));
    const firstIdx = s * peaks.length;
    const spanIdx = (e - s) * peaks.length;

    const barStep = 2;
    const midY = drawH / 2;
    const maxHalf = Math.max(1, midY - 1.5);

    ctx.fillStyle = selected ? 'rgba(149, 218, 208, 0.78)' : 'rgba(103, 203, 188, 0.56)';
    for (let x = 0; x < drawW; x += barStep) {
      const b0 = Math.floor(firstIdx + (x / drawW) * spanIdx);
      const b1 = Math.max(b0 + 1, Math.ceil(firstIdx + ((x + barStep) / drawW) * spanIdx));
      let peak = 0;
      const hi = Math.min(peaks.length, b1);
      for (let b = Math.max(0, b0); b < hi; b++) {
        if (peaks[b] > peak) peak = peaks[b];
      }
      const h = Math.max(1, peak * maxHalf);
      ctx.fillRect(x, midY - h, 1.4, h * 2);
    }
    // Subtle centreline
    ctx.fillStyle = selected ? 'rgba(149, 218, 208, 0.25)' : 'rgba(103, 203, 188, 0.16)';
    ctx.fillRect(0, midY - 0.5, drawW, 1);
  }, [peaks, startRatio, endRatio, width, height, selected]);

  return (
    <canvas
      ref={canvasRef}
      className="absolute inset-0 w-full h-full pointer-events-none"
      aria-hidden="true"
    />
  );
});
WaveformCanvas.displayName = 'WaveformCanvas';

type Gesture =
  | { kind: 'scrub' }
  | { kind: 'press'; id: string; x: number }
  | { kind: 'move'; id: string; point: number }
  | { kind: 'trim'; id: string; edge: 'in' | 'out'; x: number; draft: Timeline; delta: number };

/** Short human-readable name for one filter step. */
function shortStepName(step: Filter): string {
  if (step.preset) return step.preset;
  if (step.modelPath) return getPortableModelName(step.modelPath);
  return step.filterType === 'aiModel' ? 'AI Model' : step.filterType === 'videoSource' ? 'Load Video' : 'VS Filter';
}

/** Compact summary of enabled steps for a clip chip ("QTGMC +1", "No filters"). */
function summarizeWorkflow(steps: Filter[] | undefined, isCustom: boolean): { short: string; count: number; lines: string[] } {
  const enabled = (steps ?? []).filter(s => s.enabled);
  const lines = enabled.map((s, i) => `${i + 1}. ${shortStepName(s)}`);
  if (enabled.length === 0) {
    return { short: isCustom ? 'Bypassed (0 steps)' : 'No filters', count: 0, lines };
  }
  const first = shortStepName(enabled[0]);
  const short = enabled.length === 1 ? first : `${first} +${enabled.length - 1}`;
  return { short, count: enabled.length, lines };
}

export const TimelinePanel = memo<TimelinePanelProps>(({
  timeline, selectedId, playhead, disabled, privacyMode, canUndo, canRedo, loaded = null, isAdding = false,
  onSelect, onChange, onSeek, onPeek, onAddLoaded, onAddFiles, onUndo, onRedo, tracks, leading, trailing,
  onTrackClick, openTrack = null, defaultFilters = [], playheadWarning = false, renderProgress = null,
}: TimelinePanelProps) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ width: 0, left: 0 });
  /** Pixels per timeline frame; null until the first fit. */
  const [zoom, setZoom] = useState<number | null>(null);
  const [snap, setSnap] = useState(true);
  const [gesture, setGesture] = useState<Gesture | null>(null);
  const [dropping, setDropping] = useState(false);
  /** User-resized track area height (null = auto-fit to rows). */
  const [customTrackAreaH, setCustomTrackAreaH] = useState<number | null>(() => {
    try {
      const saved = Number(window.localStorage.getItem(TIMELINE_HEIGHT_KEY));
      return Number.isFinite(saved) && saved >= MIN_TRACK_AREA_H ? Math.min(MAX_TRACK_AREA_H, saved) : null;
    } catch {
      return null;
    }
  });
  const [resizingPane, setResizingPane] = useState(false);
  const [windowHeight, setWindowHeight] = useState(() => window.innerHeight);
  useEffect(() => {
    const onResize = () => setWindowHeight(window.innerHeight);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    try {
      if (customTrackAreaH === null) window.localStorage.removeItem(TIMELINE_HEIGHT_KEY);
      else window.localStorage.setItem(TIMELINE_HEIGHT_KEY, String(Math.round(customTrackAreaH)));
    } catch {
      // Ignore storage errors
    }
  }, [customTrackAreaH]);

  // What is drawn: the edit, or the one a trim in progress would make.
  const shown = gesture?.kind === 'trim' ? gesture.draft : timeline;
  const placed = useMemo(() => layoutOf(shown), [shown]);
  const total = useMemo(() => totalFrames(shown), [shown]);
  const fps = shown.format?.fps ?? 24;
  const empty = timeline.items.length === 0;

  // The rows under the ruler: the picture, then each sound, then each set of
  // subtitles, every one cut where the picture is. Dragging the top resize bar
  // taller smoothly scales V1 and A1+ heights so waveforms get generous room.
  const audioTrackList = useMemo(
    () => (tracks?.audio.length ? tracks.audio : [{ name: 'Sound', enabled: true }]),
    [tracks],
  );
  const subTrackList = useMemo(() => tracks?.subtitles ?? [], [tracks]);
  const baseRowsHeight = (DEFAULT_VIDEO_H + ROW_GAP)
    + audioTrackList.length * (DEFAULT_AUDIO_H + ROW_GAP)
    + subTrackList.length * (SUBTITLE_H + ROW_GAP)
    + 6;
  // A dragged height, held within the window as it is now.
  const shownCustomH = customTrackAreaH === null ? null : trackAreaHeightFor({
    custom: customTrackAreaH, content: 0, windowHeight, min: MIN_TRACK_AREA_H, max: MAX_TRACK_AREA_H,
  });
  const extraTrackHeight = shownCustomH !== null ? Math.max(0, shownCustomH - (RULER_H + baseRowsHeight)) : 0;
  const videoH = Math.min(92, DEFAULT_VIDEO_H + Math.round(extraTrackHeight * 0.42));
  const audioH = Math.min(78, DEFAULT_AUDIO_H + Math.round((extraTrackHeight * 0.58) / Math.max(1, audioTrackList.length)));

  const rows = useMemo(() => {
    const list: { kind: 'video' | 'audio' | 'subtitle'; audioIndex: number; label: string; row: TrackRow; height: number; top: number }[] = [];
    let top = RULER_H + 3;
    const push = (kind: 'video' | 'audio' | 'subtitle', audioIndex: number, label: string, row: TrackRow, height: number) => {
      list.push({ kind, audioIndex, label, row, height, top });
      top += height + ROW_GAP;
    };
    push('video', -1, 'V1', { name: 'Video', enabled: true }, videoH);
    audioTrackList.forEach((row, at) => push('audio', at, `A${at + 1}`, row, audioH));
    subTrackList.forEach((row, at) => push('subtitle', -1, `S${at + 1}`, row, SUBTITLE_H));
    return { list, height: top - RULER_H };
  }, [audioTrackList, subTrackList, videoH, audioH]);
  const tracksHeight = rows.height;
  const trackAreaHeight = shownCustomH ?? trackAreaHeightFor({
    custom: null, content: RULER_H + tracksHeight, windowHeight, min: MIN_TRACK_AREA_H, max: MAX_TRACK_AREA_H,
  });

  const paneResizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { paneResizeCleanupRef.current?.(); }, []);

  const beginPaneResize = useCallback((event: React.MouseEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    paneResizeCleanupRef.current?.();
    const startY = event.clientY;
    const startH = trackAreaHeight;
    setResizingPane(true);
    const onMove = (move: MouseEvent) => {
      const next = Math.max(MIN_TRACK_AREA_H, Math.min(MAX_TRACK_AREA_H, startH + (startY - move.clientY)));
      setCustomTrackAreaH(next);
    };
    const cleanup = () => {
      setResizingPane(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      paneResizeCleanupRef.current = null;
    };
    paneResizeCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
    document.body.style.cursor = 'ns-resize';
    document.body.style.userSelect = 'none';
  }, [trackAreaHeight]);

  const fitZoom = useCallback((frames: number) => {
    const width = scrollRef.current?.clientWidth ?? 0;
    if (frames <= 0 || width <= TAIL) return 1;
    return Math.min(MAX_PX_PER_FRAME, (width - TAIL) / frames);
  }, []);
  const minZoom = Math.min(fitZoom(total) * 0.5, MAX_PX_PER_FRAME);
  const pxPerFrame = zoom ?? fitZoom(total);

  // Fit when the first clip arrives, so an edit opens with all of it in view.
  const hadClips = useRef(!empty);
  useLayoutEffect(() => {
    if (!empty && !hadClips.current) setZoom(null);
    hadClips.current = !empty;
  }, [empty]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setViewport(current =>
      current.width === el.clientWidth && current.left === el.scrollLeft
        ? current
        : { width: el.clientWidth, left: el.scrollLeft });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    el.addEventListener('scroll', measure, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', measure);
    };
  }, []);

  const contentWidth = Math.max(viewport.width, total * pxPerFrame + TAIL);

  const frameAtX = useCallback((clientX: number) => {
    const el = scrollRef.current;
    if (!el) return 0;
    return (clientX - el.getBoundingClientRect().left + el.scrollLeft) / pxPerFrame;
  }, [pxPerFrame]);

  /** Zoom about a point of the view, so what is under it stays under it. */
  const zoomAbout = useCallback((next: number, anchorPx?: number) => {
    const el = scrollRef.current;
    const clamped = Math.max(minZoom, Math.min(MAX_PX_PER_FRAME, next));
    if (el) {
      const anchor = anchorPx ?? el.clientWidth / 2;
      const frame = (el.scrollLeft + anchor) / pxPerFrame;
      requestAnimationFrame(() => { el.scrollLeft = Math.max(0, frame * clamped - anchor); });
    }
    setZoom(clamped);
  }, [minZoom, pxPerFrame]);

  // The view's own keys, as Resolve has them: Shift+Z fits the edit, N snaps.
  const fitAll = useCallback(() => {
    setZoom(null);
    if (scrollRef.current) scrollRef.current.scrollLeft = 0;
  }, []);
  useTimelineShortcuts(true, action => {
    if (action === 'zoom-fit') fitAll();
    else if (action === 'snap') setSnap(value => !value);
  }, PANEL_KEYS);

  // Ctrl+wheel zooms about the pointer; a plain wheel travels along the timeline.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        zoomAbout(pxPerFrame * (event.deltaY < 0 ? 1.25 : 0.8), event.clientX - el.getBoundingClientRect().left);
      } else if (event.deltaX === 0 && event.deltaY !== 0) {
        event.preventDefault();
        el.scrollLeft += event.deltaY;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAbout, pxPerFrame]);

  // Keep the playhead in view as it moves: playing, stepping, jumping to a cut.
  const scrubbing = gesture?.kind === 'scrub';
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || scrubbing) return;
    const x = playhead * pxPerFrame;
    if (x < el.scrollLeft) el.scrollLeft = Math.max(0, x - 40);
    else if (x > el.scrollLeft + el.clientWidth - 24) el.scrollLeft = x - el.clientWidth * 0.2;
  }, [playhead, pxPerFrame, scrubbing]);

  const clampFrame = useCallback((frame: number) => Math.max(0, Math.min(Math.round(frame), Math.max(0, total - 1))), [total]);

  // A gesture is followed on the window, so the pointer can leave the panel mid-drag.
  useEffect(() => {
    if (!gesture) return;
    const tolerance = SNAP_PX / pxPerFrame;

    const onMove = (event: MouseEvent) => {
      if (gesture.kind === 'scrub') {
        onSeek(clampFrame(frameAtX(event.clientX)));
        return;
      }
      if (gesture.kind === 'press') {
        if (Math.abs(event.clientX - gesture.x) < MOVE_THRESHOLD) return;
      }
      if (gesture.kind === 'press' || gesture.kind === 'move') {
        const at = withoutItem(timeline, gesture.id, frameAtX(event.clientX));
        const points = dropPoints(timeline, gesture.id, playhead);
        // With snapping, a clip lands on a cut or on the playhead. Without,
        // it lands where it is dropped, cutting whatever is under it.
        const point = snap
          ? points.reduce((best, candidate) => Math.abs(candidate - at) < Math.abs(best - at) ? candidate : best, points[0] ?? 0)
          : Math.max(0, Math.round(at));
        setGesture({ kind: 'move', id: gesture.id, point });
        return;
      }
      // Trim. The edge follows the pointer in timeline frames, and catches on
      // the playhead: "cut it here" is what a playhead parked on a frame means.
      const original = layoutOf(timeline).find(p => p.item.id === gesture.id);
      if (!original) return;
      let delta = Math.round((event.clientX - gesture.x) / pxPerFrame);
      if (snap) {
        const edgeAt = (gesture.edge === 'in' ? original.start : original.end) + delta;
        delta += snapFrame(edgeAt, [playhead], tolerance) - edgeAt;
      }
      const draft = trimItem(timeline, gesture.id, gesture.edge, delta);
      const item = draft.items.find(candidate => candidate.id === gesture.id);
      if (item?.kind === 'clip' && delta !== gesture.delta) {
        const source = draft.sources[item.source];
        if (source) onPeek(source.path, gesture.edge === 'in' ? item.in : item.out - 1, source.fps);
      }
      setGesture({ ...gesture, draft, delta });
    };

    const onUp = () => {
      if (gesture.kind === 'move') onChange(moveItem(timeline, gesture.id, gesture.point));
      if (gesture.kind === 'trim' && gesture.draft !== timeline) {
        onChange(gesture.draft);
        // Back to the timeline's own picture, at the edge that was moved.
        const moved = layoutOf(gesture.draft).find(p => p.item.id === gesture.id);
        if (moved) onSeek(gesture.edge === 'in' ? moved.start : moved.end - 1);
      }
      setGesture(null);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [gesture, timeline, playhead, pxPerFrame, snap, frameAtX, clampFrame, onSeek, onChange, onPeek]);

  const startScrub = (event: React.MouseEvent) => {
    if (event.button !== 0 || empty) return;
    onSeek(clampFrame(frameAtX(event.clientX)));
    setGesture({ kind: 'scrub' });
  };

  const selectedPlaced = placed.find(p => p.item.id === selectedId) ?? null;
  const underPlayhead = placedAt(timeline, playhead);
  const canSplit = !disabled && underPlayhead !== null && playhead > underPlayhead.start;

  const split = () => onChange(splitAt(timeline, playhead));
  const trimTo = (edge: 'in' | 'out') => {
    const result = trimToFrame(timeline, playhead, edge);
    onChange(result.timeline);
    if (result.timeline !== timeline) onSeek(result.playhead);
  };

  const sourcePaths = useMemo(() => Object.keys(timeline.sources), [timeline.sources]);
  const posterUrls = usePosters(sourcePaths, !privacyMode);
  const audioSourcePaths = useMemo(
    () => sourcePaths.filter(path => timeline.sources[path]?.hasAudio),
    [sourcePaths, timeline.sources],
  );
  const waveformRequests = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ path: string; audioIndex: number }> = [];
    const add = (path: string, audioIndex: number) => {
      const k = `${path}::${audioIndex}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push({ path, audioIndex });
      }
    };
    audioTrackList.forEach((row, rowIdx) => {
      if (!row.enabled) return;
      if (row.externalPath) {
        add(row.externalPath, row.externalStream ?? 0);
      } else {
        const ordinal = row.sourceOrdinal ?? rowIdx;
        for (const path of audioSourcePaths) add(path, ordinal);
      }
    });
    return out;
  }, [audioSourcePaths, audioTrackList]);
  const waveformMap = useWaveforms(waveformRequests);

  // Ruler labels for what is in view only: an hour at frame scale is a lot of labels.
  const { ticks, minorStepPx } = useMemo(
    () => rulerTicks(pxPerFrame, fps, viewport.left, viewport.width),
    [pxPerFrame, fps, viewport.left, viewport.width],
  );

  const moving = gesture?.kind === 'move' ? gesture : null;
  const dropMarker = moving ? withItem(timeline, moving.id, moving.point) : null;
  const trimming = gesture?.kind === 'trim' ? gesture : null;

  const clipName = (p: PlacedItem, n: number) => {
    if (p.item.kind === 'gap') return 'Gap';
    // One video cut up: its name on every clip says nothing, its number does.
    if (privacyMode || Object.keys(shown.sources).length <= 1) return `Clip ${n}`;
    return shown.sources[p.item.source]?.name ?? 'Missing source';
  };

  let clipNumber = 0;

  return (
    <div
      role="region"
      aria-label="Timeline"
      className="flex-shrink-0 flex flex-col bg-ink-900 select-none"
      onDragOver={(event) => {
        if (disabled || !onAddFiles || !event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.stopPropagation();
        setDropping(true);
      }}
      onDragLeave={() => setDropping(false)}
      onDrop={(event) => {
        setDropping(false);
        if (disabled || !onAddFiles) return;
        const files = Array.from(event.dataTransfer.files);
        if (files.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        onAddFiles?.(files.map(file => window.electronAPI.getFilePathFromFile(file)));
      }}
    >
      {/* Top vertical resize handle — drag to resize track pane, double-click to reset */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize the track pane"
        title="Drag to resize the track pane — double-click to reset height"
        onMouseDown={beginPaneResize}
        onDoubleClick={() => setCustomTrackAreaH(null)}
        className={`h-[5px] flex-shrink-0 cursor-ns-resize relative transition-colors ${
          resizingPane ? 'bg-accent-500/35' : 'hover:bg-accent-500/20'
        }`}
      >
        <span className="pointer-events-none absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-ink-800" aria-hidden="true" />
      </div>
      {/* Tools. Grouped by what they act on: what goes on, the cut at the
          playhead, the selected clip, history, then the view. */}
      {disabled && renderProgress ? (
        <div className="h-[32px] flex-shrink-0 flex items-center gap-2 pl-3 pr-3 border-b border-ink-800 bg-ink-900 text-[11px]">
          <Lock className="w-3.5 h-3.5 text-accent-400 flex-shrink-0" />
          <span className="font-medium text-accent-300">Timeline locked during render</span>
          {renderProgress.percentage !== undefined && (
            <span className="ml-auto font-mono tabular-nums text-ink-300">
              {renderProgress.percentage}%
              {renderProgress.fps ? ` · ${renderProgress.fps} fps` : ''}
            </span>
          )}
        </div>
      ) : (
      <div className="h-[32px] flex-shrink-0 flex items-center gap-1 pl-3 pr-2 border-b border-ink-800">
        {leading ?? <span className={`${LABEL} mr-2`}>Timeline</span>}

        {onAddFiles && (
          <button
            type="button"
            className={`${TOOL} px-1.5 !grid-flow-col gap-1 text-[11.5px]`}
            disabled={disabled || isAdding}
            onClick={() => onAddFiles()}
            title="Add video files to the end of the timeline — or drop them here"
          >
            <Plus className={TOOL_ICON} />
            <span>Add clips</span>
          </button>
        )}
        {loaded && onAddLoaded && (
          <button
            type="button"
            className={`${TOOL} px-1.5 !grid-flow-col gap-1 text-[11.5px] max-w-[260px]`}
            disabled={disabled || isAdding}
            onClick={onAddLoaded}
            title={`Add ${loaded.range} of the loaded video to the end of the timeline`}
          >
            <FileVideo className={TOOL_ICON} />
            <span className="truncate">Add loaded video{loaded.range !== 'all' ? ' (segment)' : ''}</span>
          </button>
        )}

        <span className="w-px h-3.5 bg-ink-750 mx-1" />

        <button
          type="button"
          className={`${TOOL} px-1.5 !grid-flow-col gap-1 text-[11px]`}
          disabled={!canSplit}
          onClick={split}
          title="Split at the playhead — Ctrl+B"
        >
          <Scissors className={TOOL_ICON} />
          <span className="hidden sm:inline">Split</span>
        </button>
        <button type="button" className={TOOL} disabled={!canSplit} onClick={() => trimTo('in')} title="Trim clip start to playhead — Shift+[">
          <ArrowLeftToLine className={TOOL_ICON} />
        </button>
        <button type="button" className={TOOL} disabled={!canSplit} onClick={() => trimTo('out')} title="Trim clip end to playhead — Shift+]">
          <ArrowRightToLine className={TOOL_ICON} />
        </button>

        <span className="w-px h-3.5 bg-ink-750 mx-1" />

        <button
          type="button"
          className={`${TOOL} px-1.5 !grid-flow-col gap-1 text-[11px]`}
          disabled={disabled || !selectedPlaced}
          onClick={() => selectedId && onChange(liftDelete(timeline, selectedId))}
          title="Delete selected clip and leave a gap — Backspace"
        >
          <Trash2 className={TOOL_ICON} />
          <span className="hidden lg:inline">Delete</span>
        </button>
        <button
          type="button"
          className={`${TOOL} px-1.5 !grid-flow-col gap-1 text-[11px]`}
          disabled={disabled || !selectedPlaced}
          onClick={() => selectedId && onChange(rippleDelete(timeline, selectedId))}
          title="Ripple delete (remove clip and close the gap) — Delete or Shift+Backspace"
        >
          <ListX className={TOOL_ICON} />
          <span className="hidden lg:inline">Ripple</span>
        </button>

        <span className="w-px h-3.5 bg-ink-750 mx-1" />

        <button type="button" className={TOOL} disabled={disabled || !canUndo} onClick={onUndo} title="Undo timeline edit — Ctrl+Z">
          <Undo className={TOOL_ICON} />
        </button>
        <button type="button" className={TOOL} disabled={disabled || !canRedo} onClick={onRedo} title="Redo timeline edit — Ctrl+Shift+Z">
          <Redo className={TOOL_ICON} />
        </button>

        <div className="flex-1 min-w-0" />

        {/* What a render of this makes. */}
        {shown.format && (
          <span
            className="hidden md:inline-flex items-baseline gap-1.5 text-[11px] font-mono tabular-nums text-ink-500 mr-2 whitespace-nowrap"
            title="Every clip is fitted to the first clip's frame and rate. Start processing renders this timeline through the filter chain."
          >
            <span className="text-ink-300">{timelineTimecode(total, fps, true)}</span>
            <span>{shown.format.width}×{shown.format.height}</span>
            <span>{shown.format.fps} fps</span>
          </span>
        )}

        <button
          type="button"
          className={`${TOOL} ${snap ? '!text-accent-400 bg-accent-500/12' : ''}`}
          aria-pressed={snap}
          onClick={() => setSnap(value => !value)}
          title={snap ? 'Snapping is on: a moved clip lands on a cut or the playhead — N' : 'Snapping is off: a moved clip lands where you drop it — N'}
        >
          <Magnet className={TOOL_ICON} />
        </button>
        <button type="button" className={TOOL} disabled={empty} onClick={() => zoomAbout(pxPerFrame * 0.6)} title="Zoom out — Ctrl+scroll">
          <ZoomOut className={TOOL_ICON} />
        </button>
        <button type="button" className={TOOL} disabled={empty} onClick={() => zoomAbout(pxPerFrame * 1.6)} title="Zoom in — Ctrl+scroll">
          <ZoomIn className={TOOL_ICON} />
        </button>
        <button type="button" className={TOOL} disabled={empty} onClick={fitAll} title="Fit the whole timeline — Shift+Z">
          <Maximize2 className={TOOL_ICON} />
        </button>
        {trailing && <span className="w-px h-3.5 bg-ink-750 mx-1" />}
        {trailing}
      </div>
      )}

      <div className="flex min-h-0 overflow-y-auto overflow-x-hidden" style={{ height: trackAreaHeight }}>
        {/* Track names, level with their tracks */}
        <div className="flex-shrink-0 border-r border-ink-800 bg-ink-900" style={{ width: GUTTER, minHeight: RULER_H + tracksHeight }}>
          <div
            style={{ height: RULER_H }}
            className="mb-[3px] px-2 flex items-center justify-between bg-ink-800 border-b border-ink-700 text-[10px] font-mono tabular-nums"
          >
            <span className="font-display text-[9px] font-semibold uppercase tracking-[0.12em] text-ink-400">Time</span>
            {!empty && <span className="text-ink-200">{timelineTimecode(playhead, fps, true)}</span>}
          </div>
          {rows.list.map(({ kind, label, row, height }) => {
            const inner = (
              <>
                <span className={`${LABEL} flex-shrink-0`}>{label}</span>
                <span className="truncate">{row.name}{row.enabled ? '' : ' · off'}</span>
                {row.isDefault && <span className="ml-auto w-[5px] h-[5px] rounded-full bg-accent-500 flex-shrink-0" title="Default track" />}
              </>
            );
            const tone = row.enabled ? 'text-ink-400' : 'text-ink-600';
            if (kind === 'video' || !onTrackClick) {
              return (
                <div key={label} style={{ height: height + ROW_GAP }} className={`flex items-center gap-1.5 px-2 min-w-0 text-[10.5px] ${tone}`} title={row.name}>
                  {inner}
                </div>
              );
            }
            const index = Number(label.slice(1)) - 1;
            const open = openTrack?.kind === kind && openTrack.index === index;
            return (
              <button
                key={label}
                type="button"
                onClick={(event) => onTrackClick(kind, index, row.name, event.currentTarget.getBoundingClientRect())}
                style={{ height: height + ROW_GAP }}
                className={`w-full flex items-center gap-1.5 px-2 min-w-0 text-[10.5px] text-left rounded-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent-500 ${
                  open ? 'bg-ink-800 text-ink-100 ring-1 ring-inset ring-accent-500/60' : `${tone} hover:bg-ink-850 hover:text-ink-200`
                }`}
                title={`${row.name}${row.enabled ? '' : ' — off, not in the output'}. Click for its settings`}
              >
                {inner}
              </button>
            );
          })}
        </div>

        <div
          ref={scrollRef}
          className={`flex-1 min-w-0 overflow-x-auto overflow-y-hidden relative ${dropping ? 'bg-accent-500/5' : ''} ${disabled ? 'opacity-60 pointer-events-none' : ''}`}
        >
          <div className="relative" style={{ width: contentWidth, height: RULER_H + tracksHeight }}>
            {/* Ruler: press or drag to move the playhead */}
            <div
              className={`absolute left-0 right-0 top-0 overflow-hidden bg-ink-800 border-b border-ink-700 transition-colors ${
                empty ? '' : 'cursor-pointer hover:bg-ink-750/90'
              }`}
              style={{ height: RULER_H }}
              onMouseDown={startScrub}
            >
              {!empty && ticks.map(tick => {
                const x = tick.frame * pxPerFrame;
                return (
                  <div key={tick.frame} className="pointer-events-none">
                    <span
                      className="absolute top-0 bottom-0 border-l border-ink-600 pl-1.5 text-[10px] leading-[22px] font-mono tabular-nums text-ink-300 whitespace-nowrap"
                      style={{ left: x }}
                    >
                      {tick.label}
                    </span>
                    {minorStepPx > 0 && (
                      <span
                        className="absolute bottom-0 h-[5px] w-px bg-ink-600/80"
                        style={{ left: x + minorStepPx }}
                        aria-hidden="true"
                      />
                    )}
                  </div>
                );
              })}
            </div>

            {/* Track ground. Pressing it moves the playhead and lets go of the selection. */}
            <div
              className="absolute left-0 right-0"
              style={{ top: RULER_H, height: tracksHeight }}
              onMouseDown={(event) => {
                if (event.button !== 0) return;
                onSelect(null);
                startScrub(event);
              }}
            >
              {rows.list.map(({ label, top, height }) => (
                <div key={label} className="absolute left-0 right-0 bg-ink-950/60" style={{ top: top - RULER_H, height }} />
              ))}
            </div>

            {empty && (
              <div className="absolute inset-0 flex items-center justify-center gap-2 text-[12px] text-ink-500 pointer-events-none" style={{ top: RULER_H }}>
                <Film className="w-4 h-4" />
                <span>
                  {dropping
                    ? 'Drop to add these clips'
                    : loaded && onAddLoaded
                      ? 'Add the loaded video or drop files here to start an edit. Until then, processing works on the loaded video as usual.'
                      : 'Load a video to cut it here.'}
                </span>
              </div>
            )}

            {placed.map(p => {
              const isClip = p.item.kind === 'clip';
              if (isClip) clipNumber += 1;
              // A clip running its own custom workflow gets a 2px teal rail (never warning amber).
              const ownWorkflow = p.item.kind === 'clip' && Boolean(p.item.workflow);
              const workflowSummary = p.item.kind === 'clip'
                ? summarizeWorkflow(p.item.workflow ?? defaultFilters, ownWorkflow)
                : null;
              const left = p.start * pxPerFrame;
              const width = Math.max(2, (p.end - p.start) * pxPerFrame);
              const selected = !disabled && p.item.id === selectedId;
              const isMoving = moving?.id === p.item.id;
              const source = p.item.kind === 'clip' ? shown.sources[p.item.source] : undefined;
              const poster = source ? posterUrls[source.path] : undefined;
              const name = clipName(p, clipNumber);
              const length = itemLength(shown, p.item);

              // Live render map state when processing — project output frames onto
              // input timeline frames so 2x interpolation / IVTC chains map accurately.
              const renderFrame = disabled && renderProgress
                ? (renderProgress.currentFrame !== undefined && renderProgress.totalFrames && renderProgress.totalFrames > 0
                    ? Math.round((renderProgress.currentFrame / renderProgress.totalFrames) * total)
                    : renderProgress.percentage !== undefined
                      ? Math.round((renderProgress.percentage / 100) * total)
                      : renderProgress.currentFrame ?? null)
                : null;
              const renderState: 'done' | 'active' | 'queued' | null = renderFrame === null
                ? null
                : renderFrame >= p.end
                  ? 'done'
                  : renderFrame >= p.start
                    ? 'active'
                    : 'queued';
              const activeRenderPct = renderState === 'active' && renderFrame !== null && length > 0
                ? Math.min(100, Math.max(0, Math.round(((renderFrame - p.start) / length) * 100)))
                : 0;

              const stepListText = workflowSummary && workflowSummary.lines.length > 0
                ? `\n${ownWorkflow ? 'Custom workflow' : 'Default workflow'}:\n${workflowSummary.lines.join('\n')}`
                : `\n${ownWorkflow ? 'Custom workflow (no enabled steps)' : 'Default workflow (no enabled steps)'}`;
              const title = p.item.kind === 'clip'
                ? `${name} · ${timelineTimecode(length, fps, true)}\nFrames ${p.item.in}–${p.item.out - 1}${stepListText}\nClick to edit scope · Drag to move · Drag edge to trim`
                : `Gap · ${timelineTimecode(length, fps, true)}\nBlack and silent. Select it and press Delete to close it`;

              const edge = (which: 'in' | 'out') => (
                <span
                  className={`absolute top-0 bottom-0 w-[7px] cursor-ew-resize z-10 group/edge ${which === 'in' ? 'left-0' : 'right-0'}`}
                  onMouseDown={(event) => {
                    if (event.button !== 0) return;
                    event.stopPropagation();
                    onSelect(p.item.id);
                    setGesture({ kind: 'trim', id: p.item.id, edge: which, x: event.clientX, draft: timeline, delta: 0 });
                  }}
                >
                  <span className={`absolute top-1 bottom-1 w-[3px] rounded-full transition-colors ${which === 'in' ? 'left-[2px]' : 'right-[2px]'} ${
                    trimming?.id === p.item.id && trimming.edge === which
                      ? 'bg-accent-300'
                      : selected ? 'bg-accent-500/70 group-hover/edge:bg-accent-300' : 'bg-transparent group-hover/edge:bg-ink-300'
                  }`} />
                </span>
              );

              const clipSurface = !isClip
                ? selected
                  ? 'border-dashed border-ink-200 bg-ink-800/60'
                  : 'border-dashed border-ink-700 hover:border-ink-600'
                : renderState === 'done'
                  ? 'bg-accent-500/14 border-accent-500/45'
                  : renderState === 'active'
                    ? 'bg-ink-850 border-accent-400 ring-1 ring-accent-500/50'
                    : renderState === 'queued'
                      ? 'bg-ink-900 border-ink-800 opacity-65'
                      : ownWorkflow
                        ? selected
                          ? 'bg-accent-500/20 border-2 border-ink-100'
                          : 'bg-accent-500/10 border-accent-500/45 hover:border-accent-500/75'
                        : selected
                          ? 'bg-ink-800 border-2 border-ink-100'
                          : 'bg-ink-850 border-ink-700 hover:border-ink-600';

              const showThumb = isClip && Boolean(poster) && width > 64 && renderState === null;
              const contentPadLeft = showThumb ? 'pl-[58px]' : 'pl-2';

              return (
                <div key={p.item.id} className={isMoving ? 'opacity-40' : ''}>
                  {/* Picture */}
                  <div
                    role="button"
                    aria-label={name}
                    aria-pressed={selected}
                    title={title}
                    className={`absolute rounded-[4px] overflow-hidden border transition-colors ${clipSurface} ${isClip ? (moving ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-pointer'}`}
                    style={{ left, width, top: RULER_H + 3, height: videoH }}
                    onMouseDown={(event) => {
                      if (event.button !== 0) return;
                      event.stopPropagation();
                      onSelect(p.item.id);
                      setGesture({ kind: 'press', id: p.item.id, x: event.clientX });
                    }}
                  >
                    {/* 2.5px solid teal top rail identifies Custom workflow cleanly without amber */}
                    {isClip && ownWorkflow && (
                      <span className="absolute top-0 inset-x-0 h-[2.5px] bg-accent-500 z-10 pointer-events-none" aria-hidden="true" />
                    )}
                    {/* Active render sweep */}
                    {renderState === 'active' && (
                      <span
                        className="absolute inset-y-0 left-0 pointer-events-none"
                        style={{
                          width: `${activeRenderPct}%`,
                          backgroundImage: 'repeating-linear-gradient(135deg, rgba(var(--accent-rgb), 0.24) 0 2px, rgba(var(--accent-rgb), 0.10) 2px 10px)',
                        }}
                      />
                    )}
                    {showThumb && poster && (
                      <img src={poster} alt="" draggable={false} className="absolute left-0 top-0 h-full w-[52px] object-cover opacity-85 border-r border-black/35 pointer-events-none" />
                    )}
                    {!isClip && (
                      <span
                        className="absolute inset-0 opacity-40 pointer-events-none"
                        style={{ backgroundImage: 'repeating-linear-gradient(135deg, rgb(var(--ink-750)) 0 1px, transparent 1px 7px)' }}
                      />
                    )}
                    {isClip && width > 46 && (
                      <div className={`relative h-full ${contentPadLeft} pr-2 py-1 flex flex-col justify-between pointer-events-none`}>
                        <div className="flex items-baseline justify-between gap-1.5 min-w-0">
                          <span className={`text-[11px] font-semibold truncate flex items-center gap-1 ${
                            selected || renderState === 'active' ? 'text-ink-50' : renderState === 'done' ? 'text-accent-300' : 'text-ink-200'
                          }`}>
                            {renderState === 'done' && <Check className="w-3 h-3 text-accent-400 flex-shrink-0" />}
                            <span className="truncate">{name}{renderState === 'active' ? ` (${activeRenderPct}%)` : ''}</span>
                          </span>
                          {width > 120 && (
                            <span className="flex-shrink-0 font-mono tabular-nums text-[9.5px] text-ink-400">
                              {timelineTimecode(length, fps, true)}
                            </span>
                          )}
                        </div>
                        {workflowSummary && width > 82 && (
                          <div className="flex items-center min-w-0">
                            <span className={`inline-flex items-center gap-1 max-w-full px-1.5 py-[1px] rounded text-[9.5px] leading-tight truncate ${
                              ownWorkflow
                                ? 'bg-accent-500/20 border border-accent-500/50 text-accent-200 font-semibold'
                                : selected
                                  ? 'bg-ink-900 border border-dashed border-accent-500/80 text-accent-300'
                                  : 'bg-ink-900/85 border border-ink-800 text-ink-400'
                            }`}>
                              {ownWorkflow && <GitBranch className="w-2.5 h-2.5 flex-shrink-0" />}
                              <span className="truncate">
                                {width >= 145
                                  ? `${ownWorkflow ? 'Custom' : 'Default'} · ${workflowSummary.short}`
                                  : ownWorkflow
                                    ? `Custom${workflowSummary.count > 0 ? ` (${workflowSummary.count})` : ''}`
                                    : 'Default'}
                              </span>
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                    {!isClip && width > 56 && (
                      <div className="relative h-full px-2 flex flex-col items-center justify-center text-center pointer-events-none">
                        <span className="text-[10.5px] font-medium text-ink-400 truncate max-w-full">
                          Gap{width > 110 ? ` · ${timelineTimecode(length, fps, true)}` : ''}
                        </span>
                        {width > 135 && (
                          <span className="text-[9px] text-ink-600 truncate max-w-full">Black &amp; silent · Del to close</span>
                        )}
                      </div>
                    )}
                    {!disabled && edge('in')}
                    {!disabled && edge('out')}
                  </div>

                  {/* Sound and subtitles: the same piece, the same length.
                      Audio tracks draw real peak waveforms sliced to [clip.in, clip.out). */}
                  {rows.list.filter(row => row.kind !== 'video').map(({ kind, audioIndex, label, row, top, height }) => {
                    const wfPath = row.externalPath ?? (p.item.kind === 'clip' ? p.item.source : null);
                    const wfOrdinal = row.externalPath ? (row.externalStream ?? 0) : (row.sourceOrdinal ?? Math.max(0, audioIndex));
                    const hasSoundForRow = Boolean(row.externalPath) || Boolean(source?.hasAudio);
                    const clipPeaks = isClip && kind === 'audio' && hasSoundForRow && row.enabled && wfPath
                      ? waveformMap[`${wfPath}::${wfOrdinal}`]
                      : undefined;
                    const startRatio = p.item.kind === 'clip' && source && source.frames > 0 ? p.item.in / source.frames : 0;
                    const endRatio = p.item.kind === 'clip' && source && source.frames > 0 ? p.item.out / source.frames : 1;
                    return (
                      <div
                        key={label}
                        className={`absolute rounded-[3px] overflow-hidden pointer-events-none ${
                          !isClip
                            ? 'border border-dashed border-ink-800'
                            : kind === 'audio' && !hasSoundForRow
                              ? 'border border-dashed border-ink-800'
                              : !row.enabled
                                ? 'bg-ink-850'
                                : selected
                                  ? 'bg-[#243633] border border-accent-500/45'
                                  : kind === 'audio'
                                    ? 'bg-[#1b2725] border border-[#2a3f3b]'
                                    : 'bg-ink-800'
                        }`}
                        style={{ left, width, top, height }}
                      >
                        {clipPeaks && width > 6 && (
                          <WaveformCanvas
                            peaks={clipPeaks}
                            startRatio={startRatio}
                            endRatio={endRatio}
                            width={width}
                            height={height}
                            selected={selected}
                          />
                        )}
                        {isClip && kind === 'audio' && !hasSoundForRow && width > 60 && (
                          <span className="absolute inset-0 px-1.5 flex items-center gap-1 text-[9px] text-ink-600">
                            <VolumeX className="w-2.5 h-2.5 flex-shrink-0" />
                            <span className="truncate">no sound</span>
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}

            {/* What a trim in progress has done, by the edge being held */}
            {trimming && (() => {
              const held = placed.find(p => p.item.id === trimming.id);
              if (!held) return null;
              const x = (trimming.edge === 'in' ? held.start : held.end) * pxPerFrame;
              const sign = trimming.delta > 0 ? '+' : '';
              return (
                <span
                  className="absolute z-30 -translate-x-1/2 px-1.5 py-[1px] rounded bg-ink-100 text-ink-950 text-[10px] font-mono tabular-nums whitespace-nowrap pointer-events-none"
                  style={{ left: Math.max(40, x), top: 1 }}
                >
                  {sign}{trimming.delta} f · {timelineTimecode(held.end - held.start, fps, true)}
                </span>
              );
            })()}

            {/* Where a moved clip will go */}
            {dropMarker !== null && (
              <span
                className="absolute z-20 w-[2px] bg-accent-300 pointer-events-none shadow-[0_0_6px_rgb(var(--accent-500))]"
                style={{ left: dropMarker * pxPerFrame - 1, top: RULER_H, height: tracksHeight }}
              />
            )}

            {/* Playhead (teal while rendering, amber when playhead & selected clip mismatch) */}
            {!empty && (() => {
              const liveFrame = disabled && renderProgress
                ? (renderProgress.currentFrame !== undefined && renderProgress.totalFrames && renderProgress.totalFrames > 0
                    ? Math.round((renderProgress.currentFrame / renderProgress.totalFrames) * total)
                    : renderProgress.percentage !== undefined
                      ? Math.round((renderProgress.percentage / 100) * total)
                      : renderProgress.currentFrame ?? playhead)
                : playhead;
              const lineColor = disabled && renderProgress
                ? 'bg-accent-400'
                : playheadWarning ? 'bg-warn-400' : 'bg-ink-100';
              return (
                <span
                  className={`absolute top-0 bottom-0 z-20 w-[1.5px] pointer-events-none ${lineColor}`}
                  style={{ left: Math.min(liveFrame, total) * pxPerFrame }}
                >
                  <span className={`absolute -left-[4px] top-0 w-[9px] h-[7px] [clip-path:polygon(0_0,100%_0,50%_100%)] ${lineColor}`} />
                </span>
              );
            })()}
          </div>
        </div>
      </div>
    </div>
  );
});
