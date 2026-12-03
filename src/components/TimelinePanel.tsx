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
  ArrowLeftToLine, ArrowRightToLine, ListX, FileVideo,
} from 'lucide-react';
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
}

const GUTTER = 150;
const RULER_H = 20;
const VIDEO_H = 46;
const AUDIO_H = 14;
const SUBTITLE_H = 12;
/** Space between rows. */
const ROW_GAP = 6;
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

type Gesture =
  | { kind: 'scrub' }
  | { kind: 'press'; id: string; x: number }
  | { kind: 'move'; id: string; point: number }
  | { kind: 'trim'; id: string; edge: 'in' | 'out'; x: number; draft: Timeline; delta: number };

export const TimelinePanel = memo<TimelinePanelProps>(({
  timeline, selectedId, playhead, disabled, privacyMode, canUndo, canRedo, loaded = null, isAdding = false,
  onSelect, onChange, onSeek, onPeek, onAddLoaded, onAddFiles, onUndo, onRedo, tracks, leading, trailing,
  onTrackClick, openTrack = null,
}: TimelinePanelProps) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ width: 0, left: 0 });
  /** Pixels per timeline frame; null until the first fit. */
  const [zoom, setZoom] = useState<number | null>(null);
  const [snap, setSnap] = useState(true);
  const [gesture, setGesture] = useState<Gesture | null>(null);
  const [dropping, setDropping] = useState(false);

  // What is drawn: the edit, or the one a trim in progress would make.
  const shown = gesture?.kind === 'trim' ? gesture.draft : timeline;
  const placed = useMemo(() => layoutOf(shown), [shown]);
  const total = useMemo(() => totalFrames(shown), [shown]);
  const fps = shown.format?.fps ?? 24;
  const empty = timeline.items.length === 0;

  // The rows under the ruler: the picture, then each sound, then each set of
  // subtitles, every one cut where the picture is. Without the video's tracks
  // there is one sound row, the clip's own.
  const rows = useMemo(() => {
    const audio = tracks?.audio.length ? tracks.audio : [{ name: 'Sound', enabled: true }];
    const list: { kind: 'video' | 'audio' | 'subtitle'; label: string; row: TrackRow; height: number; top: number }[] = [];
    let top = RULER_H + 3;
    const push = (kind: 'video' | 'audio' | 'subtitle', label: string, row: TrackRow, height: number) => {
      list.push({ kind, label, row, height, top });
      top += height + ROW_GAP;
    };
    push('video', 'V1', { name: 'Video', enabled: true }, VIDEO_H);
    audio.forEach((row, at) => push('audio', `A${at + 1}`, row, AUDIO_H));
    (tracks?.subtitles ?? []).forEach((row, at) => push('subtitle', `S${at + 1}`, row, SUBTITLE_H));
    return { list, height: top - RULER_H };
  }, [tracks]);
  const tracksHeight = rows.height;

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

  // Ruler labels for what is in view only: an hour at frame scale is a lot of labels.
  const ticks = useMemo(() => {
    const stepSeconds = rulerStep(pxPerFrame, fps);
    const stepFrames = stepSeconds === 0 ? Math.max(1, Math.ceil(76 / pxPerFrame)) : stepSeconds * fps;
    const first = Math.max(0, Math.floor(viewport.left / pxPerFrame / stepFrames) - 1);
    const last = Math.ceil((viewport.left + viewport.width) / pxPerFrame / stepFrames) + 1;
    const out: { frame: number; label: string }[] = [];
    for (let i = first; i <= last; i++) {
      const frame = Math.round(i * stepFrames);
      out.push({ frame, label: timelineTimecode(frame, fps, stepSeconds === 0) });
    }
    return out;
  }, [pxPerFrame, fps, viewport.left, viewport.width]);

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
      className="flex-shrink-0 flex flex-col bg-ink-900 border-t border-ink-800 select-none"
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
      {/* Tools. Grouped by what they act on: what goes on, the cut at the
          playhead, the selected clip, history, then the view. */}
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

        <button type="button" className={TOOL} disabled={!canSplit} onClick={split} title="Split at the playhead — Ctrl+B">
          <Scissors className={TOOL_ICON} />
        </button>
        <button type="button" className={TOOL} disabled={!canSplit} onClick={() => trimTo('in')} title="Trim the start of the clip to the playhead — Shift+[">
          <ArrowLeftToLine className={TOOL_ICON} />
        </button>
        <button type="button" className={TOOL} disabled={!canSplit} onClick={() => trimTo('out')} title="Trim the end of the clip to the playhead — Shift+]">
          <ArrowRightToLine className={TOOL_ICON} />
        </button>

        <span className="w-px h-3.5 bg-ink-750 mx-1" />

        <button
          type="button"
          className={TOOL}
          disabled={disabled || !selectedPlaced}
          onClick={() => selectedId && onChange(liftDelete(timeline, selectedId))}
          title="Remove the selected clip and leave a gap — Backspace"
        >
          <Trash2 className={TOOL_ICON} />
        </button>
        <button
          type="button"
          className={TOOL}
          disabled={disabled || !selectedPlaced}
          onClick={() => selectedId && onChange(rippleDelete(timeline, selectedId))}
          title="Remove the selected clip and close the gap — Delete or Shift+Backspace"
        >
          <ListX className={TOOL_ICON} />
        </button>

        <span className="w-px h-3.5 bg-ink-750 mx-1" />

        <button type="button" className={TOOL} disabled={disabled || !canUndo} onClick={onUndo} title="Undo the last edit — Ctrl+Z">
          <Undo className={TOOL_ICON} />
        </button>
        <button type="button" className={TOOL} disabled={disabled || !canRedo} onClick={onRedo} title="Redo — Ctrl+Shift+Z">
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

      <div className="flex min-h-0">
        {/* Track names, level with their tracks */}
        <div className="flex-shrink-0 border-r border-ink-800 bg-ink-900" style={{ width: GUTTER }}>
          <div style={{ height: RULER_H + 3 }} className="border-b border-ink-800" />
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
              className={`absolute left-0 right-0 top-0 overflow-hidden border-b border-ink-800 ${empty ? '' : 'cursor-pointer'}`}
              style={{ height: RULER_H }}
              onMouseDown={startScrub}
            >
              {!empty && ticks.map(tick => (
                <span
                  key={tick.frame}
                  className="absolute top-0 bottom-0 border-l border-ink-750 pl-1 text-[9.5px] leading-[19px] font-mono tabular-nums text-ink-500 pointer-events-none whitespace-nowrap"
                  style={{ left: tick.frame * pxPerFrame }}
                >
                  {tick.label}
                </span>
              ))}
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
              // A clip running its own workflow is told apart at a glance.
              const ownWorkflow = p.item.kind === 'clip' && Boolean(p.item.workflow);
              const left = p.start * pxPerFrame;
              const width = Math.max(2, (p.end - p.start) * pxPerFrame);
              const selected = p.item.id === selectedId;
              const isMoving = moving?.id === p.item.id;
              const source = p.item.kind === 'clip' ? shown.sources[p.item.source] : undefined;
              const poster = source ? posterUrls[source.path] : undefined;
              const name = clipName(p, clipNumber);
              const length = itemLength(shown, p.item);
              const title = p.item.kind === 'clip'
                ? `${name}\nFrames ${p.item.in}–${p.item.out - 1} of the source · ${timelineTimecode(length, fps, true)} on the timeline\nDrag to move, drag an edge to trim`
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

              return (
                <div key={p.item.id} className={isMoving ? 'opacity-40' : ''}>
                  {/* Picture */}
                  <div
                    role="button"
                    aria-label={name}
                    aria-pressed={selected}
                    title={title}
                    className={`absolute rounded-[3px] overflow-hidden border ${
                      isClip
                        ? ownWorkflow
                          ? selected
                            ? 'bg-[#e0a458]/25 border-[#e0a458]'
                            : 'bg-[#e0a458]/12 border-[#e0a458]/45 hover:border-[#e0a458]/70'
                          : selected
                            ? 'bg-accent-500/25 border-accent-400'
                            : 'bg-accent-500/12 border-accent-500/35 hover:border-accent-500/60'
                        : selected
                          ? 'border-dashed border-ink-400 bg-ink-800/60'
                          : 'border-dashed border-ink-700 hover:border-ink-600'
                    } ${isClip ? (moving ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-pointer'}`}
                    style={{ left, width, top: RULER_H + 3, height: VIDEO_H }}
                    onMouseDown={(event) => {
                      if (event.button !== 0) return;
                      event.stopPropagation();
                      onSelect(p.item.id);
                      setGesture({ kind: 'press', id: p.item.id, x: event.clientX });
                    }}
                  >
                    {isClip && poster && width > 54 && (
                      <img src={poster} alt="" draggable={false} className="absolute left-0 top-0 h-full w-auto opacity-80 pointer-events-none" />
                    )}
                    {!isClip && (
                      <span
                        className="absolute inset-0 opacity-40 pointer-events-none"
                        style={{ backgroundImage: 'repeating-linear-gradient(135deg, rgb(var(--ink-750)) 0 1px, transparent 1px 7px)' }}
                      />
                    )}
                    {width > 46 && (
                      <span className={`absolute left-0 right-0 bottom-0 px-1.5 py-[2px] flex items-baseline gap-1.5 text-[10.5px] leading-tight pointer-events-none ${
                        isClip ? 'bg-ink-950/70 text-ink-200' : 'text-ink-500'
                      }`}>
                        <span className="truncate">{name}</span>
                        {ownWorkflow && width > 110 && (
                          <span className="flex-shrink-0 text-[9.5px] text-[#e0a458]">own workflow</span>
                        )}
                        {width > 150 && (
                          <span className="ml-auto flex-shrink-0 font-mono tabular-nums text-[9.5px] text-ink-400">
                            {timelineTimecode(length, fps, true)}
                          </span>
                        )}
                      </span>
                    )}
                    {edge('in')}
                    {edge('out')}
                  </div>

                  {/* Sound and subtitles: the same piece, the same length, quiet.
                      They follow the picture's cuts; only the picture carries colour. */}
                  {rows.list.filter(row => row.kind !== 'video').map(({ kind, label, row, top, height }) => (
                    <div
                      key={label}
                      className={`absolute rounded-[2px] pointer-events-none ${
                        !isClip
                          ? 'border border-dashed border-ink-800'
                          : kind === 'audio' && !source?.hasAudio
                            ? 'border border-dashed border-ink-800'
                            : !row.enabled
                              ? 'bg-ink-850'
                              : selected ? 'bg-ink-700' : kind === 'audio' ? 'bg-[#2a3a37]' : 'bg-ink-800'
                      }`}
                      style={{ left, width, top, height }}
                    >
                      {isClip && kind === 'audio' && !source?.hasAudio && width > 60 && (
                        <span className="absolute inset-0 px-1.5 flex items-center gap-1 text-[9px] text-ink-600">
                          <VolumeX className="w-2.5 h-2.5 flex-shrink-0" />
                          <span className="truncate">no sound</span>
                        </span>
                      )}
                    </div>
                  ))}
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

            {/* Playhead */}
            {!empty && (
              <span
                className="absolute top-0 bottom-0 z-20 w-px bg-ink-100 pointer-events-none"
                style={{ left: Math.min(playhead, total) * pxPerFrame }}
              >
                <span className="absolute -left-[4px] top-0 w-[9px] h-[7px] bg-ink-100 [clip-path:polygon(0_0,100%_0,50%_100%)]" />
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
