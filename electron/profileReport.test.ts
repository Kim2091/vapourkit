// The profile report, on timing graphs recorded from the bundled VapourSynth
// R82 (electron/__fixtures__/profile). Each fixture is the dot file vspipe
// wrote, its stderr, and the stages the script declared. The two model ones
// ran a real TensorRT engine; the rest are CPU chains.

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { buildProfileReport, formatProfileReport, parseTimingGraph, parseVspipeTiming, type ProfileInput, type ProfileReport, type StageTiming } from './profileReport';
import type { ProfileStage } from './scriptRenderer';

const dir = path.join(__dirname, '__fixtures__', 'profile');

function fixture(name: string, extra: Partial<ProfileInput> = {}): ProfileReport {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')) as { stderr: string; stages: ProfileStage[] };
  return buildProfileReport({ dot: fs.readFileSync(path.join(dir, `${name}.dot`), 'utf8'), stderr: meta.stderr, stages: meta.stages, threads: 32, ...extra });
}

const stage = (report: ProfileReport, label: string, part?: StageTiming['part']): StageTiming => {
  const found = report.stages.find(candidate => candidate.label === label && (part === undefined || candidate.part === part));
  if (!found) throw new Error(`no stage ${label}`);
  return found;
};
const names = (found: StageTiming) => found.nodes.map(nodes => `${nodes.name} x${nodes.count}`).sort();

describe('parseTimingGraph', () => {
  it('reads nodes, the calls that made them and the edges between them', () => {
    const graph = parseTimingGraph([
      'digraph {',
      '  subgraph cluster_s1 {',
      '    label="std.BoxBlur\\nclip=[YUV444P16:3840x2160]\\nhradius=3"',
      '    n10 [label="BoxBlur\\nMode: parallel\\nTime (%): 121.79\\nTime (s): 7.32", shape=oval]',
      '    n11 [label="Transpose\\nMode: parallel\\nTime (%): 10.00\\nTime (s): 0.60", shape=oval]',
      '  }',
      '  subgraph cluster_s2 {',
      '    label="std.SetFrameProps\\n_vk_stage=4\\nclip=[RGBH:1920x1080]"',
      '    n20 [label="SetFrameProps\\nMode: parallel\\nTime (%): 0.04\\nTime (s): 0.00", shape=oval]',
      '  }',
      '  n11 -> n10',
      '  n10 -> n20',
      '}',
    ].join('\r\n'));
    expect([...graph.nodes.keys()]).toEqual(['n10', 'n11', 'n20']);
    expect(graph.nodes.get('n11')).toEqual({ id: 'n11', name: 'Transpose', mode: 'parallel', seconds: 0.6, call: 'std.BoxBlur', args: ['clip=[YUV444P16:3840x2160]', 'hradius=3'] });
    expect(graph.nodes.get('n20')?.args).toContain('_vk_stage=4');
    expect(graph.edges).toEqual([['n11', 'n10'], ['n10', 'n20']]);
  });

  it('has nothing for an empty file, which is what a failed run leaves', () => {
    expect(parseTimingGraph('').nodes.size).toBe(0);
  });
});

describe('parseVspipeTiming', () => {
  it('reads a run with no container, whose progress ends in carriage returns', () => {
    expect(parseVspipeTiming('Script evaluation done in 0.10 seconds\nFrame: 3/150\rFrame: 101/150\rOutput 150 frames in 2.10 seconds (71.30 fps)\n'))
      .toEqual({ evaluationSeconds: 0.1, frames: 150, seconds: 2.1 });
  });

  it('reads the Matroska wording', () => {
    expect(parseVspipeTiming('Script evaluation done in 0.06 seconds\r\nOutput 200 video frames and 0 audio samples in 2.70 seconds\r\n'))
      .toEqual({ evaluationSeconds: 0.06, frames: 200, seconds: 2.7 });
  });

  it('has nulls for a run that never finished', () => {
    expect(parseVspipeTiming('Frame: 3/150\r')).toEqual({ evaluationSeconds: null, frames: null, seconds: null });
  });
});

describe('attribution', () => {
  it('gives each stage the nodes built since the marker before it', () => {
    const report = fixture('cpu-chain');
    expect(report.stages.map(found => found.label)).toEqual(['Source', 'Upscale 2x', 'Box Blur', 'Does nothing', 'Output conversion']);
    expect(names(stage(report, 'Source'))).toEqual(['BlankClip x1', 'Point x1']);
    expect(names(stage(report, 'Upscale 2x'))).toEqual(['Bicubic x1']);
    // One filter, sixteen nodes: the blur and the transposes it is built from.
    expect(names(stage(report, 'Box Blur'))).toEqual(['BoxBlur x6', 'ShufflePlanes x4', 'Transpose x6']);
    expect(names(stage(report, 'Output conversion'))).toEqual(['Bilinear x1', 'Trim x1']);
    expect(report.stages.some(found => found.key === 'unattributed')).toBe(false);
  });

  it('keeps a stage that built nothing, with no time', () => {
    const nothing = stage(fixture('cpu-chain'), 'Does nothing');
    expect(nothing.nodes).toEqual([]);
    expect(nothing.seconds).toBe(0);
  });

  it('lists a declared stage the graph does not have', () => {
    expect(fixture('cpu-chain').notReached.map(found => found.label)).toEqual(['Behind a bare FrameEval']);
    expect(fixture('serial').notReached).toEqual([]);
  });

  it('times a stage as threads inside it and thread time per frame', () => {
    const report = fixture('cpu-chain');
    expect(report.frames).toBe(150);
    expect(report.wallSeconds).toBe(2.1);
    expect(report.evaluationSeconds).toBe(0.1);
    const blur = stage(report, 'Box Blur');
    expect(blur.inside).toBeCloseTo(blur.seconds / 2.1, 6);
    expect(blur.msPerFrame).toBeCloseTo((blur.seconds * 1000) / 150, 6);
    expect(report.totalInside).toBeCloseTo(report.stages.reduce((sum, found) => sum + found.inside, 0), 6);
  });

  it('leaves a side chain its own nodes when a main-chain step reads it', () => {
    const report = fixture('side-chain');
    expect(report.stages.map(found => [found.where, found.label])).toEqual([
      ['', 'Source'],
      ['Side chain A', 'other.mkv'],
      ['Side chain A', 'Box Blur'],
      ['Side chain B', 'third.mkv'],
      ['', 'Reads both side chains'],
      ['', 'Output conversion'],
    ]);
    expect(names(stage(report, 'Box Blur'))).toEqual(['BoxBlur x6', 'ShufflePlanes x4', 'Transpose x6']);
    // vk_conform names its framed clips, so each section's resize is in the graph.
    expect(names(stage(report, 'third.mkv'))).toEqual(['Bicubic x2', 'BlankClip x1', 'FrameEval x1']);
    // The reader has its own merge and resizes and the FrameEval that pairs by time, nothing of the chains it reads.
    expect(names(stage(report, 'Reads both side chains'))).toEqual(['Bilinear x2', 'FrameEval x1', 'Merge x2']);
    expect(report.notReached).toEqual([]);
  });

  it('has every source of a timeline in the timeline stage', () => {
    const report = fixture('timeline');
    const timeline = stage(report, 'Timeline');
    expect(timeline.nodes.find(nodes => nodes.name === 'VideoSource')?.count).toBe(2);
    expect(timeline.nodes.find(nodes => nodes.name === 'FrameEval')?.count).toBe(3);
    expect(stage(report, 'Source').nodes.find(nodes => nodes.name === 'VideoSource')?.count).toBe(1);
    expect(report.stages.some(found => found.key === 'unattributed')).toBe(false);
  });

  it('puts a part of the graph with no marker in it under not attributed', () => {
    const dot = [
      'digraph {',
      '  subgraph cluster_a { label="std.BlankClip\\nlength=10"',
      '    n1 [label="BlankClip\\nMode: parallel\\nTime (%): 1.00\\nTime (s): 0.10", shape=oval] }',
      '  subgraph cluster_b {',
      '    label="std.SetFrameProps\\n_vk_stage=0\\nclip=[Gray8:8x8]"',
      '    n2 [label="SetFrameProps\\nMode: parallel\\nTime (%): 0.00\\nTime (s): 0.00", shape=oval]',
      '  }',
      '  subgraph cluster_c {',
      '    label="std.Invert\\nclip=[Gray8:8x8]"',
      '    n3 [label="Invert\\nMode: parallel\\nTime (%): 2.00\\nTime (s): 0.20", shape=oval]',
      '  }',
      '  subgraph cluster_d {',
      '    label="std.BoxBlur\\nclip=[Gray8:8x8]"',
      '    n4 [label="BoxBlur\\nMode: parallel\\nTime (%): 3.00\\nTime (s): 0.30", shape=oval]',
      '  }',
      '  n1 -> n2',
      '  n2 -> n3',
      '}',
    ].join('\n').replace('{ label=', '{\n    label=').replace(', shape=oval] }', ', shape=oval]\n  }');
    const report = buildProfileReport({ dot, stderr: 'Output 10 frames in 1.00 seconds (10.00 fps)\n', stages: [{ key: 0, step: null, part: 'source', label: 'Source', where: '' }], threads: 8 });
    expect(report.stages.map(found => [found.key, found.seconds])).toEqual([[0, 0.1], ['output', 0.2], ['unattributed', 0.3]]);
  });

  it('refuses a run that left no graph or no timing', () => {
    expect(() => buildProfileReport({ dot: '', stderr: 'Output 10 frames in 1.00 seconds\n', stages: [], threads: 8 })).toThrow(/no timing graph/);
    const dot = fs.readFileSync(path.join(dir, 'serial.dot'), 'utf8');
    expect(() => buildProfileReport({ dot, stderr: 'Frame: 1/10\r', stages: [], threads: 8 })).toThrow(/how long/);
  });
});

describe('verdict', () => {
  it('is the CPU when the thread pool is full', () => {
    const report = fixture('cpu-chain');
    expect(report.cpuInside).toBeGreaterThan(0.9 * 32);
    expect(report.verdict.kind).toBe('cpu');
    expect(report.verdict.stage).toBe(stage(report, 'Box Blur').key);
  });

  it('is the one serial step, though it has a fraction of the thread time', () => {
    const report = fixture('serial');
    const python = stage(report, 'Python step');
    expect(python.inside).toBeGreaterThan(0.9);
    expect(python.inside).toBeLessThanOrEqual(1.01);
    // The blur before it holds three times the threads and is not the limit.
    expect(stage(report, 'Box Blur').inside).toBeGreaterThan(2 * python.inside);
    expect(report.verdict.kind).toBe('serial');
    expect(report.verdict.stage).toBe(python.key);
    expect(report.verdict.text).toContain('ModifyFrame');
  });

  it('is whatever reads the output when the graph sits idle with nothing full', () => {
    const report = fixture('slow-consumer', { hasConsumer: true });
    expect(report.totalInside).toBeLessThan(4);
    expect(report.verdict.kind).toBe('consumer');
    // The same graph with nothing reading it has no one to blame.
    expect(fixture('slow-consumer').verdict.kind).toBe('idle');
  });

  it('is the GPU when threads queue on a model and the GPU is busy', () => {
    const report = fixture('model-chain', { gpuUtilisation: 98 });
    const model = stage(report, 'temporalfix', 'model');
    expect(model.streams).toBe(2);
    // Two streams, and nearly every thread of the pool inside the node: they are waiting.
    expect(model.inside).toBeGreaterThan(20);
    expect(report.cpuInside).toBeLessThan(2);
    expect(report.verdict.kind).toBe('gpu');
    expect(report.verdict.stage).toBe(model.key);
  });

  it('does not blame the GPU when threads queue on a model the GPU is not busy with', () => {
    expect(fixture('model-chain', { gpuUtilisation: 35 }).verdict.kind).toBe('model-not-gpu');
  });

  it('says only that the model is waited on when nothing measured the GPU', () => {
    const verdict = fixture('model-chain').verdict;
    expect(verdict.kind).toBe('model-queue');
    expect(verdict.text).toContain('not measured');
    expect(fixture('model-chain', { gpuUtilisation: null }).verdict.kind).toBe('model-queue');
  });

  it('does not count a model as the limit while it is at or under its streams', () => {
    const report = fixture('model-backpressure', { gpuUtilisation: 40, hasConsumer: true });
    const model = stage(report, 'temporalfix', 'model');
    expect(model.inside).toBeLessThan(2);
    expect(report.verdict.kind).toBe('consumer');
  });
});

describe('formatProfileReport', () => {
  it('leads with the verdict and shows a model against its streams', () => {
    const text = formatProfileReport(fixture('model-chain', { gpuUtilisation: 98 }));
    const lines = text.split('\n');
    expect(lines[0]).toMatch(/the GPU is the limit\.$/);
    expect(text).toContain('400 frames in 0.89 s');
    expect(lines.find(line => line.endsWith('temporalfix, model'))).toMatch(/^\s+\d+\.\d\d of 2\s/);
    expect(lines.some(line => line.includes('trt.Model (parallel)'))).toBe(true);
    expect(lines.some(line => line.includes('std.Transpose x6 (parallel)'))).toBe(true);
  });

  it('names a stage by its side chain, and lists what the graph did not have', () => {
    expect(formatProfileReport(fixture('side-chain'))).toContain('Side chain A, Box Blur');
    expect(formatProfileReport(fixture('cpu-chain'))).toContain('Side chain A, Behind a bare FrameEval: not in the graph');
  });
});
