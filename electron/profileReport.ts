// electron/profileReport.ts
//
// Where a profile run's time went, read from what vspipe leaves behind.
//
// `vspipe --filter-time-graph` writes the output's filter graph in dot format
// with the time spent in each node. The nodes are VapourSynth's, not the
// user's steps, so a profile script (ScriptConfig.profile) puts a marker node
// after each stage: a SetFrameProps whose `_vk_stage` value is in the dot.
// Everything upstream of a marker that no earlier marker owns is its stage.
//
// A node's time is wall time inside its frame callback, summed over threads.
// It is not work done:
//   - a model node counts every thread waiting for one of its streams, so a
//     GPU-bound model with one stream showed 30 threads inside it;
//   - a serial filter can never show more than one.
// So a share of the total says little. Each stage is given as the average
// number of threads inside it (its time over the render's wall time) and read
// against what it can hold: its streams for a model, one for a serial filter,
// the thread pool for everything else.

import type { ProfileStage } from './scriptRenderer';
import type { GpuSummary } from './gpuSampler';
import type { ProcessCpu } from './processCpu';

export interface TimingNode {
  id: string;
  /** The filter's name, e.g. `Bicubic`. */
  name: string;
  /** VapourSynth's filter mode as vspipe prints it: `parallel`, `parreq`, `unordered`... */
  mode: string;
  seconds: number;
  /** The call that made it, e.g. `resize.Bicubic`; one call can make several nodes. */
  call: string;
  /** The call's arguments as `key=value`. */
  args: string[];
}

export interface TimingGraph {
  nodes: Map<string, TimingNode>;
  /** [from, to]: `to` reads `from`. */
  edges: Array<[string, string]>;
}

const QUOTED = '"((?:[^"\\\\]|\\\\.)*)"';
const CLUSTER_LABEL = new RegExp(`^\\s*label=${QUOTED}\\s*;?\\s*$`);
const NODE = new RegExp(`^\\s*(n\\d+)\\s*\\[label=${QUOTED}`);
const EDGE = /^\s*(n\d+)\s*->\s*(n\d+)/;

/** Parses vspipe's timing graph. Lines it does not know are skipped. */
export function parseTimingGraph(dot: string): TimingGraph {
  const nodes = new Map<string, TimingNode>();
  const edges: Array<[string, string]> = [];
  let call = '';
  let args: string[] = [];
  for (const line of dot.split(/\r?\n/)) {
    if (/^\s*subgraph\b/.test(line)) {
      call = '';
      args = [];
      continue;
    }
    const cluster = CLUSTER_LABEL.exec(line);
    if (cluster) {
      [call, ...args] = cluster[1].split('\\n');
      continue;
    }
    const node = NODE.exec(line);
    if (node) {
      const [name, ...rest] = node[2].split('\\n');
      const field = (prefix: string) => rest.find(part => part.startsWith(prefix))?.slice(prefix.length) ?? '';
      const seconds = Number.parseFloat(field('Time (s): '));
      nodes.set(node[1], { id: node[1], name, mode: field('Mode: '), seconds: Number.isFinite(seconds) ? seconds : 0, call, args });
      continue;
    }
    const edge = EDGE.exec(line);
    if (edge) edges.push([edge[1], edge[2]]);
  }
  return { nodes, edges };
}

export interface VspipeTiming {
  /** Script evaluation, which is where an engine loads. Null when vspipe did not say. */
  evaluationSeconds: number | null;
  frames: number | null;
  /** The render alone, from the first request to the last frame. */
  seconds: number | null;
}

/**
 * What `vspipe -p` wrote to stderr. Progress lines end in a carriage return,
 * and the last line's wording depends on the container.
 */
export function parseVspipeTiming(stderr: string): VspipeTiming {
  const timing: VspipeTiming = { evaluationSeconds: null, frames: null, seconds: null };
  for (const line of stderr.split(/\r?\n|\r/)) {
    const evaluated = /Script evaluation done in ([\d.]+) seconds/.exec(line);
    if (evaluated) timing.evaluationSeconds = Number.parseFloat(evaluated[1]);
    const output = /Output (\d+) (?:video )?frames\b.* in ([\d.]+) seconds/.exec(line);
    if (output) {
      timing.frames = Number.parseInt(output[1], 10);
      timing.seconds = Number.parseFloat(output[2]);
    }
  }
  return timing;
}

/** One kind of node in a stage: every `Bicubic` of it, say. */
export interface StageNodes {
  name: string;
  call: string;
  mode: string;
  count: number;
  seconds: number;
  /** Average threads inside these nodes. */
  inside: number;
  kind: 'model' | 'serial' | 'cpu';
}

/** The TensorRT engine a model stage runs, read from the call in the graph. */
export interface ModelEngine {
  path: string;
  /** The model's input clips' size and format, e.g. 640x360 RGBH. */
  width: number;
  height: number;
  format: string;
  streams: number;
}

/** How fast the engine runs alone: inference on device buffers, no copies (include/vk_profile.py trt). */
export interface InferenceCeiling {
  fps: number;
  msPerInference: number;
  streams: number;
  /** Set instead of the figures when the measurement failed. */
  error?: string;
}

export interface StageTiming {
  /** The marker's key, or what the nodes are when no marker owns them. */
  key: number | 'output' | 'unattributed';
  label: string;
  where: string;
  part: ProfileStage['part'] | 'output' | 'unattributed';
  step: string | null;
  seconds: number;
  /** Average threads inside the stage. */
  inside: number;
  /** Thread time per frame; it is above the frame's wall time when threads overlap. */
  msPerFrame: number;
  /** A model stage's streams. */
  streams?: number;
  /** A TensorRT model stage's engine, when the graph names one. */
  engine?: ModelEngine;
  /** Added after the run when the inference-only measurement was asked for. */
  ceiling?: InferenceCeiling;
  nodes: StageNodes[];
}

export type ProfileVerdictKind =
  /** Threads queue on a model and the GPU is busy. */
  | 'gpu'
  /** Threads queue on a model and the GPU is not busy: its copies, or its CPU side. */
  | 'model-not-gpu'
  /** Threads queue on a model; nothing says how busy the GPU is. */
  | 'model-queue'
  /** One filter that runs a frame at a time is always busy. */
  | 'serial'
  /** The thread pool is full. */
  | 'cpu'
  /** Nothing in the graph is full: it waits on whatever reads its output. */
  | 'consumer'
  /** Nothing in the graph is full and nothing reads its output. */
  | 'idle';

export interface ProfileVerdict {
  kind: ProfileVerdictKind;
  text: string;
  /** The stage the verdict names. */
  stage?: number | 'output' | 'unattributed';
}

/** What was measured around the run, outside the script. */
export interface ProfileMeasurements {
  /** Null when the GPU gives no figures; gpuNote says why. */
  gpu: GpuSummary | null;
  gpuNote?: string;
  /** CPU of vspipe, and of ffmpeg in an encoder run. */
  processes: ProcessCpu[];
  /** From starting vspipe to its first frame: script evaluation, engine loading and the first frame. */
  startupSeconds: number | null;
}

export interface ProfileReport {
  frames: number;
  wallSeconds: number;
  fps: number;
  evaluationSeconds: number | null;
  threads: number;
  stages: StageTiming[];
  /** Markers the graph does not have: a stage vspipe could not see. */
  notReached: ProfileStage[];
  /** Average threads in everything but model nodes. */
  cpuInside: number;
  /** Average threads in the whole graph. */
  totalInside: number;
  verdict: ProfileVerdict;
  /** True when the run went through the user's encoder, not to nowhere. */
  encoder: boolean;
  measurements?: ProfileMeasurements;
}

export interface ProfileInput {
  /** The dot file `--filter-time-graph` wrote. */
  dot: string;
  /** vspipe's stderr from the same run. */
  stderr: string;
  /** The script's stages (profileStages). */
  stages: ProfileStage[];
  /** VapourSynth's thread count. */
  threads: number;
  /** Steady-state GPU utilisation in percent, when something measured it. */
  gpuUtilisation?: number | null;
  /** True when an encoder read the output; false when it went nowhere. */
  hasConsumer?: boolean;
  /** GPU and process figures; their steady GPU utilisation is used when gpuUtilisation is not given. */
  measurements?: ProfileMeasurements;
}

/** Filters whose frames come from a Python callback: one runs at a time, whatever mode they report. */
const PYTHON_CALLBACK = new Set(['ModifyFrame', 'FrameEval']);
const PARALLEL_MODES = new Set(['parallel', 'parreq']);
/** Threads beyond a model's streams before it counts as queued on. Measured: 0.5 to 0.9 idle, 30 when GPU-bound. */
const QUEUE_MARGIN = 0.5;
const SERIAL_FULL = 0.9;
const POOL_FULL = 0.8;
const GPU_BUSY = 80;

function nodeKind(node: TimingNode): StageNodes['kind'] {
  if (node.name === 'Model') return 'model';
  if (PYTHON_CALLBACK.has(node.name) || !PARALLEL_MODES.has(node.mode)) return 'serial';
  return 'cpu';
}

function markerKey(node: TimingNode): number | null {
  if (node.name !== 'SetFrameProps') return null;
  const value = node.args.find(arg => arg.startsWith('_vk_stage='))?.slice('_vk_stage='.length);
  return value !== undefined && /^\d+$/.test(value) ? Number.parseInt(value, 10) : null;
}

/** `engine_path=...`, the clips' `[RGBH:640x360]` and `num_streams=2` of a `trt.Model` call. */
export function modelEngine(node: Pick<TimingNode, 'call' | 'args'>): ModelEngine | undefined {
  if (node.call !== 'trt.Model') return undefined;
  const arg = (key: string) => node.args.find(entry => entry.startsWith(`${key}=`))?.slice(key.length + 1);
  const path = arg('engine_path');
  const clip = /\[([A-Za-z0-9]+):(\d+)x(\d+)\]/.exec(arg('clips') ?? '');
  if (!path || !clip) return undefined;
  const streams = Number.parseInt(arg('num_streams') ?? '1', 10);
  return { path, format: clip[1], width: Number.parseInt(clip[2], 10), height: Number.parseInt(clip[3], 10), streams: Number.isFinite(streams) && streams > 0 ? streams : 1 };
}

/**
 * Which stage each node belongs to. Markers are taken upstream first, as the
 * graph orders them, so a step that reads a side chain does not take the side
 * chain's nodes: the side chain's own markers have claimed them already.
 */
function attribute(graph: TimingGraph): { owner: Map<string, number | 'output' | 'unattributed'>; markers: Map<string, number> } {
  const up = new Map<string, string[]>();
  const down = new Map<string, string[]>();
  for (const [from, to] of graph.edges) {
    if (!graph.nodes.has(from) || !graph.nodes.has(to)) continue;
    (up.get(to) ?? up.set(to, []).get(to)!).push(from);
    (down.get(from) ?? down.set(from, []).get(from)!).push(to);
  }
  const markers = new Map<string, number>();
  for (const node of graph.nodes.values()) {
    const key = markerKey(node);
    if (key !== null) markers.set(node.id, key);
  }
  const walk = (start: string[], next: Map<string, string[]>, visit: (id: string) => boolean) => {
    const seen = new Set<string>();
    const stack = [...start];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      if (visit(id)) stack.push(...(next.get(id) ?? []));
    }
  };
  const markersAbove = (id: string) => {
    let count = 0;
    walk(up.get(id) ?? [], up, at => {
      if (markers.has(at)) count++;
      return true;
    });
    return count;
  };
  const order = [...markers.keys()]
    .map(id => ({ id, depth: markersAbove(id), key: markers.get(id)! }))
    .sort((a, b) => a.depth - b.depth || a.key - b.key);

  const owner = new Map<string, number | 'output' | 'unattributed'>();
  for (const { id, key } of order) {
    walk(up.get(id) ?? [], up, at => {
      if (owner.has(at) || markers.has(at)) return false;
      owner.set(at, key);
      return true;
    });
  }
  // What is left sits after the last marker, on the way to the output, unless
  // it is in a part of the graph no marker is in at all.
  const withMarker = new Set<string>();
  const either = new Map<string, string[]>();
  for (const id of graph.nodes.keys()) either.set(id, [...(up.get(id) ?? []), ...(down.get(id) ?? [])]);
  walk([...markers.keys()], either, at => {
    withMarker.add(at);
    return true;
  });
  for (const id of graph.nodes.keys()) {
    if (!owner.has(id) && !markers.has(id)) owner.set(id, withMarker.has(id) ? 'output' : 'unattributed');
  }
  return { owner, markers };
}

function verdictFor(report: Omit<ProfileReport, 'verdict' | 'encoder' | 'measurements'>, input: ProfileInput): ProfileVerdict {
  const named = (stage: StageTiming) => (stage.where ? `${stage.where}, ${stage.label}` : stage.label);
  const count = (value: number) => value.toFixed(1);

  let queued: { stage: StageTiming; inside: number; streams: number } | undefined;
  for (const stage of report.stages) {
    const inside = stage.nodes.filter(nodes => nodes.kind === 'model').reduce((sum, nodes) => sum + nodes.inside, 0);
    const streams = stage.streams ?? 1;
    if (inside > streams + QUEUE_MARGIN && (!queued || inside > queued.inside)) queued = { stage, inside, streams };
  }
  if (queued) {
    const waiting = `${count(queued.inside)} threads are inside the model ${named(queued.stage)}, which has ${queued.streams} ${queued.streams === 1 ? 'stream' : 'streams'}`;
    const gpu = input.gpuUtilisation ?? input.measurements?.gpu?.steady.utilisation ?? null;
    if (gpu === null) {
      const why = input.measurements?.gpuNote ?? 'GPU utilisation was not measured';
      return { kind: 'model-queue', stage: queued.stage.key, text: `${waiting}: threads are queueing on the model. ${why}, so this does not say whether the GPU or the copies to and from it are the limit.` };
    }
    return gpu >= GPU_BUSY
      ? { kind: 'gpu', stage: queued.stage.key, text: `${waiting}, and the GPU is ${Math.round(gpu)}% busy: the GPU is the limit.` }
      : { kind: 'model-not-gpu', stage: queued.stage.key, text: `${waiting}, but the GPU is only ${Math.round(gpu)}% busy: the limit is around the model, in its copies or its CPU side, not the GPU's own work.` };
  }

  let serial: { stage: StageTiming; nodes: StageNodes } | undefined;
  let python = 0;
  let pythonTop: { stage: StageTiming; nodes: StageNodes } | undefined;
  for (const stage of report.stages) {
    for (const nodes of stage.nodes) {
      if (nodes.kind !== 'serial') continue;
      // Several nodes of a kind each run one frame at a time, so each can be full.
      const each = nodes.inside / nodes.count;
      if (each >= SERIAL_FULL && (!serial || each > serial.nodes.inside / serial.nodes.count)) serial = { stage, nodes };
      if (PYTHON_CALLBACK.has(nodes.name)) {
        python += nodes.inside;
        if (!pythonTop || nodes.inside > pythonTop.nodes.inside) pythonTop = { stage, nodes };
      }
    }
  }
  // Python callbacks share one interpreter lock, so together they are one serial stage.
  if (!serial && python >= SERIAL_FULL && pythonTop) serial = pythonTop;
  if (serial) {
    return { kind: 'serial', stage: serial.stage.key, text: `${serial.nodes.name} in ${named(serial.stage)} runs one frame at a time and is always busy: it is the limit, though it uses one thread of ${report.threads}.` };
  }

  if (report.cpuInside >= POOL_FULL * report.threads) {
    const top = [...report.stages].sort((a, b) => cpuOf(b) - cpuOf(a))[0];
    return { kind: 'cpu', stage: top?.key, text: `${count(report.cpuInside)} of ${report.threads} threads are busy on the CPU: the CPU is the limit${top ? `, most of it in ${named(top)}` : ''}.` };
  }
  return input.hasConsumer
    ? { kind: 'consumer', text: `Only ${count(report.totalInside)} of ${report.threads} threads are busy and no stage is full: the run waits on the encoder or the pipe to it${consumerDetail(input.measurements)}.` }
    : { kind: 'idle', text: `Only ${count(report.totalInside)} of ${report.threads} threads are busy and no stage is full. Nothing in the graph stands out as the limit.` };
}

/** What the encoder side was doing, as far as it was measured. No threshold: one saturated NVENC session reads 45 to 50%. */
function consumerDetail(measurements: ProfileMeasurements | undefined): string {
  const parts: string[] = [];
  const ffmpeg = measurements?.processes.find(process => process.name === 'ffmpeg')?.threads;
  if (ffmpeg !== undefined && ffmpeg !== null) parts.push(`ffmpeg kept ${ffmpeg.toFixed(1)} CPU threads busy`);
  const nvenc = measurements?.gpu?.steady.encoder;
  if (nvenc !== undefined && nvenc !== null && nvenc > 0) parts.push(`the GPU's video encoder was ${Math.round(nvenc)}% busy`);
  return parts.length > 0 ? ` (${parts.join('; ')})` : '';
}

const cpuOf = (stage: StageTiming) => stage.nodes.filter(nodes => nodes.kind !== 'model').reduce((sum, nodes) => sum + nodes.inside, 0);

/** The report for one profile run. Throws when the run left nothing to read. */
export function buildProfileReport(input: ProfileInput): ProfileReport {
  const graph = parseTimingGraph(input.dot);
  if (graph.nodes.size === 0) throw new Error('The profile run wrote no timing graph.');
  const timing = parseVspipeTiming(input.stderr);
  if (!timing.frames || !timing.seconds) throw new Error('The profile run did not report how long it took.');
  const wall = timing.seconds;
  const frames = timing.frames;

  const { owner, markers } = attribute(graph);
  const declared = new Map(input.stages.map(stage => [stage.key, stage]));
  const reached = new Set(markers.values());
  const groups = new Map<number | 'output' | 'unattributed', TimingNode[]>();
  for (const key of reached) groups.set(key, []);
  for (const [id, key] of owner) (groups.get(key) ?? groups.set(key, []).get(key)!).push(graph.nodes.get(id)!);

  const rank = (key: number | 'output' | 'unattributed') => (key === 'output' ? Number.MAX_SAFE_INTEGER - 1 : key === 'unattributed' ? Number.MAX_SAFE_INTEGER : key);
  const stages: StageTiming[] = [...groups.entries()].sort((a, b) => rank(a[0]) - rank(b[0])).map(([key, members]) => {
    const byKind = new Map<string, StageNodes>();
    for (const node of members) {
      const id = `${node.call}\n${node.name}\n${node.mode}`;
      const entry = byKind.get(id) ?? byKind.set(id, { name: node.name, call: node.call, mode: node.mode, count: 0, seconds: 0, inside: 0, kind: nodeKind(node) }).get(id)!;
      entry.count++;
      entry.seconds += node.seconds;
    }
    const nodes = [...byKind.values()].sort((a, b) => b.seconds - a.seconds);
    for (const entry of nodes) entry.inside = entry.seconds / wall;
    const seconds = nodes.reduce((sum, entry) => sum + entry.seconds, 0);
    const stage = typeof key === 'number' ? declared.get(key) : undefined;
    const engine = members.map(modelEngine).find(found => found !== undefined);
    return {
      key,
      label: stage?.label ?? (key === 'output' ? 'Output conversion' : key === 'unattributed' ? 'Not attributed' : `Stage ${key}`),
      where: stage?.where ?? '',
      part: stage?.part ?? (typeof key === 'number' ? 'filter' : key),
      step: stage?.step ?? null,
      seconds,
      inside: seconds / wall,
      msPerFrame: (seconds * 1000) / frames,
      ...(stage?.streams === undefined ? {} : { streams: stage.streams }),
      ...(engine ? { engine } : {}),
      nodes,
    };
  });

  const totalInside = stages.reduce((sum, stage) => sum + stage.inside, 0);
  const cpuInside = stages.reduce((sum, stage) => sum + cpuOf(stage), 0);
  const report = {
    frames,
    wallSeconds: wall,
    fps: frames / wall,
    evaluationSeconds: timing.evaluationSeconds,
    threads: input.threads,
    stages,
    notReached: input.stages.filter(stage => !reached.has(stage.key)),
    cpuInside,
    totalInside,
  };
  return {
    ...report,
    verdict: verdictFor(report, input),
    encoder: input.hasConsumer === true,
    ...(input.measurements ? { measurements: input.measurements } : {}),
  };
}

const PART_NAME: Record<StageTiming['part'], string> = {
  source: '',
  timeline: '',
  'side-source': 'source',
  'to-rgb': 'to RGB and clamp',
  model: 'model',
  'to-yuv': 'to YUV',
  filter: '',
  output: '',
  unattributed: '',
};

/** GPU utilisation before the run above which something else is said to be using it. */
export const OTHERS_BUSY = 30;

const percent = (value: number | null | undefined) => (value === null || value === undefined ? null : `${Math.round(value)}%`);

/** The GPU, startup and process lines of the report. */
export function measurementLines(report: ProfileReport): string[] {
  const measured = report.measurements;
  if (!measured) return [];
  const lines: string[] = [];
  const gpu = measured.gpu?.steady;
  if (gpu && gpu.samples > 0) {
    const parts = [`GPU ${percent(gpu.utilisation) ?? '-'} busy`];
    if (gpu.memoryUsedMiB !== null && gpu.memoryTotalMiB !== null) parts.push(`VRAM ${(gpu.memoryUsedMiB / 1024).toFixed(1)} of ${(gpu.memoryTotalMiB / 1024).toFixed(1)} GB`);
    if (gpu.memoryActivity !== null) parts.push(`memory controller ${percent(gpu.memoryActivity)}`);
    if (report.encoder && gpu.encoder !== null) parts.push(`video encoder ${percent(gpu.encoder)}`);
    lines.push(`${parts.join(', ')} (${gpu.samples} ${gpu.samples === 1 ? 'sample' : 'samples'} from the first frame on)`);
  } else {
    lines.push(`GPU: ${measured.gpuNote ?? 'no figures'}`);
  }
  const before = measured.gpu?.before;
  if (before && before.utilisation !== null && before.utilisation >= OTHERS_BUSY) {
    lines.push(`The GPU was already ${percent(before.utilisation)} busy before the run: another program is using it, so these figures are not this workflow's alone.`);
  }
  if (measured.startupSeconds !== null) {
    const startupGpu = measured.gpu?.startup;
    const busy = startupGpu && startupGpu.samples > 0 && startupGpu.utilisation !== null ? `, GPU ${percent(startupGpu.utilisation)} busy meanwhile` : '';
    lines.push(`Startup: ${measured.startupSeconds.toFixed(2)} s to the first frame${busy}`);
  }
  const cpu = measured.processes.map(process => `${process.name} ${process.threads === null ? '-' : process.threads.toFixed(1)}`);
  if (cpu.length > 0) lines.push(`CPU threads busy per process: ${cpu.join(', ')}`);
  return lines;
}

/** A model stage's inference-only figure, against what the run reached. */
export function ceilingText(ceiling: InferenceCeiling, runFps: number): string {
  if (ceiling.error) return `Model alone: not measured (${ceiling.error})`;
  const share = ceiling.fps > 0 ? ` The run reached ${Math.round((runFps / ceiling.fps) * 100)}% of that.` : '';
  return `Model alone: ${ceiling.fps.toFixed(1)} fps, ${ceiling.msPerInference.toFixed(2)} ms per frame on one stream (${ceiling.streams} ${ceiling.streams === 1 ? 'stream' : 'streams'}, inference only, no copies).${share}`;
}

/** The report as text, for the log and for copying. */
export function formatProfileReport(report: ProfileReport): string {
  const lines: string[] = [];
  lines.push(report.verdict.text);
  lines.push('');
  const startup = report.evaluationSeconds === null ? '' : `, ${report.evaluationSeconds.toFixed(2)} s to load the script`;
  lines.push(`${report.frames} frames in ${report.wallSeconds.toFixed(2)} s (${report.fps.toFixed(2)} fps)${startup}`);
  lines.push(`Threads busy: ${report.totalInside.toFixed(1)} in the graph, ${report.cpuInside.toFixed(1)} of ${report.threads} outside models`);
  lines.push(...measurementLines(report));
  lines.push('');
  lines.push('Threads inside   ms/frame  Stage');
  for (const stage of report.stages) {
    const model = stage.nodes.filter(nodes => nodes.kind === 'model').reduce((sum, nodes) => sum + nodes.inside, 0);
    const capacity = model > 0 ? ` of ${stage.streams ?? 1}` : '';
    const part = PART_NAME[stage.part];
    const name = [stage.where, stage.label, part].filter(Boolean).join(', ');
    lines.push(`${(stage.inside.toFixed(2) + capacity).padStart(14)} ${stage.msPerFrame.toFixed(2).padStart(10)}  ${name}`);
    if (stage.ceiling) lines.push(`${''.padStart(25)}    ${ceilingText(stage.ceiling, report.fps)}`);
    for (const nodes of stage.nodes) {
      if (nodes.seconds === 0 && stage.nodes.length > 1) continue;
      const times = nodes.count > 1 ? ` x${nodes.count}` : '';
      // One call can make several kinds of node: BoxBlur's Transposes, say.
      const from = nodes.call && nodes.call.split('.').pop() !== nodes.name ? `${nodes.name} from ${nodes.call}` : nodes.call || nodes.name;
      lines.push(`${nodes.inside.toFixed(2).padStart(14)} ${((nodes.seconds * 1000) / report.frames).toFixed(2).padStart(10)}      ${from}${times} (${nodes.mode})`);
    }
  }
  for (const stage of report.notReached) {
    lines.push(`${'-'.padStart(14)} ${'-'.padStart(10)}  ${[stage.where, stage.label, PART_NAME[stage.part]].filter(Boolean).join(', ')}: not in the graph`);
  }
  return lines.join('\n') + '\n';
}
