// The inference-only measurement's output, and what it adds to a report. The
// helper itself needs a GPU; it is exercised by hand (see the changelog).

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { vi } from 'vitest';

vi.mock('./logger', () => ({ logger: new Proxy({}, { get: () => vi.fn() }) }));

import { addModelCeilings, hasTensorRtModel, parseCeiling } from './modelCeiling';
import { buildProfileReport } from './profileReport';
import type { ProfileStage } from './scriptRenderer';

const dir = path.join(__dirname, '__fixtures__', 'profile');
const report = (name: string) => {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')) as { stderr: string; stages: ProfileStage[] };
  return buildProfileReport({ dot: fs.readFileSync(path.join(dir, `${name}.dot`), 'utf8'), stderr: meta.stderr, stages: meta.stages, threads: 32 });
};

describe('parseCeiling', () => {
  it('reads the helper\'s result line', () => {
    expect(parseCeiling('{"engine": "/m.engine", "streams": 2, "inferences": 480, "seconds": 0.96, "fps": 501.2, "msPerInference": 2.07}\n', 2))
      .toEqual({ fps: 501.2, msPerInference: 2.07, streams: 2 });
  });

  it('carries the helper\'s error, or says it printed nothing', () => {
    expect(parseCeiling('{"error": "The engine does not take 100x100"}\n', 1)).toEqual({ fps: 0, msPerInference: 0, streams: 1, error: 'The engine does not take 100x100' });
    expect(parseCeiling('', 1).error).toBe('the measurement printed no result');
  });
});

describe('addModelCeilings', () => {
  it('knows which reports have a TensorRT model', () => {
    expect(hasTensorRtModel(report('model-chain'))).toBe(true);
    expect(hasTensorRtModel(report('cpu-chain'))).toBe(false);
  });

  it('marks an engine that is not there without starting anything', async () => {
    const found = report('model-chain');
    const measured = await addModelCeilings(found, { python: path.join(os.tmpdir(), 'no-such-python'), script: 'x.py' });
    expect(measured).toBe(1);
    expect(found.stages.find(stage => stage.part === 'model')?.ceiling).toEqual({ fps: 0, msPerInference: 0, streams: 2, error: 'the engine file is not there' });
  });
});
