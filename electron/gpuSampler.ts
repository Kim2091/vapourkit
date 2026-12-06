// electron/gpuSampler.ts
//
// The GPU's load over a profile run: one nvidia-smi process that prints a
// line every 500 ms for the chosen GPU (`-lms 500 -i <uuid>`), killed when
// the run ends. NVIDIA only; any other GPU has no figures.
//
// nvidia-smi fails the whole query on a field it does not know, and older
// drivers lack some of these, so the field list is probed once per GPU and
// what the driver rejects is dropped.
//
// A run starts with script evaluation and engine loading, when the GPU is
// mostly idle (14 to 18% in the engine runs measured, then 98 to 100%). Only
// the samples between the first frame and vspipe's exit are the run's figure;
// the ones before are startup's.

import { spawn, type ChildProcess } from 'child_process';
import type { GpuChoice } from './gpuSelection';

const NVIDIA_VENDOR_ID = 0x10de;

/** What is asked for, in this order; memory.used and memory.total make the VRAM figure. */
export const GPU_FIELDS = [
  'utilization.gpu',
  'utilization.memory',
  'utilization.encoder',
  'utilization.decoder',
  'memory.used',
  'memory.total',
] as const;
export type GpuField = typeof GPU_FIELDS[number];

/** One line of nvidia-smi, stamped with when it arrived. Fields the driver did not give are absent. */
export interface GpuSample {
  at: number;
  values: Partial<Record<GpuField, number>>;
}

/**
 * The GPU nvidia-smi should watch: the chosen GPU's UUID, or its PCI address,
 * or the first GPU when none is chosen. Null when the chosen GPU is not an
 * NVIDIA one, so another GPU's load is never shown as its own.
 */
export function gpuDeviceFor(choice: GpuChoice | undefined): string | null {
  if (!choice) return '0';
  if (choice.vendorId !== NVIDIA_VENDOR_ID) return null;
  return choice.cudaUuid ?? choice.pci ?? '0';
}

/** The field nvidia-smi refused, from its message, or null. */
export function rejectedField(output: string): string | null {
  return /Field "([^"]+)" is not a valid field to query/.exec(output)?.[1] ?? null;
}

/** One CSV line in `fields` order. `[N/A]` and `[Not Supported]` leave the field out. */
export function parseGpuLine(line: string, fields: readonly GpuField[], at: number): GpuSample | null {
  const parts = line.split(',').map(part => part.trim());
  if (parts.length !== fields.length) return null;
  const values: Partial<Record<GpuField, number>> = {};
  let any = false;
  fields.forEach((field, index) => {
    const value = Number.parseFloat(parts[index]);
    if (/^-?[\d.]+$/.test(parts[index]) && Number.isFinite(value)) {
      values[field] = value;
      any = true;
    }
  });
  return any ? { at, values } : null;
}

function queryArgs(fields: readonly string[], device: string): string[] {
  return [`--query-gpu=${fields.join(',')}`, '--format=csv,noheader,nounits', '-i', device];
}

export type RunCommand = (command: string, args: string[]) => Promise<{ code: number | null; output: string }>;

const runOnce: RunCommand = (command, args) => new Promise(resolve => {
  let output = '';
  let child: ChildProcess;
  try {
    child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    resolve({ code: null, output: '' });
    return;
  }
  const timer = setTimeout(() => child.kill(), 5000);
  child.stdout?.on('data', data => { output += data.toString(); });
  child.stderr?.on('data', data => { output += data.toString(); });
  child.on('error', () => { clearTimeout(timer); resolve({ code: null, output }); });
  child.on('close', code => { clearTimeout(timer); resolve({ code, output }); });
});

const probed = new Map<string, Promise<GpuField[] | null>>();

/**
 * The fields this driver answers for `device`, asked once per GPU. Null when
 * nvidia-smi is missing or does not know the GPU.
 */
export function probeGpuFields(device: string, command = 'nvidia-smi', run: RunCommand = runOnce): Promise<GpuField[] | null> {
  const key = `${command}\n${device}`;
  let pending = probed.get(key);
  if (!pending) {
    pending = (async () => {
      const fields: GpuField[] = [...GPU_FIELDS];
      while (fields.length > 0) {
        const { code, output } = await run(command, queryArgs(fields, device));
        if (code === 0) return fields;
        const rejected = rejectedField(output);
        const at = rejected ? fields.indexOf(rejected as GpuField) : -1;
        if (at < 0) return null;
        fields.splice(at, 1);
      }
      return null;
    })();
    probed.set(key, pending);
    // A failure may be a GPU still waking up; the next run asks again.
    void pending.then(fields => { if (!fields) probed.delete(key); });
  }
  return pending;
}

/** Forgets the probed field lists (tests). */
export function forgetProbedGpuFields(): void {
  probed.clear();
}

/** A streaming nvidia-smi for the length of a run. */
export class GpuSampler {
  readonly samples: GpuSample[] = [];
  private child: ChildProcess | null;
  private pending = '';

  private constructor(readonly device: string, readonly fields: readonly GpuField[], command: string, intervalMs: number, now: () => number) {
    this.child = spawn(command, [...queryArgs(fields, device), '-lms', String(intervalMs)], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    this.child.on('error', () => { this.child = null; });
    this.child.stdout?.on('data', (data: Buffer) => {
      const lines = (this.pending + data.toString()).split(/\r?\n/);
      this.pending = lines.pop() ?? '';
      const at = now();
      for (const line of lines) {
        const sample = parseGpuLine(line, this.fields, at);
        if (sample) this.samples.push(sample);
      }
    });
  }

  /** Starts sampling `device`, or returns null when it has no figures to give. */
  static async start(device: string | null, options: { command?: string; intervalMs?: number; now?: () => number } = {}): Promise<GpuSampler | null> {
    if (device === null) return null;
    const command = options.command ?? 'nvidia-smi';
    const fields = await probeGpuFields(device, command);
    if (!fields) return null;
    return new GpuSampler(device, fields, command, options.intervalMs ?? 500, options.now ?? Date.now);
  }

  /** Waits for the first line, so the GPU is read once before the run starts. */
  async firstSample(timeoutMs = 1500): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.samples.length === 0 && this.child && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }

  stop(): void {
    this.child?.kill();
    this.child = null;
  }
}

export interface GpuFigures {
  samples: number;
  /** utilization.gpu, averaged. */
  utilisation: number | null;
  /** utilization.memory: how busy the memory controller was, not how full VRAM is. */
  memoryActivity: number | null;
  /** utilization.encoder: NVENC. One saturated session read 45 to 50% on an RTX 5080. */
  encoder: number | null;
  decoder: number | null;
  /** The most VRAM in use, MiB. */
  memoryUsedMiB: number | null;
  memoryTotalMiB: number | null;
}

export interface GpuSummary {
  /** The GPU asked for: a UUID, a PCI address or an index. */
  device: string;
  /** From the first frame to vspipe's exit. */
  steady: GpuFigures;
  /** From the start of the run to its first frame: script evaluation and engine loading. */
  startup: GpuFigures;
  /** Before vspipe started: what other programs were doing with the GPU. */
  before: GpuFigures;
}

const mean = (values: number[]) => (values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : null);

function figures(samples: GpuSample[]): GpuFigures {
  const of = (field: GpuField) => samples.map(sample => sample.values[field]).filter((value): value is number => value !== undefined);
  const used = of('memory.used');
  const total = of('memory.total');
  return {
    samples: samples.length,
    utilisation: mean(of('utilization.gpu')),
    memoryActivity: mean(of('utilization.memory')),
    encoder: mean(of('utilization.encoder')),
    decoder: mean(of('utilization.decoder')),
    memoryUsedMiB: used.length > 0 ? Math.max(...used) : null,
    memoryTotalMiB: total.length > 0 ? total[total.length - 1] : null,
  };
}

/**
 * The run's figures. nvidia-smi's utilisation is an average over the period
 * before each line, so a sample a little after vspipe exits still describes
 * the run; `graceMs` takes those in.
 */
export function summariseGpu(device: string, samples: GpuSample[], times: { startedAt: number; firstFrameAt: number | null; endedAt: number }, graceMs = 250): GpuSummary {
  const first = times.firstFrameAt ?? times.endedAt;
  const steady = figures(samples.filter(sample => sample.at > first && sample.at <= times.endedAt + graceMs));
  const startup = figures(samples.filter(sample => sample.at >= times.startedAt && sample.at <= first));
  const before = figures(samples.filter(sample => sample.at < times.startedAt));
  return { device, steady, startup, before };
}
