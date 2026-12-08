import { describe, it, expect } from 'vitest';
import {
  isAutoOutputPath,
  isVideoQueued,
  newQueueItems,
  outputPathFor,
  uniqueOutputPath,
  withExtension,
  withItemWorkflow,
  withPendingWorkflows,
  type QueueEntry,
} from './queueOutputPath';
import { projectOutputOverride, type QueueSession } from './projectSnapshot';
import type { Filter, QueueItem } from '../electron.d';

const model = (modelPath: string): Filter =>
  ({ id: modelPath, enabled: true, filterType: 'aiModel', preset: 'AI Model', code: '', order: 0, modelPath });

const beside = { defaultOutputFolder: null, descriptive: true };
const inFolder = { defaultOutputFolder: 'D:\\out', descriptive: true };

const workflow = (filters: Filter[] = [model('C:/m/2x-AnimeSharp.onnx')], outputFormat = 'mkv'): QueueItem['workflow'] => ({
  selectedModel: null,
  filters,
  ffmpegArgs: '',
  processingFormat: 'vs.YUV420P8',
  outputFormat,
  videoCompareArgs: '-W',
  defaultBackend: 'tensorrt',
  numStreams: 2,
});

const entry = (id: string, outputPath: string, extra: Partial<QueueEntry> = {}): QueueEntry => ({
  id,
  videoPath: 'C:\\v\\ep.mp4',
  videoName: 'ep.mp4',
  outputPath,
  status: 'pending',
  addedAt: '',
  workflow: workflow(),
  ...extra,
});

describe('outputPathFor', () => {
  it('names the output from the chain, or "processed" when descriptive naming is off', () => {
    const wf = { filters: [model('C:/m/2x-AnimeSharp.onnx')], outputFormat: 'mkv' };
    expect(outputPathFor('C:/v/ep.01.mp4', wf, beside)).toBe('C:/v/ep.01-2xanimesharp.mkv');
    expect(outputPathFor('C:/v/ep.01.mp4', wf, { ...beside, descriptive: false })).toBe('C:/v/ep.01-processed.mkv');
  });

  it('puts the output in the default output folder when there is one', () => {
    const wf = { filters: [], outputFormat: 'mp4' };
    expect(outputPathFor('C:\\v\\ep.01.mkv', wf, inFolder)).toBe('D:\\out\\ep.01-processed.mp4');
    expect(outputPathFor('C:/v/ep.mkv', wf, { ...inFolder, defaultOutputFolder: '/srv/out/' })).toBe('/srv/out/ep-processed.mp4');
  });

  it('mentions the output resolution and frame rate once they are known', () => {
    const wf = { filters: [model('C:/m/2x-AnimeSharp.onnx')], outputFormat: 'mkv' };
    const video = { path: 'C:/v/ep.mp4', resolution: '1920x1080', outputResolution: '3840x2160', fps: 24, outputFps: 48 };
    expect(outputPathFor(video, wf, beside)).toBe('C:/v/ep-2xanimesharp_2160p_48fps.mkv');
  });

  it('keeps a dotted folder name when the file has no extension', () => {
    expect(outputPathFor('C:\\v.1\\clip', { filters: [], outputFormat: 'mkv' }, beside)).toBe('C:\\v.1\\clip-processed.mkv');
  });
});

describe('withExtension', () => {
  it('swaps or adds the extension', () => {
    expect(withExtension('C:\\v\\out.mp4', 'mkv')).toBe('C:\\v\\out.mkv');
    expect(withExtension('C:\\v.1\\out', 'mkv')).toBe('C:\\v.1\\out.mkv');
  });
});

describe('uniqueOutputPath', () => {
  it('keeps a path nobody else writes to', () => {
    expect(uniqueOutputPath('C:/v/a-x.mkv', ['C:/v/b-x.mkv'])).toBe('C:/v/a-x.mkv');
  });

  it('numbers a taken path before its extension, case-insensitively', () => {
    expect(uniqueOutputPath('C:/v/a-x.mkv', ['c:/V/A-X.mkv', 'C:/v/a-x-2.mkv'])).toBe('C:/v/a-x-3.mkv');
  });

  it('handles dots in folder names and paths without an extension', () => {
    expect(uniqueOutputPath('C:/v.1/out', ['C:/v.1/out'])).toBe('C:/v.1/out-2');
    expect(uniqueOutputPath('C:\\v.1\\out.mp4', ['C:\\v.1\\out.mp4'])).toBe('C:\\v.1\\out-2.mp4');
  });
});

describe('isAutoOutputPath', () => {
  it('follows the flag when the item has one', () => {
    expect(isAutoOutputPath(entry('a', 'C:\\anything.mkv', { customOutputPath: false }), beside)).toBe(true);
    expect(isAutoOutputPath(entry('a', 'C:\\v\\ep-2xanimesharp.mkv', { customOutputPath: true }), beside)).toBe(false);
  });

  it('recognises an older item named in the default output folder', () => {
    expect(isAutoOutputPath(entry('a', 'D:\\out\\ep-2xanimesharp.mkv'), inFolder)).toBe(true);
  });

  it('recognises an older item named beside its source, and a numbered duplicate', () => {
    expect(isAutoOutputPath(entry('a', 'C:\\v\\ep-2xanimesharp.mkv'), inFolder)).toBe(true);
    expect(isAutoOutputPath(entry('a', 'C:\\v\\ep-2xanimesharp-3.mkv'), beside)).toBe(true);
  });

  it('treats any other name on an older item as chosen', () => {
    expect(isAutoOutputPath(entry('a', 'C:\\v\\my render.mkv'), inFolder)).toBe(false);
  });
});

describe('withItemWorkflow', () => {
  const sharp = [model('C:/m/1x-Sharp.onnx')];

  it('renames an automatically named item to follow its chain, clear of other items', () => {
    const queue = [
      entry('a', 'D:\\out\\ep-2xanimesharp.mkv'),
      entry('b', 'D:\\out\\ep-2xanimesharp-2.mkv'),
      entry('c', 'D:\\out\\ep-1xsharp.mkv', { customOutputPath: false, workflow: workflow(sharp) }),
    ];
    const next = withItemWorkflow(queue, 'b', { filters: sharp }, inFolder);
    expect(next[1].outputPath).toBe('D:\\out\\ep-1xsharp-2.mkv');
    expect(next[1].customOutputPath).toBe(false);
    expect(next[1].workflow.filters).toEqual(sharp);
    expect(next[0]).toBe(queue[0]);
  });

  it('keeps a chosen path, apart from a new output format\'s extension', () => {
    const queue = [entry('a', 'E:\\keep\\mine.mkv', { customOutputPath: true })];
    expect(withItemWorkflow(queue, 'a', { filters: sharp }, inFolder)[0].outputPath).toBe('E:\\keep\\mine.mkv');
    expect(withItemWorkflow(queue, 'a', { outputFormat: 'mp4' }, inFolder)[0].outputPath).toBe('E:\\keep\\mine.mp4');
  });

  it('leaves an item that has started alone', () => {
    const queue = [entry('a', 'C:\\v\\ep-2xanimesharp.mkv', { status: 'processing' })];
    expect(withItemWorkflow(queue, 'a', { filters: sharp }, beside)).toEqual(queue);
  });
});

describe('newQueueItems', () => {
  it('names each new video automatically, clear of files other items write', () => {
    const queue = [entry('a', 'D:\\out\\ep-2xanimesharp.mkv', { status: 'completed' })];
    const { items, skipped } = newQueueItems(queue, ['C:\\v\\ep.mp4', 'C:/w/other.mov'], workflow(), inFolder);
    expect(skipped).toBe(0);
    expect(items.map(item => item.outputPath)).toEqual(['D:\\out\\ep-2xanimesharp-2.mkv', 'D:\\out\\other-2xanimesharp.mkv']);
    expect(items.map(item => item.videoName)).toEqual(['ep.mp4', 'other.mov']);
    expect(items.every(item => item.customOutputPath === false)).toBe(true);
  });

  it('skips a video already waiting', () => {
    const { items, skipped } = newQueueItems([entry('a', 'x.mkv')], ['c:\\V\\EP.mp4'], workflow(), beside);
    expect(items).toEqual([]);
    expect(skipped).toBe(1);
  });

  it('keeps the path the window shows, and whether the user chose it', () => {
    const chosen = newQueueItems([], ['C:\\v\\ep.mp4'], workflow(), beside, { path: 'E:\\mine.mkv', custom: true }).items[0];
    expect(chosen.outputPath).toBe('E:\\mine.mkv');
    expect(chosen.customOutputPath).toBe(true);
    const named = newQueueItems([], ['C:\\v\\ep.mp4'], workflow(), beside, { path: 'C:\\v\\ep-2xanimesharp_2160p.mkv', custom: false }).items[0];
    expect(named.outputPath).toBe('C:\\v\\ep-2xanimesharp_2160p.mkv');
    expect(named.customOutputPath).toBe(false);
  });

  it('copies the workflow rather than sharing it', () => {
    const wf = workflow();
    const [item] = newQueueItems([], ['C:\\v\\ep.mp4'], wf, beside).items;
    expect(item.workflow.filters).not.toBe(wf.filters);
    expect(item.workflow.filters).toEqual(wf.filters);
  });
});

describe('projectOutputOverride', () => {
  const settings = { filters: [model('C:/m/2x-AnimeSharp.onnx')], outputFormat: 'mkv' };
  const video = { path: 'C:/v/ep.mp4' };
  const session = (extra: Partial<QueueSession>): QueueSession => ({ videoPath: video.path, outputPath: null, ...extra });

  it('uses the kept choice', () => {
    expect(projectOutputOverride(session({ outputPath: 'C:/v/ep-2xanimesharp.mkv', outputPathOverride: 'E:/x.mkv' }), video, settings, beside)).toBe('E:/x.mkv');
    expect(projectOutputOverride(session({ outputPath: 'E:/x.mkv', outputPathOverride: null }), video, settings, beside)).toBeNull();
  });

  it('reads an older record\'s path as chosen only when it is not the automatic name', () => {
    expect(projectOutputOverride(session({ outputPath: 'C:/v/ep-2xanimesharp.mkv' }), video, settings, beside)).toBeNull();
    expect(projectOutputOverride(session({ outputPath: 'E:/mine.mkv' }), video, settings, beside)).toBe('E:/mine.mkv');
  });
});

describe('batch settings snapshots', () => {
  it('inherits preselected settings independently for every newly added video', () => {
    const settings = { ...workflow(), encoding: { mode: 'simple' as const, simple: { codec: 'h264' as const, encoder: 'software' as const, preset: 'medium' as const, quality: 22 }, customArgs: '' } };
    const { items } = newQueueItems([], ['C:/one.mkv', 'C:/two.mkv'], settings, beside);
    settings.encoding.simple.quality = 10;
    expect(items.map(item => item.workflow.encoding?.simple.quality)).toEqual([22, 22]);
    items[0].workflow.encoding!.simple.quality = 30;
    expect(items[1].workflow.encoding?.simple.quality).toBe(22);
  });
  it('applies later settings to all pending jobs, preserving running/finished jobs and unique outputs', () => {
    const queue = [entry('one', 'C:/v/one.mkv'), entry('two', 'C:/v/two.mkv'), entry('running', 'C:/v/running.mkv', { status: 'processing' }), entry('done', 'C:/v/done.mkv', { status: 'completed' })];
    const settings = workflow([], 'mp4'); settings.numStreams = 4;
    const result = withPendingWorkflows(queue, settings, beside);
    expect(result[0].workflow).toEqual(settings); expect(result[1].workflow).toEqual(settings);
    expect(result[0].workflow).not.toBe(result[1].workflow);
    expect(result[2]).toBe(queue[2]); expect(result[3]).toBe(queue[3]);
    expect(new Set(result.map(item => item.outputPath)).size).toBe(4);
  });
});

describe('an item queued as an edited timeline', () => {
  const timeline = {
    width: 1920, height: 1080, fps: 23.98,
    items: [
      { path: 'C:\\v\\ep.mp4', in: 0, out: 100, length: 100 },
      { path: null, in: 0, out: 24, length: 24 },
      { path: 'C:\\v\\ep.mp4', in: 500, out: 700, length: 200, workflow: [{ id: 'own' }] },
    ],
  };
  const withTimeline = (id: string, outputPath: string) => entry(id, outputPath, { workflow: { ...workflow(), timeline } });

  it('keeps its timeline when its settings are edited', () => {
    const queue = [withTimeline('a', 'C:\\v\\ep-2xanimesharp.mkv')];
    // An edit in the window patches the item with the settings it shows, which carry no timeline.
    const edited = withItemWorkflow(queue, 'a', { ...workflow([model('C:/m/1x-Sharp.onnx')]), segment: undefined }, beside);
    expect(edited[0].workflow.timeline).toEqual(timeline);
    expect(edited[0].workflow.filters[0].modelPath).toBe('C:/m/1x-Sharp.onnx');
  });

  it('keeps its own timeline when settings are applied to every pending item', () => {
    const queue = [withTimeline('a', 'C:/v/a.mkv'), entry('b', 'C:/v/b.mkv', { videoPath: 'C:/v/b.mp4' })];
    const result = withPendingWorkflows(queue, workflow([], 'mp4'), beside);
    expect(result[0].workflow.timeline).toEqual(timeline);
    expect(result[0].workflow.outputFormat).toBe('mp4');
    expect(result[1].workflow.timeline).toBeUndefined();
  });

  it('is a snapshot: later edits of the timeline do not reach it', () => {
    const plan = structuredClone(timeline);
    const { items } = newQueueItems([], ['C:\\v\\ep.mp4'], { ...workflow(), timeline: plan }, beside);
    plan.items[0].out = 50;
    expect(items[0].workflow.timeline?.items[0].out).toBe(100);
  });

  it('is not added again while its video waits in the queue', () => {
    const queue = [entry('a', 'C:/v/a.mkv'), entry('done', 'C:/v/d.mkv', { videoPath: 'C:\\v\\done.mp4', status: 'completed' })];
    expect(isVideoQueued(queue, 'C:\\v\\ep.mp4')).toBe(true);
    expect(isVideoQueued(queue, 'C:\\v\\done.mp4')).toBe(false);
    expect(newQueueItems(queue, ['C:\\v\\ep.mp4'], { ...workflow(), timeline }, beside).skipped).toBe(1);
  });
});

describe('added track files stay with their video', () => {
  const withTracks = (): QueueItem['workflow'] => ({
    ...workflow(),
    encoding: {
      mode: 'simple',
      simple: { codec: 'h264', encoder: 'software', preset: 'medium', quality: 18 },
      customArgs: '',
      audioTracks: [0],
      audioTrackRules: [{ ordinal: 0, enabled: true, action: 'inherit', title: 'Director', delayMs: 80 }],
      externalTracks: [{ id: 's1', type: 'subtitle', path: 'C:\\v\\ep.en.srt', enabled: true }],
      subtitleTrackOrder: ['ext:s1'],
      tracksSource: 'C:\\v\\ep.mp4',
    },
  });

  it('keeps them on the item for the video they were added to, and drops them from the others', () => {
    const { items } = newQueueItems([], ['c:\\V\\EP.mp4', 'C:\\v\\other.mp4'], withTracks(), beside);
    expect(items[0].workflow.encoding?.externalTracks).toHaveLength(1);
    expect(items[0].workflow.encoding?.audioTrackRules?.[0].title).toBe('Director');
    expect(items[1].workflow.encoding?.externalTracks).toBeUndefined();
    expect(items[1].workflow.encoding?.audioTrackRules).toEqual([{ ordinal: 0, enabled: true, action: 'inherit' }]);
    expect(items[1].workflow.encoding?.audioTracks).toEqual([0]);
    expect(items[1].workflow.encoding?.tracksSource).toBe('C:\\v\\other.mp4');
  });

  it('applies settings to pending items the same way', () => {
    const queue = [entry('ep', 'C:/v/ep-out.mkv'), entry('other', 'C:/v/other-out.mkv', { videoPath: 'C:\\v\\other.mp4', videoName: 'other.mp4' })];
    const result = withPendingWorkflows(queue, withTracks(), beside);
    expect(result[0].workflow.encoding?.externalTracks).toHaveLength(1);
    expect(result[1].workflow.encoding?.externalTracks).toBeUndefined();
  });
});
