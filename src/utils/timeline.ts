// src/utils/timeline.ts — the edit: what is on the timeline, and every way of changing it.
//
// A timeline here is a sequence, not a canvas: its items sit end to end in
// order, and where one starts is the sum of the lengths before it. That is
// the whole model, and it is what keeps editing simple to reason about —
// nothing can overlap, nothing can be lost off the end, and an edit is always
// "the list, changed".
//
// Empty time is an item too. A gap is a stretch of black and silence with a
// length, so "delete, and leave the hole" (lift) and "delete, and close up"
// (ripple) are both one-line list operations, and a gap can be selected,
// trimmed and removed like anything else.
//
// A clip is a range of a source's own frames, [in, out). Its length on the
// timeline is counted in the timeline's frames, which differ from the
// source's only when the two rates do. Everything is pure: each operation
// takes a timeline and returns another, or the same one when it changed
// nothing, which is what the undo history keys on.

import type { TimelinePlan } from '../../electron/ipc/types';
import type { Filter } from '../electron.d';

export interface TimelineSource {
  path: string;
  name: string;
  fps: number;
  /** How many frames the file has. */
  frames: number;
  width: number;
  height: number;
  hasAudio: boolean;
}

export interface ClipItem {
  kind: 'clip';
  id: string;
  /** The source's path, a key of Timeline.sources. */
  source: string;
  /** First source frame shown. */
  in: number;
  /** One past the last source frame shown. */
  out: number;
  /**
   * The clip's own workflow, run on it in place of the whole video's. Absent
   * means it uses the whole video's. Both halves of a split keep it.
   */
  workflow?: Filter[];
}

export interface GapItem {
  kind: 'gap';
  id: string;
  /** In timeline frames. */
  length: number;
}

export type TimelineItem = ClipItem | GapItem;

/** The frame every clip is fitted to, and the rate the timeline counts in. */
export interface TimelineFormat {
  width: number;
  height: number;
  fps: number;
}

export interface Timeline {
  /** Taken from the first clip put on an empty timeline; null while it is empty. */
  format: TimelineFormat | null;
  sources: Record<string, TimelineSource>;
  items: TimelineItem[];
}

export const EMPTY_TIMELINE: Timeline = { format: null, sources: {}, items: [] };

let idCounter = 0;
/** An id for a new item: unique in this session and across reloads. */
export function newItemId(): string {
  idCounter += 1;
  return `${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** Source frames per timeline frame for a clip of this source. */
function rateRatio(timeline: Timeline, source: TimelineSource | undefined): number {
  const fps = timeline.format?.fps ?? 0;
  if (!source || !(source.fps > 0) || !(fps > 0)) return 1;
  // Rates are known to two decimals; treat a hair's difference as none, so a
  // clip of the timeline's own rate is exactly its frame count long.
  return Math.abs(source.fps - fps) < 0.011 ? 1 : source.fps / fps;
}

/** How many timeline frames an item takes. */
export function itemLength(timeline: Timeline, item: TimelineItem): number {
  if (item.kind === 'gap') return Math.max(1, item.length);
  const ratio = rateRatio(timeline, timeline.sources[item.source]);
  return Math.max(1, Math.round((item.out - item.in) / ratio));
}

export interface PlacedItem {
  item: TimelineItem;
  index: number;
  /** First timeline frame. */
  start: number;
  /** One past the last. */
  end: number;
}

/** Every item with where it sits. */
export function layoutOf(timeline: Timeline): PlacedItem[] {
  let at = 0;
  return timeline.items.map((item, index) => {
    const start = at;
    at += itemLength(timeline, item);
    return { item, index, start, end: at };
  });
}

export function totalFrames(timeline: Timeline): number {
  return timeline.items.reduce((sum, item) => sum + itemLength(timeline, item), 0);
}

export function hasClips(timeline: Timeline): boolean {
  return timeline.items.some(item => item.kind === 'clip');
}

/**
 * The video an edit left from the last session cuts, to load again on start
 * so it can be rendered as it was left; null when there is nothing to cut or
 * it is not one video's edit (the editor cuts only the loaded video).
 */
export function videoToRestore(timeline: Timeline): string | null {
  const used = new Set(timeline.items.flatMap(item => (item.kind === 'clip' ? [item.source] : [])));
  return used.size === 1 ? [...used][0] : null;
}

/** The item a timeline frame falls in, or null past the end. */
export function placedAt(timeline: Timeline, frame: number): PlacedItem | null {
  return layoutOf(timeline).find(placed => frame >= placed.start && frame < placed.end) ?? null;
}

export function placedById(timeline: Timeline, id: string): PlacedItem | null {
  return layoutOf(timeline).find(placed => placed.item.id === id) ?? null;
}

/** The source frame a clip shows at `offset` timeline frames into it. */
function sourceFrameIn(timeline: Timeline, clip: ClipItem, offset: number): number {
  const length = itemLength(timeline, clip);
  const span = clip.out - clip.in;
  return Math.min(clip.in + Math.floor((offset * span) / length), clip.out - 1);
}

/** Which frame of which file a timeline frame shows; null in a gap or past the end. */
export function sourceFrameAt(timeline: Timeline, frame: number): { source: TimelineSource; frame: number } | null {
  const placed = placedAt(timeline, frame);
  if (!placed || placed.item.kind !== 'clip') return null;
  const source = timeline.sources[placed.item.source];
  if (!source) return null;
  return { source, frame: sourceFrameIn(timeline, placed.item, frame - placed.start) };
}

/**
 * Tidy a list of items into a timeline: neighbouring gaps become one, a gap
 * at the end goes (empty time after the last picture is not part of the
 * edit), sources nothing uses are dropped, and a timeline with no clips left
 * is the empty one, ready to take its format from whatever is added next.
 */
function settle(timeline: Timeline, items: TimelineItem[]): Timeline {
  const merged: TimelineItem[] = [];
  for (const item of items) {
    const last = merged[merged.length - 1];
    if (item.kind === 'gap' && last?.kind === 'gap') {
      merged[merged.length - 1] = { ...last, length: last.length + item.length };
    } else {
      merged.push(item);
    }
  }
  while (merged.length > 0 && merged[merged.length - 1].kind === 'gap') merged.pop();
  if (merged.length === 0) return EMPTY_TIMELINE;
  const used = new Set(merged.flatMap(item => item.kind === 'clip' ? [item.source] : []));
  const sources = Object.fromEntries(Object.entries(timeline.sources).filter(([path]) => used.has(path)));
  return { format: timeline.format, sources, items: merged };
}

/**
 * Put a range of a source on the timeline, at the end or before the item at
 * `index`. An empty timeline takes its frame and rate from this clip.
 */
export function addClip(
  timeline: Timeline,
  source: TimelineSource,
  range?: { in: number; out: number },
  index?: number,
): Timeline {
  if (!(source.frames > 0)) return timeline;
  const first = Math.max(0, Math.min(Math.round(range?.in ?? 0), source.frames - 1));
  const end = Math.max(first + 1, Math.min(Math.round(range?.out ?? source.frames), source.frames));
  const clip: ClipItem = { kind: 'clip', id: newItemId(), source: source.path, in: first, out: end };
  const format = timeline.format ?? { width: source.width, height: source.height, fps: source.fps };
  const at = index === undefined ? timeline.items.length : Math.max(0, Math.min(index, timeline.items.length));
  const items = [...timeline.items.slice(0, at), clip, ...timeline.items.slice(at)];
  return settle({ format, sources: { ...timeline.sources, [source.path]: source }, items }, items);
}

/** The two halves of `item` cut `offset` timeline frames in, or null when that is not inside it. */
function halves(timeline: Timeline, item: TimelineItem, offset: number): [TimelineItem, TimelineItem] | null {
  const length = itemLength(timeline, item);
  if (offset <= 0 || offset >= length) return null;
  if (item.kind === 'gap') {
    return [{ ...item, length: offset }, { kind: 'gap', id: newItemId(), length: length - offset }];
  }
  const span = item.out - item.in;
  if (span < 2) return null;
  const cut = Math.max(item.in + 1, Math.min(item.out - 1, item.in + Math.round((offset * span) / length)));
  return [{ ...item, out: cut }, { ...item, id: newItemId(), in: cut }];
}

/**
 * Give a clip its own workflow, or (undefined) put it back on the whole
 * video's. The same timeline when nothing changes.
 */
export function setClipWorkflow(timeline: Timeline, id: string, workflow: Filter[] | undefined): Timeline {
  const index = timeline.items.findIndex(item => item.id === id);
  const target = timeline.items[index];
  if (!target || target.kind !== 'clip') return timeline;
  if (target.workflow === workflow) return timeline;
  const next: ClipItem = { ...target };
  if (workflow) next.workflow = workflow; else delete next.workflow;
  const items = [...timeline.items];
  items[index] = next;
  return { ...timeline, items };
}

/**
 * Cut the item under `frame` in two there. The first half keeps the item's
 * id, so a selection stays on what is left of the playhead.
 */
export function splitAt(timeline: Timeline, frame: number): Timeline {
  const placed = placedAt(timeline, frame);
  if (!placed) return timeline;
  const parts = halves(timeline, placed.item, frame - placed.start);
  if (!parts) return timeline;
  const items = [...timeline.items];
  items.splice(placed.index, 1, ...parts);
  return { ...timeline, items };
}

/** Remove an item and close the hole: everything after it moves up. */
export function rippleDelete(timeline: Timeline, id: string): Timeline {
  if (!timeline.items.some(item => item.id === id)) return timeline;
  return settle(timeline, timeline.items.filter(item => item.id !== id));
}

/**
 * Remove a clip and leave its time empty, so nothing after it moves. A gap
 * has nothing to leave behind, so lifting one closes it.
 */
export function liftDelete(timeline: Timeline, id: string): Timeline {
  const target = timeline.items.find(item => item.id === id);
  if (!target) return timeline;
  if (target.kind === 'gap') return rippleDelete(timeline, id);
  const gap: GapItem = { kind: 'gap', id: newItemId(), length: itemLength(timeline, target) };
  return settle(timeline, timeline.items.map(item => item.id === id ? gap : item));
}

/**
 * Move one edge of an item by `delta` timeline frames (positive is later).
 * The item gets longer or shorter and everything after it follows; a clip
 * stops at the ends of its source and at one frame long.
 */
export function trimItem(timeline: Timeline, id: string, edge: 'in' | 'out', delta: number): Timeline {
  const target = timeline.items.find(item => item.id === id);
  if (!target || !delta) return timeline;
  let next: TimelineItem;
  if (target.kind === 'gap') {
    const length = Math.max(1, target.length + (edge === 'out' ? delta : -delta));
    if (length === target.length) return timeline;
    next = { ...target, length };
  } else {
    const source = timeline.sources[target.source];
    const frames = source?.frames ?? target.out;
    const moved = Math.round(delta * rateRatio(timeline, source));
    if (edge === 'in') {
      const first = Math.max(0, Math.min(target.in + moved, target.out - 1));
      if (first === target.in) return timeline;
      next = { ...target, in: first };
    } else {
      const end = Math.max(target.in + 1, Math.min(target.out + moved, frames));
      if (end === target.out) return timeline;
      next = { ...target, out: end };
    }
  }
  return { ...timeline, items: timeline.items.map(item => item.id === id ? next : item) };
}

/**
 * Cut the item under `frame` there and drop the part before it ('in') or
 * after it ('out'), closing up: the I and O of an editor. `playhead` is where
 * the same picture now sits.
 */
export function trimToFrame(timeline: Timeline, frame: number, edge: 'in' | 'out'): { timeline: Timeline; playhead: number } {
  const placed = placedAt(timeline, frame);
  if (!placed) return { timeline, playhead: frame };
  const parts = halves(timeline, placed.item, frame - placed.start);
  if (!parts) return { timeline, playhead: frame };
  const items = [...timeline.items];
  // Whichever half stays keeps the id, so the selection stays on it.
  const kept = { ...parts[edge === 'in' ? 1 : 0], id: placed.item.id };
  items.splice(placed.index, 1, kept);
  return { timeline: settle(timeline, items), playhead: edge === 'in' ? placed.start : frame };
}

/**
 * Where an item being moved could be dropped, as frames of the timeline with
 * the item taken out: every cut, both ends, and `playhead` when it is not
 * inside the item itself. Dropping on a cut slots it between two items;
 * dropping at the playhead cuts what is there and slots it into the cut.
 */
export function dropPoints(timeline: Timeline, id: string, playhead: number | null): number[] {
  const moving = placedById(timeline, id);
  if (!moving) return [];
  const rest = { ...timeline, items: timeline.items.filter(item => item.id !== id) };
  const points = new Set<number>([0]);
  for (const placed of layoutOf(rest)) points.add(placed.end);
  if (playhead !== null && (playhead <= moving.start || playhead >= moving.end)) {
    points.add(withoutItem(timeline, id, playhead));
  }
  return [...points].sort((a, b) => a - b);
}

/** A frame of the timeline as it is, on the timeline with one item taken out. */
export function withoutItem(timeline: Timeline, id: string, frame: number): number {
  const moving = placedById(timeline, id);
  if (!moving) return frame;
  if (frame <= moving.start) return frame;
  if (frame >= moving.end) return frame - (moving.end - moving.start);
  return moving.start;
}

/** The reverse: where a frame of the timeline without the item shows while it is still there. */
export function withItem(timeline: Timeline, id: string, frame: number): number {
  const moving = placedById(timeline, id);
  if (!moving) return frame;
  return frame <= moving.start ? frame : frame + (moving.end - moving.start);
}

/**
 * Move an item so that it starts at `frame` of the timeline without it. On a
 * cut it goes between the two items there; anywhere else the item under that
 * frame is cut in two around it. Time left empty by nothing is not kept:
 * moving the last clip does not leave a gap where it was.
 */
export function moveItem(timeline: Timeline, id: string, frame: number): Timeline {
  const moving = timeline.items.find(item => item.id === id);
  if (!moving) return timeline;
  const rest: Timeline = { ...timeline, items: timeline.items.filter(item => item.id !== id) };
  const total = totalFrames(rest);
  const at = Math.max(0, Math.min(Math.round(frame), total));
  let items = rest.items;
  let index = items.length;
  if (at < total) {
    const placed = placedAt(rest, at)!;
    index = placed.index;
    if (at > placed.start) {
      const parts = halves(rest, placed.item, at - placed.start);
      if (parts) {
        items = [...items];
        items.splice(placed.index, 1, ...parts);
        index = placed.index + 1;
      }
    }
  }
  const moved = [...items.slice(0, index), moving, ...items.slice(index)];
  if (moved.length === timeline.items.length && moved.every((item, i) => item === timeline.items[i])) return timeline;
  return settle(timeline, moved);
}

/** The candidate nearest `frame` within `tolerance` frames, or `frame` itself. */
export function snapFrame(frame: number, candidates: readonly number[], tolerance: number): number {
  let best = frame;
  let distance = tolerance;
  for (const candidate of candidates) {
    const d = Math.abs(candidate - frame);
    if (d <= distance) {
      best = candidate;
      distance = d;
    }
  }
  return best;
}

/** The cut before (`-1`) or after (`1`) a frame, for stepping the playhead from edit to edit. */
export function neighbouringCut(timeline: Timeline, frame: number, direction: -1 | 1): number {
  const cuts = [0, ...layoutOf(timeline).map(placed => placed.end)];
  if (direction === 1) return cuts.find(cut => cut > frame) ?? cuts[cuts.length - 1];
  return [...cuts].reverse().find(cut => cut < frame) ?? 0;
}

/** What main is asked to render (electron/timelinePlan.ts), or null with no clips. */
export function toPlan(timeline: Timeline): TimelinePlan | null {
  if (!timeline.format || !hasClips(timeline)) return null;
  return {
    width: timeline.format.width,
    height: timeline.format.height,
    fps: timeline.format.fps,
    items: timeline.items.map(item => item.kind === 'gap'
      ? { path: null, in: 0, out: 0, length: itemLength(timeline, item) }
      : {
        path: item.source,
        in: item.in,
        out: item.out,
        length: itemLength(timeline, item),
        ...(item.workflow ? { workflow: item.workflow } : {}),
      }),
  };
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const isSize = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/**
 * A saved timeline, read back. Anything that is not one — another version's
 * shape, a hand-edited value, a clip whose source went missing from the
 * record — gives the empty timeline rather than one that fails later, in a
 * render.
 */
export function parseTimeline(raw: unknown): Timeline {
  if (typeof raw !== 'object' || raw === null) return EMPTY_TIMELINE;
  const { format, sources, items } = raw as { format?: Partial<TimelineFormat> | null; sources?: unknown; items?: unknown };
  if (!format || !isSize(format.width) || !isSize(format.height) || !isSize(format.fps)) return EMPTY_TIMELINE;
  if (typeof sources !== 'object' || sources === null || !Array.isArray(items)) return EMPTY_TIMELINE;

  const known: Record<string, TimelineSource> = {};
  for (const [path, value] of Object.entries(sources as Record<string, Partial<TimelineSource> | null>)) {
    if (!value || value.path !== path || typeof value.name !== 'string') return EMPTY_TIMELINE;
    if (!isSize(value.fps) || !isSize(value.frames) || !isSize(value.width) || !isSize(value.height)) return EMPTY_TIMELINE;
    known[path] = {
      path, name: value.name, fps: value.fps, frames: value.frames,
      width: value.width, height: value.height, hasAudio: value.hasAudio === true,
    };
  }

  const read: TimelineItem[] = [];
  const seen = new Set<string>();
  for (const item of items as { kind?: unknown; id?: unknown; length?: unknown; source?: unknown; in?: unknown; out?: unknown; workflow?: unknown }[]) {
    if (!item || typeof item.id !== 'string' || !item.id || seen.has(item.id)) return EMPTY_TIMELINE;
    seen.add(item.id);
    if (item.kind === 'gap' && isCount(item.length) && item.length > 0) {
      read.push({ kind: 'gap', id: item.id, length: item.length });
    } else if (item.kind === 'clip' && typeof item.source === 'string' && known[item.source]
      && isCount(item.in) && isCount(item.out) && item.out > item.in && item.out <= known[item.source].frames) {
      const workflow = Array.isArray(item.workflow)
        && item.workflow.every(step => typeof step === 'object' && step !== null && !Array.isArray(step))
        ? item.workflow as Filter[]
        : undefined;
      read.push({ kind: 'clip', id: item.id, source: item.source, in: item.in, out: item.out, ...(workflow ? { workflow } : {}) });
    } else {
      return EMPTY_TIMELINE;
    }
  }
  return settle({ format: { width: format.width, height: format.height, fps: format.fps }, sources: known, items: read }, read);
}
