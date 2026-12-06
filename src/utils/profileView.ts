// src/utils/profileView.ts — a profile report as the panel shows it.
//
// The report has a stage per marker: a model step is three (to RGB, the model,
// to YUV), a filter one. The panel shows a row per step, in the user's names,
// with its parts and nodes behind it. A model step's headline is the model
// node alone, against its streams: its conversions are CPU work and stay in
// the CPU figures (adding them would hide them under the model's queue).

import { OTHERS_BUSY, type ProfileReport, type StageNodes, type StageTiming } from '../../electron/profileReport';

export interface StepRow {
  /** Stable within one report. */
  id: string;
  label: string;
  /** '' for the main chain, otherwise the side chain or clip. */
  where: string;
  kind: 'model' | 'serial' | 'cpu' | 'other';
  /** Average threads inside the headline. */
  inside: number;
  /** What the headline is read against: streams, one, or the thread pool. */
  capacity: number;
  /** A model's threads at work (up to its streams) and queued beyond them. */
  working?: number;
  waiting?: number;
  msPerFrame: number;
  /** The mode of the node with the most time. */
  mode: string;
  stages: StageTiming[];
  /** The verdict names this step. */
  flagged: boolean;
  notReached?: boolean;
}

const PART_LABEL: Record<StageTiming['part'], string> = {
  source: 'Source',
  timeline: 'Timeline',
  'side-source': 'Source',
  'to-rgb': 'To RGB and clamp',
  model: 'Model',
  'to-yuv': 'To YUV',
  filter: 'Filter',
  output: 'Output conversion',
  unattributed: 'Not attributed',
};

export const partLabel = (stage: StageTiming): string => PART_LABEL[stage.part];

const modelInside = (stage: StageTiming) => stage.nodes.filter(nodes => nodes.kind === 'model').reduce((sum, nodes) => sum + nodes.inside, 0);

/** A node group as one line: `Bicubic from resize.Bicubic x6`. */
export function nodeLabel(nodes: StageNodes): string {
  const from = nodes.call && nodes.call.split('.').pop() !== nodes.name ? `${nodes.name} from ${nodes.call}` : nodes.call || nodes.name;
  return nodes.count > 1 ? `${from} ×${nodes.count}` : from;
}

/** The report's steps, in the order the stages run. */
export function profileSteps(report: ProfileReport): StepRow[] {
  const groups = new Map<string, StageTiming[]>();
  for (const stage of report.stages) {
    const id = stage.step !== null ? `${stage.where}\n${stage.step}` : `${stage.where}\n#${String(stage.key)}`;
    (groups.get(id) ?? groups.set(id, []).get(id)!).push(stage);
  }
  const named = report.verdict.stage;
  const rows: StepRow[] = [...groups].map(([id, stages]) => {
    const first = stages[0];
    const model = stages.find(stage => stage.part === 'model');
    const nodes = stages.flatMap(stage => stage.nodes);
    const top = [...nodes].sort((a, b) => b.seconds - a.seconds)[0];
    const flagged = named !== undefined && stages.some(stage => stage.key === named);
    const label = first.label || partLabel(first);
    if (model) {
      const inside = modelInside(model);
      const streams = model.streams ?? 1;
      return {
        id, label, where: first.where, kind: 'model', inside, capacity: streams,
        working: Math.min(inside, streams), waiting: Math.max(0, inside - streams),
        msPerFrame: model.msPerFrame, mode: top?.mode ?? '', stages, flagged,
      };
    }
    const inside = stages.reduce((sum, stage) => sum + stage.inside, 0);
    const serial = nodes.length > 0 && nodes.every(entry => entry.kind === 'serial' || entry.seconds === 0) && nodes.some(entry => entry.kind === 'serial');
    return {
      id, label, where: first.where,
      kind: first.key === 'output' || first.key === 'unattributed' ? 'other' : serial ? 'serial' : 'cpu',
      inside, capacity: serial ? 1 : report.threads,
      msPerFrame: stages.reduce((sum, stage) => sum + stage.msPerFrame, 0),
      mode: top?.mode ?? '', stages, flagged,
    };
  });
  for (const stage of report.notReached) {
    rows.push({
      id: `missing\n${stage.key}`, label: stage.label, where: stage.where, kind: 'other', inside: 0, capacity: 1,
      msPerFrame: 0, mode: '', stages: [], flagged: false, notReached: true,
    });
  }
  return rows;
}

/** How full a row is, 0 to 1, for its bar; a model's waiting threads run past 1. */
export function fill(row: StepRow): number {
  return row.capacity > 0 ? row.inside / row.capacity : 0;
}

/** The headline figure as text: `1.9 working, 28.6 waiting of 2 streams`, `0.98 of 1`. */
export function insideText(row: StepRow): string {
  if (row.kind === 'model') {
    const streams = `${row.capacity} ${row.capacity === 1 ? 'stream' : 'streams'}`;
    return row.waiting && row.waiting > 0.05
      ? `${row.working!.toFixed(1)} working, ${row.waiting.toFixed(1)} waiting · ${streams}`
      : `${row.inside.toFixed(2)} of ${streams}`;
  }
  return `${row.inside.toFixed(2)} of ${row.capacity}`;
}

/** The panel's figures above the table. Null where nothing was measured. */
export function headlineFigures(report: ProfileReport) {
  const gpu = report.measurements?.gpu?.steady;
  const measured = gpu && gpu.samples > 0;
  return {
    fps: report.fps,
    gpu: measured && gpu.utilisation !== null ? gpu.utilisation : null,
    vram: measured && gpu.memoryUsedMiB !== null && gpu.memoryTotalMiB !== null ? { used: gpu.memoryUsedMiB, total: gpu.memoryTotalMiB } : null,
    encoder: measured && report.encoder ? gpu.encoder : null,
    cpuThreads: report.cpuInside,
    threads: report.threads,
    startup: report.measurements?.startupSeconds ?? report.evaluationSeconds,
    processes: report.measurements?.processes ?? [],
    gpuNote: report.measurements?.gpuNote ?? null,
    /** The GPU's load before the run, when something else was already busy on it. */
    busyBefore: (() => {
      const before = report.measurements?.gpu?.before?.utilisation;
      return before !== undefined && before !== null && before >= OTHERS_BUSY ? before : null;
    })(),
  };
}
