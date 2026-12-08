// electron/profileTypes.ts
//
// The shapes a profile run's report is built from, apart from the main-process
// code that measures them (scriptRenderer, gpuSampler, processCpu), so the
// renderer can import profileReport.ts without pulling that code into its
// typecheck. Imports nothing; src/rendererImports.test.ts holds the renderer to that.

/** What one marker of a profile script stands for. */
export interface ProfileStage {
  /** The marker's `_vk_stage` value. */
  key: number;
  /** The step it closes, or null for the source and the timeline. */
  step: string | null;
  part: 'source' | 'timeline' | 'side-source' | 'to-rgb' | 'model' | 'to-yuv' | 'filter';
  /** The step's name as the user sees it. */
  label: string;
  /** '' for the main chain, otherwise the side chain or clip it belongs to. */
  where: string;
  /** A model's num_streams: how many threads can be at work in it. */
  streams?: number;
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

export interface ProcessCpu {
  name: string;
  /** Average threads the process kept busy from the first frame to the end of the run; null when too short to tell. */
  threads: number | null;
}
