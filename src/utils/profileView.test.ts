import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { buildProfileReport } from '../../electron/profileReport';
import type { ProfileStage } from '../../electron/scriptRenderer';
import { fill, headlineFigures, insideText, nodeLabel, profileSteps } from './profileView';

const dir = path.join(__dirname, '..', '..', 'electron', '__fixtures__', 'profile');
const report = (name: string, gpuUtilisation?: number) => {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')) as { stderr: string; stages: ProfileStage[] };
  return buildProfileReport({ dot: fs.readFileSync(path.join(dir, `${name}.dot`), 'utf8'), stderr: meta.stderr, stages: meta.stages, threads: 32, gpuUtilisation });
};

describe('profileSteps', () => {
  it('makes one row of a model step, headed by the model node against its streams', () => {
    const steps = profileSteps(report('model-chain', 98));
    expect(steps.map(step => step.label)).toEqual(['Source', 'temporalfix', 'Box Blur', 'Output conversion']);
    const model = steps[1];
    expect(model.kind).toBe('model');
    expect(model.stages.map(stage => stage.part)).toEqual(['to-rgb', 'model', 'to-yuv']);
    expect(model.capacity).toBe(2);
    expect(model.working).toBe(2);
    expect(model.waiting).toBeGreaterThan(20);
    expect(model.flagged).toBe(true);
    expect(insideText(model)).toMatch(/^2\.0 working, \d+\.\d waiting · 2 streams$/);
    expect(fill(model)).toBeGreaterThan(1);
  });

  it('reads a serial step against one thread and a CPU step against the pool', () => {
    const serial = profileSteps(report('serial'));
    const step = serial.find(row => row.kind === 'serial');
    expect(step?.capacity).toBe(1);
    expect(step?.flagged).toBe(true);
    expect(serial.find(row => row.kind === 'cpu')?.capacity).toBe(32);
  });

  it('lists stages the graph did not have', () => {
    const rows = profileSteps(report('cpu-chain'));
    const missing = rows.find(row => row.notReached);
    expect(missing).toMatchObject({ label: 'Behind a bare FrameEval', where: 'Side chain A' });
  });

  it('names nodes by their call', () => {
    expect(nodeLabel({ name: 'Transpose', call: 'std.BoxBlur', mode: 'parallel', count: 6, seconds: 1, inside: 1, kind: 'cpu' })).toBe('Transpose from std.BoxBlur ×6');
    expect(nodeLabel({ name: 'Bicubic', call: 'resize.Bicubic', mode: 'parallel', count: 1, seconds: 1, inside: 1, kind: 'cpu' })).toBe('resize.Bicubic');
  });
});

describe('headlineFigures', () => {
  it('has no GPU figure when nothing measured it', () => {
    const figures = headlineFigures(report('model-chain'));
    expect(figures.gpu).toBeNull();
    expect(figures.vram).toBeNull();
    expect(figures.fps).toBeCloseTo(400 / 0.89, 1);
    expect(figures.startup).toBeCloseTo(0.3);
  });
});
