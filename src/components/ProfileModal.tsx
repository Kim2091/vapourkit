// src/components/ProfileModal.tsx — where a workflow's time goes.
//
// A short profile run from the playhead (or the segment's start): the
// verdict first, then the run's figures, then a row per step with how many
// threads were inside it against what it can hold. A model step is read
// against its streams, with the threads beyond them shown as waiting; a
// filter that runs one frame at a time against one thread; the rest against
// the thread pool. Rows open to their parts and VapourSynth's nodes.

import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { Activity, ChevronRight, Copy, Cpu, FileJson, Loader2, Play, Square, AlertTriangle, CheckCircle } from 'lucide-react';
import { ModalShell } from './ModalShell';
import type { ProfileReport, StageTiming } from '../../electron/profileReport';
import { ceilingText } from '../../electron/profileReport';
import { fill, headlineFigures, insideText, nodeLabel, partLabel, profileSteps, type StepRow } from '../utils/profileView';

export type ProfileLength = 60 | 150 | 300;

/** The workflow to profile, as the processing run takes it. */
export interface ProfileTarget {
  videoPath: string;
  defaultBackend: string;
  filters: object[];
  numStreams: number;
  segment?: { enabled: boolean; startFrame: number; endFrame: number };
  timeline?: Parameters<typeof window.electronAPI.startProfile>[0]['timeline'];
  playhead: number;
  sourceFrames: number;
  /** Where the run starts, as the user reads it (the playhead, or the segment's start). */
  startLabel: string;
}

interface ProfileModalProps {
  show: boolean;
  target: ProfileTarget | null;
  /** Why a run cannot start now, or null. */
  blockedReason: string | null;
  onClose: () => void;
  onLog?: (line: string) => void;
}

const buttonBase = 'h-7 px-2.5 rounded inline-flex items-center gap-1.5 text-[11.5px] font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
const primaryButton = `${buttonBase} bg-accent-500 text-ink-950 hover:bg-accent-400`;
const quietButton = `${buttonBase} bg-ink-850 border border-ink-750 text-ink-300 hover:bg-ink-800 hover:border-ink-700`;
const dangerButton = `${buttonBase} bg-bad-600 text-white hover:bg-bad-500`;
const label = 'block text-[10.5px] font-display font-semibold uppercase tracking-[0.1em] text-ink-500 mb-1';

const VERDICT_TONE: Record<string, string> = {
  gpu: 'border-accent-500/40 bg-accent-500/10 text-accent-300',
  'model-not-gpu': 'border-warn-500/40 bg-warn-500/10 text-warn-300',
  'model-queue': 'border-warn-500/40 bg-warn-500/10 text-warn-300',
  serial: 'border-warn-500/40 bg-warn-500/10 text-warn-300',
  cpu: 'border-accent-500/40 bg-accent-500/10 text-accent-300',
  consumer: 'border-ink-600 bg-ink-850 text-ink-200',
  idle: 'border-ink-600 bg-ink-850 text-ink-200',
};

const Figure = ({ name, value, hint }: { name: string; value: string; hint?: string }) => (
  <div className="min-w-0" title={hint}>
    <div className="text-[10.5px] font-display font-semibold uppercase tracking-[0.1em] text-ink-500">{name}</div>
    <div className="text-[14px] font-medium text-ink-100 tabular-nums truncate">{value}</div>
  </div>
);

/** Threads inside against capacity. A model's waiting threads run past the end, in the warning colour. */
const Bar = memo(({ row }: { row: StepRow }) => {
  const full = Math.min(1, fill(row));
  const over = row.kind === 'model' && (row.waiting ?? 0) > 0.05;
  const tone = row.flagged ? 'bg-warn-400' : row.kind === 'model' ? 'bg-accent-500' : 'bg-ink-400';
  return (
    <div className="h-2 w-full rounded-sm bg-ink-800 overflow-hidden flex" aria-hidden="true">
      <div className={`h-full ${tone}`} style={{ width: `${(over ? 1 / Math.max(1, fill(row)) : full) * 100}%` }} />
      {over && <div className="h-full bg-warn-500/45" style={{ width: `${(1 - 1 / Math.max(1, fill(row))) * 100}%` }} />}
    </div>
  );
});
Bar.displayName = 'ProfileBar';

const StageRows = memo(({ stage, frames }: { stage: StageTiming; frames: number }) => (
  <>
    <div className="grid grid-cols-[minmax(0,1fr)_180px_72px_76px] gap-3 items-center pl-9 pr-4 py-1 text-[11.5px] text-ink-300">
      <span className="truncate">{partLabel(stage)}</span>
      <span className="tabular-nums text-ink-400">{stage.inside.toFixed(2)}</span>
      <span className="tabular-nums text-right text-ink-400">{stage.msPerFrame.toFixed(2)}</span>
      <span />
    </div>
    {stage.nodes.filter(nodes => nodes.seconds > 0 || stage.nodes.length === 1).map(nodes => (
      <div key={`${nodes.call}\n${nodes.name}\n${nodes.mode}`} className="grid grid-cols-[minmax(0,1fr)_180px_72px_76px] gap-3 items-center pl-14 pr-4 py-0.5 text-[11px] text-ink-500">
        <span className="truncate font-mono">{nodeLabel(nodes)}</span>
        <span className="tabular-nums">{nodes.inside.toFixed(2)}</span>
        <span className="tabular-nums text-right">{((nodes.seconds * 1000) / frames).toFixed(2)}</span>
        <span className="truncate">{nodes.mode}</span>
      </div>
    ))}
  </>
));
StageRows.displayName = 'ProfileStageRows';

const StepLine = memo(({ row, report }: { row: StepRow; report: ProfileReport }) => {
  const [open, setOpen] = useState(false);
  const expandable = row.stages.length > 0;
  const ceiling = row.stages.find(stage => stage.ceiling)?.ceiling;
  return (
    <div className={`border-b border-ink-900 ${row.flagged ? 'bg-warn-500/[0.06]' : ''}`}>
      <button
        type="button"
        onClick={() => expandable && setOpen(value => !value)}
        aria-expanded={expandable ? open : undefined}
        disabled={!expandable}
        className="w-full grid grid-cols-[minmax(0,1fr)_180px_72px_76px] gap-3 items-center px-4 py-1.5 text-left hover:bg-ink-850 disabled:hover:bg-transparent disabled:cursor-default"
      >
        <span className="flex items-center gap-1.5 min-w-0">
          <ChevronRight className={`w-3.5 h-3.5 flex-shrink-0 text-ink-500 transition-transform ${open ? 'rotate-90' : ''} ${expandable ? '' : 'invisible'}`} />
          <span className="min-w-0 truncate text-[12.5px] text-ink-100">
            {row.where && <span className="text-ink-500">{row.where} · </span>}
            {row.label}
            {row.kind === 'model' && <span className="ml-1.5 text-[10.5px] uppercase tracking-[0.08em] text-accent-400">model</span>}
            {row.kind === 'serial' && <span className="ml-1.5 text-[10.5px] uppercase tracking-[0.08em] text-ink-500">one at a time</span>}
            {row.notReached && <span className="ml-1.5 text-[11px] text-warn-400">not in the graph</span>}
          </span>
        </span>
        <span className="min-w-0">
          {!row.notReached && <>
            <Bar row={row} />
            <span className="block mt-0.5 text-[10.5px] text-ink-400 tabular-nums truncate">{insideText(row)}</span>
          </>}
        </span>
        <span className="text-[12px] tabular-nums text-right text-ink-200">{row.notReached ? '-' : row.msPerFrame.toFixed(2)}</span>
        <span className="text-[11px] text-ink-500 truncate">{row.mode}</span>
      </button>
      {ceiling && (
        <p className={`pl-9 pr-4 pb-1.5 -mt-0.5 text-[11px] ${ceiling.error ? 'text-ink-500' : 'text-ink-300'}`}>{ceilingText(ceiling, report.fps)}</p>
      )}
      {open && <div className="pb-1.5">{row.stages.map(stage => <StageRows key={String(stage.key)} stage={stage} frames={report.frames} />)}</div>}
    </div>
  );
});
StepLine.displayName = 'ProfileStepLine';

const ReportView = memo(({ report }: { report: ProfileReport }) => {
  const steps = useMemo(() => profileSteps(report), [report]);
  const figures = headlineFigures(report);
  const vspipe = figures.processes.find(process => process.name === 'vspipe')?.threads;
  const ffmpeg = figures.processes.find(process => process.name === 'ffmpeg')?.threads;
  return (
    <>
      <div className="px-4 py-3 border-b border-ink-900">
        <div className={`flex items-start gap-2 px-3 py-2 rounded border text-[12.5px] leading-relaxed ${VERDICT_TONE[report.verdict.kind] ?? VERDICT_TONE.idle}`} data-profile-verdict={report.verdict.kind}>
          <Activity className="w-4 h-4 mt-0.5 flex-shrink-0" />
          <span>{report.verdict.text}</span>
        </div>
      </div>
      <div className="px-4 py-3 border-b border-ink-900 grid grid-cols-6 gap-3">
        <Figure name="Speed" value={`${figures.fps.toFixed(1)} fps`} hint={`${report.frames} frames in ${report.wallSeconds.toFixed(2)} s`} />
        <Figure name="GPU" value={figures.gpu === null ? 'n/a' : `${Math.round(figures.gpu)}%`} hint={figures.gpuNote ?? 'Average utilisation from the first frame to the end of the run'} />
        <Figure name="VRAM" value={figures.vram ? `${(figures.vram.used / 1024).toFixed(1)} / ${(figures.vram.total / 1024).toFixed(1)} GB` : 'n/a'} hint="The most in use on the GPU during the run, by every program" />
        <Figure name="CPU threads" value={`${figures.cpuThreads.toFixed(1)} / ${figures.threads}`} hint="Average threads busy in the filter graph outside the models" />
        <Figure name="Processes" value={[vspipe !== undefined && vspipe !== null ? `vspipe ${vspipe.toFixed(1)}` : null, ffmpeg !== undefined && ffmpeg !== null ? `ffmpeg ${ffmpeg.toFixed(1)}` : null].filter(Boolean).join(' · ') || 'n/a'} hint="Average CPU threads each process kept busy" />
        <Figure name="Startup" value={figures.startup === null ? 'n/a' : `${figures.startup.toFixed(2)} s`} hint="From starting vspipe to its first frame: loading the script and any engine" />
      </div>
      {report.encoder && figures.encoder !== null && (
        <p className="px-4 py-1.5 border-b border-ink-900 text-[11px] text-ink-400">The GPU's video encoder was {Math.round(figures.encoder)}% busy. One NVENC session at full speed reads about half, so this is not a 100% scale.</p>
      )}
      {figures.busyBefore !== null && (
        <p className="px-4 py-1.5 border-b border-ink-900 text-[11px] text-warn-400">The GPU was already {Math.round(figures.busyBefore)}% busy before the run: another program is using it, so these figures are not this workflow's alone.</p>
      )}
      {figures.gpu === null && figures.gpuNote && (
        <p className="px-4 py-1.5 border-b border-ink-900 text-[11px] text-ink-500">{figures.gpuNote}.</p>
      )}
      <div className="grid grid-cols-[minmax(0,1fr)_180px_72px_76px] gap-3 px-4 py-1.5 bg-ink-850 border-b border-ink-800 text-[10.5px] font-display font-semibold uppercase tracking-[0.1em] text-ink-500">
        <span className="pl-5">Step</span>
        <span>Threads inside</span>
        <span className="text-right">ms / frame</span>
        <span>Mode</span>
      </div>
      <div data-profile-steps>
        {steps.map(row => <StepLine key={row.id} row={row} report={report} />)}
      </div>
      <p className="px-4 py-2.5 text-[11px] leading-relaxed text-ink-500">
        Threads inside a step is the time spent in it over the run's length: how many threads were in it on average. A model counts the threads waiting for its streams too. Under contention thread time is inflated, and ModifyFrame and FrameEval run one frame at a time whatever mode they report.
      </p>
    </>
  );
});
ReportView.displayName = 'ProfileReportView';

type RunState =
  | { status: 'idle' }
  | { status: 'running'; message: string; done?: number; total?: number }
  | { status: 'done'; report: ProfileReport; text: string; savedTo: string | null; settings: { frames: ProfileLength; includeEncoder: boolean } }
  | { status: 'error'; error: string };

export const ProfileModal = memo<ProfileModalProps>(({ show, target, blockedReason, onClose, onLog }) => {
  const [frames, setFrames] = useState<ProfileLength>(150);
  const [includeEncoder, setIncludeEncoder] = useState(false);
  const [modelCeiling, setModelCeiling] = useState(false);
  const [state, setState] = useState<RunState>({ status: 'idle' });
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const running = state.status === 'running';

  useEffect(() => {
    if (!running) return;
    return window.electronAPI.onProfileProgress(update => {
      setState(current => (current.status === 'running' ? { status: 'running', message: update.message, done: update.done, total: update.total } : current));
    });
  }, [running]);

  const start = useCallback(async () => {
    if (!target) return;
    setState({ status: 'running', message: 'Starting' });
    setSaved(null);
    onLog?.(`=== Profiling ${frames} frames from ${target.startLabel}${includeEncoder ? ', through the encoder' : ''} ===`);
    try {
      const result = await window.electronAPI.startProfile({
        videoPath: target.videoPath,
        defaultBackend: target.defaultBackend,
        filters: target.filters,
        numStreams: target.numStreams,
        segment: target.segment,
        timeline: target.timeline,
        playhead: target.playhead,
        sourceFrames: target.sourceFrames,
        frames,
        includeEncoder,
        modelCeiling,
      });
      if (result.success) {
        setState({ status: 'done', report: result.report, text: result.text, savedTo: result.savedTo, settings: { frames, includeEncoder } });
        onLog?.(result.report.verdict.text);
      } else if (result.error === 'Canceled') {
        setState({ status: 'idle' });
        onLog?.('Profile stopped');
      } else {
        setState({ status: 'error', error: result.error });
        onLog?.(`Profile failed: ${result.error}`);
      }
    } catch (error) {
      setState({ status: 'error', error: error instanceof Error ? error.message : String(error) });
    }
  }, [target, frames, includeEncoder, modelCeiling, onLog]);

  const stop = useCallback(() => { void window.electronAPI.cancelProfile(); }, []);

  const close = useCallback(() => {
    if (running) void window.electronAPI.cancelProfile();
    onClose();
  }, [running, onClose]);

  const copy = useCallback(async () => {
    if (state.status !== 'done') return;
    await navigator.clipboard.writeText(state.text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  }, [state]);

  const save = useCallback(async () => {
    if (state.status !== 'done') return;
    const result = await window.electronAPI.saveProfileReport(JSON.stringify({ version: 1, createdAt: new Date().toISOString(), ...state.settings, report: state.report, text: state.text }, null, 1));
    if (result.success && result.path) setSaved(result.path);
    else if (result.error) setState({ status: 'error', error: result.error });
  }, [state]);

  if (!show) return null;

  return (
    <ModalShell
      title="Profile"
      icon={Activity}
      onClose={close}
      closeLabel="Close the profile"
      className="max-w-4xl w-full max-h-[90vh] overflow-hidden flex flex-col"
      panelProps={{ role: 'dialog', 'aria-label': 'Profile', 'data-profile-modal': '' } as React.HTMLAttributes<HTMLDivElement>}
    >
      <div className="flex-shrink-0 px-4 py-3 border-b border-ink-800 flex items-end gap-5 flex-wrap">
        <div>
          <span className={label}>Length</span>
          <div className="inline-flex rounded border border-ink-750 overflow-hidden" role="radiogroup" aria-label="Frames to profile">
            {([60, 150, 300] as const).map(value => (
              <button
                key={value}
                role="radio"
                aria-checked={frames === value}
                disabled={running}
                onClick={() => setFrames(value)}
                className={`h-7 px-3 text-[11.5px] font-medium tabular-nums border-r border-ink-750 last:border-r-0 transition-colors disabled:cursor-not-allowed ${
                  frames === value ? 'bg-accent-500/15 text-accent-300' : 'bg-ink-850 text-ink-400 hover:text-ink-200'}`}
              >
                {value} frames
              </button>
            ))}
          </div>
        </div>
        <div className="min-w-0">
          <span className={label}>From</span>
          <span className="block h-7 leading-7 text-[12px] text-ink-300 tabular-nums">{target?.startLabel ?? '-'}</span>
        </div>
        <label className="flex items-center gap-2 h-7 text-[12px] text-ink-300 cursor-pointer select-none" title="Run the frames through your video encoder settings into nothing, as a render does, instead of to nowhere. Audio and the container are left out.">
          <input type="checkbox" className="accent-accent-500" checked={includeEncoder} disabled={running} onChange={event => setIncludeEncoder(event.target.checked)} />
          Include encoder
        </label>
        <label className="flex items-center gap-2 h-7 text-[12px] text-ink-300 cursor-pointer select-none" title="After the run, time each TensorRT model on its own on the GPU, with no copies, at the same size and streams">
          <input type="checkbox" className="accent-accent-500" checked={modelCeiling} disabled={running} onChange={event => setModelCeiling(event.target.checked)} />
          Time models alone (TensorRT)
        </label>
        <div className="flex-1" />
        {running ? (
          <button className={dangerButton} onClick={stop}><Square className="w-3.5 h-3.5" />Stop</button>
        ) : (
          <button className={primaryButton} onClick={() => void start()} disabled={!target || !!blockedReason} title={blockedReason ?? undefined}>
            <Play className="w-3.5 h-3.5" />{state.status === 'done' ? 'Run again' : 'Run profile'}
          </button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto min-h-[160px]">
        {state.status === 'idle' && (
          <div className="px-4 py-6 text-[12px] leading-relaxed text-ink-400 space-y-2">
            <p>Runs a short stretch of the workflow and shows where the time goes, step by step: which step holds the run back, and whether that is the GPU, one filter that works a frame at a time, or the CPU.</p>
            <p className="text-ink-500">Nothing is written. A model engine that is not built yet is built first, which can take minutes.</p>
            {blockedReason && <p className="flex items-center gap-1.5 text-warn-400"><AlertTriangle className="w-3.5 h-3.5" />{blockedReason}</p>}
          </div>
        )}
        {state.status === 'running' && (
          <div className="px-4 py-6">
            <div className="flex items-center gap-2 text-[12.5px] text-ink-200">
              <Loader2 className="w-4 h-4 animate-spin text-accent-400" />
              <span>{state.message}</span>
            </div>
            {state.total ? (
              <div className="mt-3 h-1.5 rounded bg-ink-800 overflow-hidden">
                <div className="h-full bg-accent-500 transition-all duration-200" style={{ width: `${Math.min(100, ((state.done ?? 0) / state.total) * 100)}%` }} />
              </div>
            ) : null}
          </div>
        )}
        {state.status === 'error' && (
          <div className="px-4 py-3 bg-bad-500/5">
            <p className="text-[11.5px] leading-relaxed text-bad-300 whitespace-pre-wrap">{state.error}</p>
          </div>
        )}
        {state.status === 'done' && <ReportView report={state.report} />}
      </div>

      <div className="flex-shrink-0 flex items-center gap-2 px-4 py-2.5 border-t border-ink-800 bg-ink-850">
        <Cpu className="w-3.5 h-3.5 text-ink-500 flex-shrink-0" />
        <span className="flex-1 text-[11px] text-ink-500 truncate" title={saved ?? (state.status === 'done' ? state.savedTo ?? undefined : undefined)}>
          {saved ? `Saved to ${saved}` : state.status === 'done' && state.savedTo ? `Report kept with the logs: ${state.savedTo}` : 'GPU figures need an NVIDIA GPU.'}
        </span>
        <button className={quietButton} onClick={() => void copy()} disabled={state.status !== 'done'}>
          {copied ? <CheckCircle className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
          {copied ? 'Copied' : 'Copy as text'}
        </button>
        <button className={quietButton} onClick={() => void save()} disabled={state.status !== 'done'}>
          <FileJson className="w-3.5 h-3.5" />
          Save JSON
        </button>
      </div>
    </ModalShell>
  );
});
ProfileModal.displayName = 'ProfileModal';
