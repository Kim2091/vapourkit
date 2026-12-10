import { describe, expect, it } from 'vitest';
import {
  addClip,
  dropPoints,
  EMPTY_TIMELINE,
  hasClips,
  itemLength,
  layoutOf,
  liftDelete,
  moveItem,
  neighbouringCut,
  parseTimeline,
  rippleDelete,
  snapFrame,
  sourceFrameAt,
  splitAt,
  toPlan,
  totalFrames,
  trimItem,
  trimToFrame,
  withItem,
  withoutItem,
  type Timeline,
  videoToRestore,
  type TimelineSource,
} from './timeline';
import { MAX_EDIT_HISTORY, recordEdit, redoEdit, startEdits, undoEdit } from './editHistory';

const source = (name: string, over: Partial<TimelineSource> = {}): TimelineSource => ({
  path: `/videos/${name}.mkv`, name: `${name}.mkv`, fps: 24, frames: 240, width: 1920, height: 1080, hasAudio: true, ...over,
});
const A = source('a');
const B = source('b');
const C = source('c', { fps: 30, frames: 300, width: 1280, height: 720, hasAudio: false });

/** a (100 frames), b (50), a again (40). */
const three = (): Timeline => {
  let t = addClip(EMPTY_TIMELINE, A, { in: 0, out: 100 });
  t = addClip(t, B, { in: 10, out: 60 });
  return addClip(t, A, { in: 200, out: 240 });
};
/** The three with the middle clip lifted out: a, a 50-frame gap, a. */
const holed = (): Timeline => {
  const t = three();
  return liftDelete(t, t.items[1].id);
};
/** What is on the timeline, as text: a source letter or "gap", with its timeline range. */
const shape = (t: Timeline) => layoutOf(t).map(({ item, start, end }) =>
  `${item.kind === 'gap' ? 'gap' : t.sources[item.source].name[0]}:${start}-${end}`).join(' ');
const ids = (t: Timeline) => t.items.map(item => item.id);

describe('putting clips on the timeline', () => {
  it('lays them end to end', () => {
    const t = three();
    expect(shape(t)).toBe('a:0-100 b:100-150 a:150-190');
    expect(totalFrames(t)).toBe(190);
    expect(Object.keys(t.sources)).toEqual([A.path, B.path]);
  });

  it('takes its frame and rate from the first clip, and keeps them', () => {
    const t = addClip(addClip(EMPTY_TIMELINE, C), A);
    expect(t.format).toEqual({ width: 1280, height: 720, fps: 30 });
  });

  it('clamps a range to the source, and never makes an empty clip', () => {
    const t = addClip(EMPTY_TIMELINE, A, { in: 230, out: 9999 });
    expect(t.items[0]).toMatchObject({ in: 230, out: 240 });
    expect(addClip(EMPTY_TIMELINE, A, { in: 500, out: 400 }).items[0]).toMatchObject({ in: 239, out: 240 });
    expect(addClip(EMPTY_TIMELINE, source('x', { frames: 0 }))).toBe(EMPTY_TIMELINE);
  });

  it('inserts before an index', () => {
    expect(shape(addClip(three(), B, { in: 0, out: 10 }, 1))).toBe('a:0-100 b:100-110 b:110-160 a:160-200');
  });

  it('counts a clip of another rate in the timeline\'s frames', () => {
    // 60 frames at 30 fps are two seconds: 48 frames of a 24 fps timeline.
    const t = addClip(addClip(EMPTY_TIMELINE, A, { in: 0, out: 24 }), C, { in: 0, out: 60 });
    expect(shape(t)).toBe('a:0-24 c:24-72');
    // And shows the source frame nearest in time: 12 frames in is half a second, frame 15.
    expect(sourceFrameAt(t, 36)).toEqual({ source: C, frame: 15 });
    expect(sourceFrameAt(t, 71)?.frame).toBe(58);
  });

  it('treats rates that differ only by how they were rounded as the same', () => {
    const t = addClip(addClip(EMPTY_TIMELINE, source('p', { fps: 23.98 })), source('q', { fps: 23.976 }), { in: 0, out: 100 });
    expect(itemLength(t, t.items[1])).toBe(100);
  });
});

describe('finding what a frame shows', () => {
  it('maps a timeline frame to its source frame', () => {
    const t = three();
    expect(sourceFrameAt(t, 0)).toEqual({ source: A, frame: 0 });
    expect(sourceFrameAt(t, 100)).toEqual({ source: B, frame: 10 });
    expect(sourceFrameAt(t, 189)).toEqual({ source: A, frame: 239 });
  });

  it('shows nothing in a gap or past the end', () => {
    const t = holed();
    expect(sourceFrameAt(holed(), 500)).toBeNull();
    expect(t.items[1].kind).toBe('gap');
    expect(sourceFrameAt(t, 120)).toBeNull();
  });
});

describe('splitting', () => {
  it('cuts the clip under the playhead in two, both halves the same source', () => {
    const t = three();
    const cut = splitAt(t, 120);
    expect(shape(cut)).toBe('a:0-100 b:100-120 b:120-150 a:150-190');
    expect(cut.items[1]).toMatchObject({ in: 10, out: 30 });
    expect(cut.items[2]).toMatchObject({ in: 30, out: 60 });
    // The left half keeps the id, so the selection stays put.
    expect(cut.items[1].id).toBe(t.items[1].id);
    expect(new Set(ids(cut)).size).toBe(4);
  });

  it('does nothing on a cut, past the end, or in a one-frame clip', () => {
    const t = three();
    expect(splitAt(t, 100)).toBe(t);
    expect(splitAt(t, 0)).toBe(t);
    expect(splitAt(t, 190)).toBe(t);
    const one = addClip(EMPTY_TIMELINE, A, { in: 5, out: 6 });
    expect(splitAt(one, 0)).toBe(one);
  });

  it('cuts a gap too', () => {
    const t = holed();
    expect(shape(splitAt(t, 110))).toBe('a:0-100 gap:100-110 gap:110-150 a:150-190');
  });
});

describe('deleting', () => {
  it('ripple delete closes the hole', () => {
    const t = three();
    expect(shape(rippleDelete(t, t.items[1].id))).toBe('a:0-100 a:100-140');
    expect(Object.keys(rippleDelete(t, t.items[1].id).sources)).toEqual([A.path]);
  });

  it('lift leaves the time empty, so nothing after it moves', () => {
    const t = three();
    expect(shape(liftDelete(t, t.items[1].id))).toBe('a:0-100 gap:100-150 a:150-190');
  });

  it('joins gaps that end up side by side, and keeps none at the end', () => {
    const t = three();
    const lifted = liftDelete(liftDelete(t, t.items[1].id), t.items[0].id);
    expect(shape(lifted)).toBe('gap:0-150 a:150-190');
    expect(shape(liftDelete(t, t.items[2].id))).toBe('a:0-100 b:100-150');
  });

  it('lifting a gap closes it', () => {
    const t = holed();
    expect(shape(liftDelete(t, t.items[1].id))).toBe('a:0-100 a:100-140');
  });

  it('removing the last clip leaves the empty timeline, free to take a new format', () => {
    const t = addClip(EMPTY_TIMELINE, C);
    expect(rippleDelete(t, t.items[0].id)).toBe(EMPTY_TIMELINE);
    expect(liftDelete(t, t.items[0].id)).toBe(EMPTY_TIMELINE);
    expect(hasClips(EMPTY_TIMELINE)).toBe(false);
  });

  it('ignores an id that is not there', () => {
    const t = three();
    expect(rippleDelete(t, 'nope')).toBe(t);
    expect(liftDelete(t, 'nope')).toBe(t);
  });
});

describe('trimming', () => {
  it('moves the out point, and everything after follows', () => {
    const t = three();
    const trimmed = trimItem(t, t.items[0].id, 'out', -30);
    expect(trimmed.items[0]).toMatchObject({ in: 0, out: 70 });
    expect(shape(trimmed)).toBe('a:0-70 b:70-120 a:120-160');
  });

  it('moves the in point', () => {
    const t = three();
    const trimmed = trimItem(t, t.items[1].id, 'in', 20);
    expect(trimmed.items[1]).toMatchObject({ in: 30, out: 60 });
    expect(shape(trimmed)).toBe('a:0-100 b:100-130 a:130-170');
  });

  it('stops at the ends of the source and at one frame', () => {
    const t = three();
    expect(trimItem(t, t.items[1].id, 'in', -500).items[1]).toMatchObject({ in: 0, out: 60 });
    expect(trimItem(t, t.items[1].id, 'out', 9999).items[1]).toMatchObject({ in: 10, out: 240 });
    expect(trimItem(t, t.items[1].id, 'in', 9999).items[1]).toMatchObject({ in: 59, out: 60 });
    expect(trimItem(t, t.items[1].id, 'out', -9999).items[1]).toMatchObject({ in: 10, out: 11 });
  });

  it('returns the same timeline when nothing moved', () => {
    const t = three();
    expect(trimItem(t, t.items[0].id, 'in', -5)).toBe(t);
    expect(trimItem(t, t.items[0].id, 'out', 0)).toBe(t);
    expect(trimItem(t, 'nope', 'out', 5)).toBe(t);
  });

  it('counts the drag in timeline frames whatever the source\'s rate', () => {
    const t = addClip(addClip(EMPTY_TIMELINE, A, { in: 0, out: 24 }), C, { in: 0, out: 60 });
    // 24 timeline frames are a second: 30 of this source's.
    expect(trimItem(t, t.items[1].id, 'out', 24).items[1]).toMatchObject({ in: 0, out: 90 });
  });

  it('resizes a gap', () => {
    const t = holed();
    expect(shape(trimItem(t, t.items[1].id, 'out', -20))).toBe('a:0-100 gap:100-130 a:130-170');
    expect(shape(trimItem(t, t.items[1].id, 'in', 20))).toBe('a:0-100 gap:100-130 a:130-170');
    expect(shape(trimItem(t, t.items[1].id, 'out', -999))).toBe('a:0-100 gap:100-101 a:101-141');
  });

  it('trims to the playhead: I drops what is before it, O what is after', () => {
    const t = three();
    const head = trimToFrame(t, 120, 'in');
    expect(shape(head.timeline)).toBe('a:0-100 b:100-130 a:130-170');
    expect(head.timeline.items[1]).toMatchObject({ id: t.items[1].id, in: 30, out: 60 });
    // The frame the playhead was on is now the clip's first.
    expect(head.playhead).toBe(100);

    const tail = trimToFrame(t, 120, 'out');
    expect(shape(tail.timeline)).toBe('a:0-100 b:100-120 a:120-160');
    expect(tail.timeline.items[1]).toMatchObject({ id: t.items[1].id, in: 10, out: 30 });
    expect(tail.playhead).toBe(120);

    expect(trimToFrame(t, 100, 'in').timeline).toBe(t);
  });
});

describe('moving', () => {
  it('offers every cut of the timeline without the item, and the playhead', () => {
    const t = three();
    expect(dropPoints(t, t.items[1].id, null)).toEqual([0, 100, 140]);
    // The playhead at 170 is 20 frames into the last clip: 120 once b is out.
    expect(dropPoints(t, t.items[1].id, 170)).toEqual([0, 100, 120, 140]);
    // Not when it is inside the item being moved.
    expect(dropPoints(t, t.items[1].id, 120)).toEqual([0, 100, 140]);
  });

  it('converts frames between the timeline with and without the item', () => {
    const t = three();
    const id = t.items[1].id;
    expect([50, 100, 125, 150, 170].map(frame => withoutItem(t, id, frame))).toEqual([50, 100, 100, 100, 120]);
    expect([50, 100, 120].map(frame => withItem(t, id, frame))).toEqual([50, 100, 170]);
  });

  it('reorders onto a cut', () => {
    const t = three();
    expect(shape(moveItem(t, t.items[1].id, 0))).toBe('b:0-50 a:50-150 a:150-190');
    expect(shape(moveItem(t, t.items[0].id, 90))).toBe('b:0-50 a:50-90 a:90-190');
    expect(shape(moveItem(t, t.items[0].id, 9999))).toBe('b:0-50 a:50-90 a:90-190');
  });

  it('dropped inside another clip, cuts it and goes in between', () => {
    const t = three();
    const moved = moveItem(t, t.items[1].id, 120);
    expect(shape(moved)).toBe('a:0-100 a:100-120 b:120-170 a:170-190');
    expect(moved.items[1]).toMatchObject({ in: 200, out: 220 });
    expect(moved.items[3]).toMatchObject({ in: 220, out: 240 });
  });

  it('put back where it was, changes nothing', () => {
    const t = three();
    expect(moveItem(t, t.items[1].id, 100)).toBe(t);
    expect(moveItem(t, 'nope', 0)).toBe(t);
  });

  it('leaves no gap behind the last clip', () => {
    const t = holed();
    expect(shape(moveItem(t, t.items[2].id, 0))).toBe('a:0-40 a:40-140');
  });
});

describe('snapping and stepping', () => {
  it('snaps to the nearest candidate in reach', () => {
    expect(snapFrame(97, [0, 100, 150], 5)).toBe(100);
    expect(snapFrame(90, [0, 100, 150], 5)).toBe(90);
    expect(snapFrame(124, [100, 150, 122], 5)).toBe(122);
  });

  it('steps from cut to cut', () => {
    const t = three();
    expect(neighbouringCut(t, 120, 1)).toBe(150);
    expect(neighbouringCut(t, 120, -1)).toBe(100);
    expect(neighbouringCut(t, 100, -1)).toBe(0);
    expect(neighbouringCut(t, 190, 1)).toBe(190);
    expect(neighbouringCut(t, 0, -1)).toBe(0);
  });
});

describe('the plan a render is asked for', () => {
  it('lists every stretch with its source range and its length', () => {
    const withGap = holed();
    expect(toPlan(withGap)?.items.map(item => item.path === null ? 'gap' : 'clip')).toEqual(['clip', 'gap', 'clip']);
    expect(toPlan(addClip(three(), C, { in: 30, out: 90 }))).toEqual({
      width: 1920, height: 1080, fps: 24,
      items: [
        { path: A.path, in: 0, out: 100, length: 100 },
        { path: B.path, in: 10, out: 60, length: 50 },
        { path: A.path, in: 200, out: 240, length: 40 },
        { path: C.path, in: 30, out: 90, length: 48 },
      ],
    });
  });

  it('is nothing for an empty timeline', () => {
    expect(toPlan(EMPTY_TIMELINE)).toBeNull();
  });
});

describe('a saved timeline', () => {
  it('reads back as it was written', () => {
    const t = holed();
    expect(parseTimeline(JSON.parse(JSON.stringify(t)))).toEqual(t);
  });

  it('is the empty one when it is not a timeline', () => {
    const t = three();
    const broken = [
      null, 'x', {}, { ...t, format: null }, { ...t, items: 'no' },
      { ...t, items: [{ ...t.items[0], source: '/gone.mkv' }] },
      { ...t, items: [{ ...t.items[0], out: 9999 }] },
      { ...t, items: [{ ...t.items[0], in: 50, out: 50 }] },
      { ...t, items: [t.items[0], t.items[0]] },
      { ...t, items: [{ kind: 'gap', id: 'g', length: -4 }] },
      { ...t, sources: { [A.path]: { ...A, frames: 0 } } },
    ];
    for (const value of broken) expect(parseTimeline(value)).toBe(EMPTY_TIMELINE);
  });
});

describe('edit history', () => {
  it('undoes and redoes edits in order', () => {
    const first = three();
    const second = rippleDelete(first, first.items[0].id);
    const third = splitAt(second, 20);
    let history = recordEdit(recordEdit(startEdits(first), second), third);
    history = undoEdit(history);
    expect(history.present).toBe(second);
    history = undoEdit(history);
    expect(history.present).toBe(first);
    expect(undoEdit(history)).toBe(history);
    history = redoEdit(redoEdit(history));
    expect(history.present).toBe(third);
    expect(redoEdit(history)).toBe(history);
  });

  it('records nothing for an operation that changed nothing', () => {
    const t = three();
    const history = startEdits(t);
    expect(recordEdit(history, splitAt(t, 100))).toBe(history);
  });

  it('a new edit after an undo drops what was undone', () => {
    const t = three();
    let history = recordEdit(startEdits(t), splitAt(t, 20));
    history = recordEdit(undoEdit(history), splitAt(t, 30));
    expect(history.future).toEqual([]);
    expect(history.past).toEqual([t]);
  });

  it('keeps a bounded number of steps', () => {
    let history = startEdits(0);
    for (let i = 1; i <= MAX_EDIT_HISTORY + 20; i++) history = recordEdit(history, i);
    expect(history.past).toHaveLength(MAX_EDIT_HISTORY);
    expect(history.past[0]).toBe(20);
  });
});

describe('a clip with its own workflow', () => {
  const step = { id: 's1', enabled: true, filterType: 'custom', preset: 'Denoise', code: 'clip = clip', order: 0 } as const;

  it('keeps it through a split, and sends it in the plan', async () => {
    const { addClip, setClipWorkflow, splitAt, toPlan } = await import('./timeline');
    const source = { path: '/v.mkv', name: 'v.mkv', fps: 24, frames: 100, width: 640, height: 480, hasAudio: true };
    let t = addClip(EMPTY_TIMELINE, source);
    t = setClipWorkflow(t, t.items[0].id, [step]);
    t = splitAt(t, 40);
    const plan = toPlan(t)!;
    expect(plan.items.map(item => item.workflow?.length)).toEqual([1, 1]);
  });

  it('goes back to the whole video when cleared, and survives a save', async () => {
    const { addClip, setClipWorkflow, parseTimeline } = await import('./timeline');
    const source = { path: '/v.mkv', name: 'v.mkv', fps: 24, frames: 100, width: 640, height: 480, hasAudio: true };
    let t = addClip(EMPTY_TIMELINE, source);
    const id = t.items[0].id;
    t = setClipWorkflow(t, id, [step]);
    const saved = parseTimeline(JSON.parse(JSON.stringify(t)));
    expect(saved.items[0]).toMatchObject({ workflow: [step] });
    t = setClipWorkflow(t, id, undefined);
    expect('workflow' in t.items[0]).toBe(false);
  });
});

describe('videoToRestore', () => {
  it('is the one video an edit cuts', () => {
    const a = source('a');
    const split = splitAt(addClip(EMPTY_TIMELINE, a), 100);
    expect(videoToRestore(split)).toBe(a.path);
  });

  it('is null for an empty timeline, gaps only, or clips of several videos', () => {
    expect(videoToRestore(EMPTY_TIMELINE)).toBeNull();
    const two = addClip(addClip(EMPTY_TIMELINE, source('a')), source('b'));
    expect(videoToRestore(two)).toBeNull();
    const gapOnly = parseTimeline({
      format: { width: 1920, height: 1080, fps: 24 }, sources: {}, items: [{ kind: 'gap', id: 'g', length: 10 }],
    });
    expect(videoToRestore(gapOnly)).toBeNull();
  });
});
