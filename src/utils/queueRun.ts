// src/utils/queueRun.ts - Where a queue run is, and what it does next.

import type { QueueItem, SegmentSelection } from '../electron.d';
import type { TimelinePlan } from '../../electron/ipc/types';

/** Idle; running (one item at a time); or stopping, after Stop and until the running item has ended. */
export type QueueRunStatus = 'idle' | 'running' | 'stopping';

/** The flags the queue panel and action bar read. */
export function queueRunFlags(status: QueueRunStatus) {
  return {
    isQueueStarted: status !== 'idle',
    isQueueStopping: status === 'stopping',
  };
}

/** What a run does now: wait for the item rendering, start the next pending one, or finish. */
export function nextRunStep(
  status: QueueRunStatus,
  runningItemId: string | null,
  queue: QueueItem[],
): { kind: 'wait' } | { kind: 'start'; item: QueueItem } | { kind: 'finish' } {
  if (status !== 'running' || runningItemId !== null) return { kind: 'wait' };
  const item = queue.find(candidate => candidate.status === 'pending');
  return item ? { kind: 'start', item } : { kind: 'finish' };
}

/**
 * What a queue item renders: its edited timeline when it carries one, read
 * from the first clip's file as Start does, with no segment; otherwise its
 * video and segment.
 */
export function itemRenderInput(item: Pick<QueueItem, 'videoPath' | 'workflow'>): {
  sourcePath: string;
  segment?: SegmentSelection;
  timeline?: TimelinePlan;
} {
  const timeline = item.workflow.timeline;
  const source = timeline?.items.find(clip => clip.path !== null)?.path;
  if (timeline && source) return { sourcePath: source, timeline };
  return { sourcePath: item.videoPath, segment: item.workflow.segment };
}

/** How the queue describes an edited timeline: its clips, and how many run their own chain. */
export function timelineLabel(timeline: TimelinePlan): string {
  const clips = timeline.items.filter(clip => clip.path !== null).length;
  const custom = timeline.items.filter(clip => clip.path !== null && clip.workflow).length;
  return `Timeline: ${clips} clip${clips === 1 ? '' : 's'}${custom ? `, ${custom} with its own chain` : ''}`;
}

/** The short form for a queue row: "timeline 3 clips". */
export function timelineRowLabel(timeline: TimelinePlan): string {
  const clips = timeline.items.filter(clip => clip.path !== null).length;
  return `timeline ${clips} clip${clips === 1 ? '' : 's'}`;
}
