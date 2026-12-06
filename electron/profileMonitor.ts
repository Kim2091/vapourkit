// electron/profileMonitor.ts
//
// What a profile run measures outside the script: the chosen GPU through one
// streaming nvidia-smi (gpuSampler.ts), and the CPU of vspipe and ffmpeg
// (processCpu.ts). Only the stretch from the first frame to the end of the
// run counts; before it is startup, given on its own.

import { GpuSampler, summariseGpu } from './gpuSampler';
import { ProcessCpuSampler } from './processCpu';
import type { Platform } from './platform/types';
import type { ProfileMeasurements } from './profileReport';
import type { ProfileMonitor, ProfileRunTimes } from './profileRun';

export interface ProfileMonitorOptions {
  /** nvidia-smi's `-i`: gpuDeviceFor(the chosen GPU), or null for a GPU nvidia-smi does not cover. */
  gpuDevice: string | null;
  nvidiaSmi?: string;
  /** Windows: the bundled Python and include/vk_profile.py, for the CPU helper. */
  python?: { executable: string; script: string; env?: NodeJS.ProcessEnv };
  platform?: Platform;
  intervalMs?: number;
}

/**
 * Starts the GPU stream before the run, so it is already printing when
 * vspipe starts; nvidia-smi takes a moment to come up.
 */
export async function startProfileMonitor(options: ProfileMonitorOptions): Promise<ProfileMonitor> {
  const gpu = await GpuSampler.start(options.gpuDevice, { command: options.nvidiaSmi, intervalMs: options.intervalMs });
  // nvidia-smi reads every GPU device-wide, so a first look before the run
  // says whether something else was already busy on it.
  await gpu?.firstSample();
  const cpu = new ProcessCpuSampler({ platform: options.platform, python: options.python, intervalMs: options.intervalMs });
  // nvidia-smi is the only source: another vendor's GPU, or no nvidia-smi, has no figures.
  const gpuNote = 'GPU utilisation is unavailable on this GPU (it is read from nvidia-smi, NVIDIA only)';
  const stop = () => {
    gpu?.stop();
    cpu.stop();
  };
  return {
    started: pids => cpu.start(pids),
    firstFrame: () => cpu.read(),
    lastFrame: () => cpu.read(),
    finish: async (times: ProfileRunTimes): Promise<ProfileMeasurements> => {
      // nvidia-smi's next line averages over the run's last moments; wait for it, briefly.
      const deadline = Date.now() + (options.intervalMs ?? 500) + 100;
      while (gpu && Date.now() < deadline && !gpu.samples.some(sample => sample.at > times.endedAt)) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      stop();
      const from = times.firstFrameAt ?? times.endedAt;
      const summary = gpu ? summariseGpu(gpu.device, gpu.samples, times) : null;
      const tooShort = summary !== null && summary.steady.samples === 0;
      return {
        gpu: summary,
        ...(summary === null ? { gpuNote } : tooShort ? { gpuNote: 'The run was too short for a GPU sample; try a longer one' } : {}),
        // The reading at the last frame is taken just after endedAt is stamped.
        processes: cpu.summary(from, times.endedAt + 50),
        startupSeconds: times.firstFrameAt === null ? null : (times.firstFrameAt - times.startedAt) / 1000,
      };
    },
    abandon: stop,
  };
}
