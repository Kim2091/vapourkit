// The profile run's GPU sampling: parsing nvidia-smi, probing the fields a
// driver takes, the steady-state window, and the streaming process (against a
// stand-in for nvidia-smi, so no GPU is needed).

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  forgetProbedGpuFields,
  GPU_FIELDS,
  GpuSampler,
  gpuDeviceFor,
  parseGpuLine,
  probeGpuFields,
  rejectedField,
  summariseGpu,
  type GpuSample,
} from './gpuSampler';

beforeEach(() => forgetProbedGpuFields());

describe('gpuDeviceFor', () => {
  it('names the chosen GPU by its CUDA UUID, then its PCI address', () => {
    expect(gpuDeviceFor({ name: 'RTX', vendorId: 0x10de, deviceId: 1, ordinal: 0, cudaUuid: 'GPU-70aa', pci: '0000:01:00.0' })).toBe('GPU-70aa');
    expect(gpuDeviceFor({ name: 'RTX', vendorId: 0x10de, deviceId: 1, ordinal: 0, pci: '0000:01:00.0' })).toBe('0000:01:00.0');
  });

  it('takes the first GPU when none is chosen, and none for another vendor', () => {
    expect(gpuDeviceFor(undefined)).toBe('0');
    expect(gpuDeviceFor({ name: 'RX', vendorId: 0x1002, deviceId: 1, ordinal: 0 })).toBeNull();
  });
});

describe('parseGpuLine', () => {
  it('reads a line in field order', () => {
    expect(parseGpuLine('98, 41, 0, 3, 7771, 16303', GPU_FIELDS, 5)).toEqual({
      at: 5,
      values: { 'utilization.gpu': 98, 'utilization.memory': 41, 'utilization.encoder': 0, 'utilization.decoder': 3, 'memory.used': 7771, 'memory.total': 16303 },
    });
  });

  it('leaves out what the driver does not support, and skips lines of another shape', () => {
    expect(parseGpuLine('98, [N/A], [Not Supported], 3', ['utilization.gpu', 'utilization.memory', 'utilization.encoder', 'utilization.decoder'], 1)?.values)
      .toEqual({ 'utilization.gpu': 98, 'utilization.decoder': 3 });
    expect(parseGpuLine('98, 41', GPU_FIELDS, 1)).toBeNull();
    expect(parseGpuLine('[N/A], [N/A]', ['utilization.gpu', 'memory.used'], 1)).toBeNull();
  });
});

describe('probeGpuFields', () => {
  it('drops the fields an older driver rejects, one at a time', async () => {
    const asked: string[] = [];
    const fields = await probeGpuFields('GPU-1', 'smi', async (_command, args) => {
      const query = args[0];
      asked.push(query);
      if (query.includes('utilization.encoder')) return { code: 2, output: 'Field "utilization.encoder" is not a valid field to query.\n' };
      if (query.includes('utilization.decoder')) return { code: 2, output: 'Field "utilization.decoder" is not a valid field to query.\n' };
      return { code: 0, output: '1, 2, 3, 4\n' };
    });
    expect(fields).toEqual(['utilization.gpu', 'utilization.memory', 'memory.used', 'memory.total']);
    expect(asked).toHaveLength(3);
  });

  it('asks once per GPU', async () => {
    let calls = 0;
    const run = async () => { calls++; return { code: 0, output: '' }; };
    await probeGpuFields('GPU-1', 'smi', run);
    await probeGpuFields('GPU-1', 'smi', run);
    expect(calls).toBe(1);
  });

  it('has nothing when nvidia-smi fails for another reason, and asks again next time', async () => {
    let calls = 0;
    const run = async () => { calls++; return { code: 6, output: 'No devices were found' }; };
    expect(await probeGpuFields('GPU-9', 'smi', run)).toBeNull();
    expect(await probeGpuFields('GPU-9', 'smi', run)).toBeNull();
    expect(calls).toBe(2);
  });

  it('reads the rejected field from the message', () => {
    expect(rejectedField('Field "encoder.stats.sessionCount" is not a valid field to query.')).toBe('encoder.stats.sessionCount');
    expect(rejectedField('Failed to initialize NVML')).toBeNull();
  });
});

describe('summariseGpu', () => {
  const at = (time: number, gpu: number, used = 7000): GpuSample => ({ at: time, values: { 'utilization.gpu': gpu, 'memory.used': used, 'memory.total': 16000, 'utilization.encoder': 0 } });

  it('splits startup from the steady state at the first frame', () => {
    const samples = [at(100, 14), at(600, 18), at(1100, 98, 7500), at(1600, 100, 7900), at(2100, 99), at(2900, 3)];
    const summary = summariseGpu('GPU-1', samples, { startedAt: 0, firstFrameAt: 800, endedAt: 2000 });
    expect(summary.startup).toMatchObject({ samples: 2, utilisation: 16 });
    expect(summary.before.samples).toBe(0);
    // The sample just after the end averages over the run's last moments; the one long after does not count.
    expect(summary.steady).toMatchObject({ samples: 3, utilisation: 99, memoryUsedMiB: 7900, memoryTotalMiB: 16000, encoder: 0, decoder: null });
  });

  it('keeps what the GPU did before the run apart', () => {
    const summary = summariseGpu('GPU-1', [at(-400, 95), at(100, 14), at(900, 98)], { startedAt: 0, firstFrameAt: 800, endedAt: 1000 });
    expect(summary.before).toMatchObject({ samples: 1, utilisation: 95 });
    expect(summary.startup).toMatchObject({ samples: 1, utilisation: 14 });
  });

  it('has no steady samples for a run shorter than the interval', () => {
    const summary = summariseGpu('0', [at(100, 10)], { startedAt: 0, firstFrameAt: 300, endedAt: 400 });
    expect(summary.steady.samples).toBe(0);
    expect(summary.steady.utilisation).toBeNull();
  });
});

describe('GpuSampler', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-gpu-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it.skipIf(process.platform === 'win32')('streams lines from one process with -lms and -i until stopped', async () => {
    const fake = path.join(dir, 'nvidia-smi');
    const argsFile = path.join(dir, 'args');
    // Answers the probe once, then prints a line every 50 ms like -lms does.
    fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> "${argsFile}"\ncase "$*" in *-lms*) while true; do echo "97, 40, 0, 0, 7000, 16000"; sleep 0.05; done;; *) echo "1, 1, 1, 1, 1, 1";; esac\n`);
    fs.chmodSync(fake, 0o755);
    const sampler = await GpuSampler.start('GPU-abc', { command: fake, intervalMs: 50 });
    expect(sampler).not.toBeNull();
    // Generous for a loaded machine: the stand-in is a shell loop.
    const deadline = Date.now() + 10_000;
    while (sampler!.samples.length < 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    sampler!.stop();
    expect(sampler!.samples.length).toBeGreaterThanOrEqual(3);
    expect(sampler!.samples[0].values['utilization.gpu']).toBe(97);
    const calls = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('-i GPU-abc -lms 50');
  });

  it('gives no sampler for a GPU nvidia-smi does not cover, or without nvidia-smi', async () => {
    expect(await GpuSampler.start(null)).toBeNull();
    expect(await GpuSampler.start('0', { command: path.join(dir, 'missing-nvidia-smi') })).toBeNull();
  });
});
