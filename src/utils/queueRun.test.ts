import { describe, it, expect } from 'vitest';
import { itemRenderInput, nextRunStep, queueRunFlags, timelineLabel, timelineRowLabel } from './queueRun';
import type { QueueItem } from '../electron.d';

const item = (id: string, status: QueueItem['status']): QueueItem => ({
  id,
  videoPath: `${id}.mp4`,
  videoName: `${id}.mp4`,
  outputPath: `${id}-out.mkv`,
  status,
  addedAt: '',
  workflow: {
    selectedModel: null, filters: [], ffmpegArgs: '', processingFormat: '', outputFormat: 'mkv',
    videoCompareArgs: '', defaultBackend: 'tensorrt', numStreams: 2,
  },
});

describe('queueRunFlags', () => {
  it('derives the panel flags from the status', () => {
    expect(queueRunFlags('idle')).toEqual({ isQueueStarted: false, isQueueStopping: false });
    expect(queueRunFlags('running')).toEqual({ isQueueStarted: true, isQueueStopping: false });
    expect(queueRunFlags('stopping')).toEqual({ isQueueStarted: true, isQueueStopping: true });
  });
});

describe('nextRunStep', () => {
  const queue = [item('a', 'completed'), item('b', 'pending'), item('c', 'pending')];

  it('starts the first pending item', () => {
    expect(nextRunStep('running', null, queue)).toEqual({ kind: 'start', item: queue[1] });
  });

  it('waits while an item renders, and does nothing unless running', () => {
    expect(nextRunStep('running', 'b', queue)).toEqual({ kind: 'wait' });
    expect(nextRunStep('stopping', null, queue)).toEqual({ kind: 'wait' });
    expect(nextRunStep('idle', null, queue)).toEqual({ kind: 'wait' });
  });

  it('finishes when nothing is left', () => {
    expect(nextRunStep('running', null, [item('a', 'completed'), item('b', 'error')])).toEqual({ kind: 'finish' });
  });
});

describe('what a queue item renders', () => {
  const timeline = {
    width: 1280, height: 720, fps: 25,
    items: [
      { path: null, in: 0, out: 10, length: 10 },
      { path: 'b.mkv', in: 0, out: 100, length: 100, workflow: [{ id: 'own' }] },
      { path: 'a.mp4', in: 200, out: 300, length: 100 },
    ],
  };

  it('is its video and segment when it carries no timeline', () => {
    const plain = item('a', 'pending');
    plain.workflow.segment = { enabled: true, startFrame: 10, endFrame: 20 };
    expect(itemRenderInput(plain)).toEqual({ sourcePath: 'a.mp4', segment: plain.workflow.segment });
  });

  it('is the edited timeline, read from its first clip\'s file, with no segment', () => {
    const edited = item('a', 'pending');
    edited.workflow.timeline = timeline;
    edited.workflow.segment = { enabled: true, startFrame: 10, endFrame: 20 };
    expect(itemRenderInput(edited)).toEqual({ sourcePath: 'b.mkv', timeline });
  });

  it('is its video when the timeline holds no clip', () => {
    const empty = item('a', 'pending');
    empty.workflow.timeline = { ...timeline, items: [timeline.items[0]] };
    expect(itemRenderInput(empty).timeline).toBeUndefined();
  });

  it('describes the timeline by its clips', () => {
    expect(timelineLabel(timeline)).toBe('Timeline: 2 clips, 1 with its own chain');
    expect(timelineLabel({ ...timeline, items: [timeline.items[2]] })).toBe('Timeline: 1 clip');
    expect(timelineRowLabel(timeline)).toBe('timeline 2 clips');
    expect(timelineRowLabel({ ...timeline, items: [timeline.items[2]] })).toBe('timeline 1 clip');
  });
});
