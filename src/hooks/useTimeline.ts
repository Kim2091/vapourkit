// src/hooks/useTimeline.ts - The window's timeline: the edit, its undo history, what is selected, and where it is saved.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { VideoInfo } from '../electron.d';
import { recordEdit, redoEdit, startEdits, undoEdit, type EditHistory } from '../utils/editHistory';
import { freshSessionOnStartup } from '../utils/startupSession';
import {
  EMPTY_TIMELINE,
  hasClips,
  parseTimeline,
  toPlan,
  totalFrames,
  type Timeline,
  type TimelineSource,
} from '../utils/timeline';

const TIMELINE_KEY = 'timeline';
const SHOW_KEY = 'showTimeline';

/** The saved timeline; the empty one on a fresh-session start or when nothing readable is saved. */
function readStoredTimeline(): Timeline {
  if (freshSessionOnStartup()) return EMPTY_TIMELINE;
  try {
    const saved = localStorage.getItem(TIMELINE_KEY);
    return saved ? parseTimeline(JSON.parse(saved)) : EMPTY_TIMELINE;
  } catch {
    return EMPTY_TIMELINE;
  }
}

function readStoredShow(): boolean {
  if (freshSessionOnStartup()) return false;
  try {
    return localStorage.getItem(SHOW_KEY) === 'true';
  } catch {
    return false;
  }
}

function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage full or blocked: the timeline still works for this session.
  }
}

/** A loaded video as a timeline source, or null when it has no frames to cut (it could not be indexed). */
export function timelineSourceOf(info: VideoInfo): TimelineSource | null {
  const size = info.resolution?.match(/(\d+)\s*[xX]\s*(\d+)/);
  if (!info.frameCount || info.frameCount <= 0 || !size) return null;
  return {
    path: info.path,
    name: info.name,
    fps: info.fps && info.fps > 0 ? info.fps : 24,
    frames: info.frameCount,
    width: Number(size[1]),
    height: Number(size[2]),
    hasAudio: info.tracks?.some(track => track.type === 'audio') ?? false,
  };
}

export function useTimeline() {
  const [history, setHistory] = useState<EditHistory<Timeline>>(() => startEdits(readStoredTimeline()));
  const [show, setShowRaw] = useState(readStoredShow);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const timeline = history.present;

  // Read by callbacks that must see the latest edit without being rebuilt by it.
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;

  // Saved with every edit. The history is not: undo is for this sitting.
  useEffect(() => {
    store(TIMELINE_KEY, JSON.stringify(timeline));
  }, [timeline]);

  const setShow = useCallback((next: boolean) => {
    setShowRaw(next);
    store(SHOW_KEY, String(next));
  }, []);

  /** An edit: the timeline it produced, as a step undo can go back over. */
  const apply = useCallback((next: Timeline | ((current: Timeline) => Timeline)) => {
    setHistory(current => recordEdit(current, typeof next === 'function' ? next(current.present) : next));
  }, []);

  const undo = useCallback(() => setHistory(undoEdit), []);
  const redo = useCallback(() => setHistory(redoEdit), []);

  const selected = selectedId !== null && timeline.items.some(item => item.id === selectedId) ? selectedId : null;
  const plan = useMemo(() => toPlan(timeline), [timeline]);
  const frames = useMemo(() => totalFrames(timeline), [timeline]);

  return {
    timeline,
    getTimeline: useCallback(() => timelineRef.current, []),
    apply,
    undo,
    redo,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    selectedId: selected,
    select: setSelectedId,
    show,
    setShow,
    /** What a render is asked for; null while there are no clips. */
    plan,
    frames,
    hasClips: hasClips(timeline),
  };
}

export type TimelineController = ReturnType<typeof useTimeline>;
