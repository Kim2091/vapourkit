// electron/scriptRenderer.ts
//
// Builds a VapourSynth script's text from a workflow: the template filled in
// with the backend helper, the trims, the side chains, the steps and the
// preview outputs. No I/O and no app state - everything it needs comes in
// through RenderDeps - so it is the part the golden tests pin down, for
// either platform on any host. scriptGenerator.ts writes what it returns.
import { diffusionValues, isDiffusionModel } from './diffusionModels';
import * as path from 'path';
import type { Paths } from './platform/paths';
import { BACKENDS, normalizeBackendForPlatform, resolveFilterBackend, type BackendId, type FilterBackend } from './providers/descriptors';
import { getProvider } from './providers/registry';
import type { InferenceProvider } from './providers/types';
import { parseReferenceVideo } from './referenceVideo';
import { timecodesPathFor } from './sourceTiming';
import { pyPath, pyString } from './pythonLiteral';
import { timelineCustomClips, timelineEdlPathFor, timelineScriptCode, type TimelinePlan } from './timelinePlan';
import {
  layoutChains,
  resolveReference,
  SIDE_CHAIN_OUTPUT_BASE,
  GRADE_INPUT_OUTPUT_BASE,
  GRADE_INPUT_MARKER,
  sideChainLabel,
  sideChainLetter,
  sideChainRuns,
  stepTag,
  samePath,
  type Chain,
  type SideChainAlignment,
} from './chainGraph';
import type { ProfileStage } from './profileTypes';

export type ModelType = 'vsr' | 'image';

/**
 * One step naming another step's picture: `{{stage:source_id}}`, where
 * `source_id` is a variable of that filter holding the target step's id.
 *
 * Until now a filter could reach outside its own input in exactly one way —
 * the name `original_clip`, bound once near the top of the script — and moving
 * that binding took a step of its own whose entire job was `original_clip =
 * clip`. One name, one binding, and a marker in the list to move it.
 *
 * The reference is an id and not a position because a position is a claim that
 * stops being true the moment anything above it moves. An id either names a
 * step in the chain or it does not, and every way it can stop naming one is
 * answered below by a message rather than by a KeyError.
 */
const STAGE_REFERENCE = /\{\{\s*stage\s*:\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** The dict a referenced step's picture is written into, as the script runs. */
const STAGES = 'VK_STAGES';
/** A model's RGB output as the YUV every other step is handed. */
const MODEL_OUTPUT_YUV = 'core.resize.Point(clip, format=vs.YUV444P16, matrix_s="709", primaries_s="709", transfer_s="709")';

type StepLike = Pick<Filter, 'filterType' | 'modelPath' | 'code'>;

/** Whether a step writes any code: a model with no file and an empty custom filter write none. */
export function emitsCode(filter: StepLike): boolean {
  return filter.filterType === 'aiModel' ? !!filter.modelPath : filter.filterType === 'custom' && !!filter.code.trim();
}

/**
 * Whether a step is a model whose output the next running step of its chain,
 * also a model, takes as it is. Converting to YUV between the two would be
 * undone by the second model's own conversion to RGB, on the CPU, every frame.
 */
export function modelFeedsModel(filter: StepLike, next: StepLike | undefined): boolean {
  return filter.filterType === 'aiModel' && emitsCode(filter) && next?.filterType === 'aiModel' && emitsCode(next);
}

/** The shared runtime every generated script imports (include/, copied to data/config/). */
export const RUNTIME_FILES = ['vk_runtime.py', 'vk_gpus.py', 'vk_diffusion.py', 'vk_vosr2.py'];

/** The helpers a generated script imports from it. */
const RUNTIME_HELPERS = [
  'vk_backend', 'vk_device_id', 'vk_migx_model', 'vk_paired_by_time', 'vk_reference_video',
  'vk_open_video', 'vk_conform', 'vk_stage_missing', 'vk_interpolated_timing',
  'vk_timed_output', 'vk_avs_load', 'vk_avs_args', 'vk_avs_call',
];

/**
 * What a script depends on besides its config, all of it explicit, so a
 * script can be rendered for either platform on any host.
 */
export interface RenderDeps {
  /** The platform the script runs on. */
  platform: NodeJS.Platform;
  /** That platform's data-folder paths the script names (createPaths). */
  paths: Pick<Paths, 'CONFIG' | 'VSMLRT_MODELS' | 'TRTEXEC_SHIM' | 'MIGX_DRIVER_WIN'>;
  /** How a model runs, from the app config. */
  model: (modelPath: string) => { fp32: boolean; type: ModelType; temporalFrames?: number };
  /** The GPU chosen in Settings, as the script names it (gpuScriptTarget). */
  gpuTarget: string;
  /** The environment that selects that GPU (gpuEnvironmentEntries). */
  gpuEnv: Record<string, string>;
  /** Windows' SystemRoot, which the TensorRT engine builder needs. */
  systemRoot: string;
  /**
   * The spatial multiple an ONNX model's contract asks for (1 when it has
   * none). Backends that run the ONNX directly pad to it in the script; the
   * TensorRT loader reads it itself.
   */
  spatialMultiple?: (onnxFile: string) => number;
}

export interface Filter {
  id: string;
  enabled: boolean;
  /** 'videoSource' is a Load Video step, which heads a side chain (chainGraph.ts). */
  filterType: 'aiModel' | 'custom' | 'videoSource';
  preset: string;
  code: string;
  order: number;
  /** A Load Video step's file. */
  sourcePath?: string;
  /** A Load Video's measured timing against the main source. */
  align?: SideChainAlignment;
  /** The Load Video step whose side chain this step is in; absent for the main chain. */
  chain?: string;
  modelPath?: string;
  modelType?: 'vsr' | 'image';
  /** Inference backend override for this filter; 'auto' or unset inherits the app default. */
  backend?: FilterBackend;
  /** num_streams override for this AI model; unset inherits config.numStreams. */
  numStreams?: number;
  /**
   * How much of this AI model's result is kept, 0 to 1: the rest is the
   * picture going into the step. Unset is 1, the model's full result.
   */
  strength?: number;
  /** Values supplied to declared {{variable}} placeholders in custom code. */
  parameters?: Record<string, string | number | boolean>;
  /** Declarations limit which placeholders can be rendered. */
  variables?: Record<string, {
    type?: 'number' | 'string' | 'boolean';
    default?: string | number | boolean;
    label?: string;
    description?: string;
    min?: number;
    max?: number;
    step?: number;
    options?: Array<string | number | { value: string | number; label: string }>;
    /** App-written: substituted into the code, never offered as a control. */
    hidden?: boolean;
  }>;
}

export interface SegmentSelection {
  enabled: boolean;
  startFrame: number;
  endFrame: number; // -1 means end of video
}

export interface ScriptConfig {
  inputVideo: string;
  /** App-level default inference backend; per-filter overrides resolve against it. */
  defaultBackend?: string;
  colorimetry?: {
    overwriteMatrix: boolean;
    matrix709: boolean;
    defaultMatrix: '709' | '170m';
    defaultPrimaries: '709' | '601';
    defaultTransfer: '709' | '170m';
  };
  filters?: Filter[];
  numStreams?: number;
  outputFormat?: string;
  segment?: SegmentSelection;
  /**
   * An edited timeline to run the chain on in place of inputVideo, which is
   * then its first clip's source. The segment does not apply to one.
   */
  timeline?: TimelinePlan;
  validationMode?: boolean; // If true, only process first 5 seconds for validation
  sourceFps?: number; // Source video FPS for validation frame calculation
  generatePreviewOutputs?: boolean; // If true, add output nodes after each filter for vs-view
  /**
   * A profile run: a marker node after each stage, and the list of what the
   * markers mean in the script's last line (profileStages reads it back).
   * Off, the script is the one a render gets, to the byte.
   */
  profile?: boolean;
}

// Defined in profileTypes.ts, which the renderer can import.
export type { ProfileStage } from './profileTypes';

const PROFILE_STAGES_LINE = '# vk-profile-stages: ';

/** The stages a profile script declared, or [] for a script that is not one. */
export function profileStages(script: string): ProfileStage[] {
  const at = script.lastIndexOf('\n' + PROFILE_STAGES_LINE);
  if (at < 0) return [];
  const line = script.slice(at + 1 + PROFILE_STAGES_LINE.length).split(/\r?\n/, 1)[0];
  try {
    const parsed: unknown = JSON.parse(line);
    return Array.isArray(parsed) ? parsed as ProfileStage[] : [];
  } catch {
    return [];
  }
}

const VALID_OUTPUT_FORMAT = /^vs\.[A-Za-z0-9_]+$/;
const VALID_COLORIMETRY_TOKEN = /^[A-Za-z0-9._-]+$/;

function assertValidOutputFormat(format: string): string {
  if (!VALID_OUTPUT_FORMAT.test(format)) {
    throw new Error(`Invalid processing format: "${format}"`);
  }
  return format;
}

function sanitizeColorimetryToken(value: string | undefined, fallback = '709'): string {
  const token = (value ?? fallback).trim() || fallback;
  if (!VALID_COLORIMETRY_TOKEN.test(token)) {
    throw new Error(`Invalid colorimetry setting: "${token}"`);
  }
  return token;
}

function sanitizePyComment(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim();
}

function assertFiniteNum(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid numeric value for ${label}`);
  }
  return value;
}

function sanitizeNumStreams(value: unknown): number {
  if (value === undefined || value === null) return 1;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 64) {
    throw new Error(`Invalid numStreams value: ${String(value)}`);
  }
  return value;
}

function sanitizeStrength(value: unknown): number {
  if (value === undefined || value === null) return 1;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`Invalid model strength: ${String(value)}`);
  }
  return value;
}

export class ScriptRenderer {
  constructor(private readonly deps: RenderDeps) {}

  /** The platform the script will run on. */
  private get platform(): NodeJS.Platform {
    return this.deps.platform;
  }

  /**
   * Model paths are persisted by the target app, so parse them with that
   * platform's separator rules instead of the operating system running tests.
   */
  private basename(filePath: string): string {
    return (this.platform === 'win32' ? path.win32 : path.posix).basename(filePath);
  }

  /**
   * Replaces values explicitly declared by a .vkfilter's [variables] table.
   * Keeping this scoped to declarations means ordinary Python braces and
   * accidental template-like text remain untouched.
   *
   * Stage references go first and are not declarations in the same sense: the
   * declared variable holds a step id, and what lands in the Python is the
   * clip that step produced. They cannot collide with the plain form below,
   * which has no colon in it.
   */
  private renderCustomFilterCode(
    filter: Filter,
    stage: (variable: string) => string,
    gradeInput: (indent: string) => string = () => '',
  ): string {
    const code = filter.code.trim()
      .replace(STAGE_REFERENCE, (_match, key: string) => stage(key))
      .replace(GRADE_INPUT_MARKER, (_match, indent: string) => gradeInput(indent));
    if (!filter.variables) return code;

    return code.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (match, key: string) => {
      const declaration = filter.variables?.[key];
      if (!declaration) return match;

      const value = filter.parameters?.[key] ?? declaration.default;
      if (value === undefined || (declaration.type && typeof value !== declaration.type) || (typeof value === 'number' && !Number.isFinite(value))) {
        throw new Error(`Filter "${filter.preset || filter.id}": variable "${key}" needs a valid ${declaration.type || 'number, string or boolean'} value. Edit the filter parameters or correct its [variables.${key}] declaration and re-import it.`);
      }
      if (typeof value === 'number') return Number.isFinite(value) ? String(value) : match;
      if (typeof value === 'boolean') return value ? 'True' : 'False';
      if (typeof value === 'string') return JSON.stringify(value);
      return match;
    });
  }

  /** The step id a filter's stage reference names, or '' for the source. */
  private stageIdOf(filter: Filter, variable: string): string {
    const value = filter.parameters?.[variable] ?? filter.variables?.[variable]?.default;
    return typeof value === 'string' ? value.trim() : '';
  }

  /** Every step id some enabled filter names. Nothing else is worth keeping. */
  private referencedStageIds(enabledFilters: Filter[]): Set<string> {
    const wanted = new Set<string>();
    for (const filter of enabledFilters) {
      if (filter.filterType !== 'custom') continue;
      for (const [, variable] of filter.code.matchAll(STAGE_REFERENCE)) {
        const id = this.stageIdOf(filter, variable);
        if (id && !parseReferenceVideo(id)) wanted.add(id);
      }
    }
    return wanted;
  }

  /**
   * What one stage reference becomes in the emitted Python.
   *
   * `emitted` is the set of steps that have already written their picture into
   * VK_STAGES *in this script*, which is the only thing that makes a reference
   * safe — not "the target is enabled", not "the target is above". A step with
   * no model chosen and a custom step with an empty body both sit in the chain
   * and emit nothing, and a reference to either would otherwise be a KeyError
   * with no name attached to it.
   *
   * Everything that is not safe becomes a call that raises. The generator is
   * the only place that knows which of the four ways it went wrong, so it is
   * the only place that can say so.
   */
  private renderStageReference(
    filter: Filter,
    variable: string,
    emitted: Set<string>,
    allFilters: Filter[],
    first: number,
  ): string {
    const id = this.stageIdOf(filter, variable);
    const reference = resolveReference(allFilters, filter, id);
    const here = filter.preset || 'A custom filter';
    const missing = (why: string) => `vk_stage_missing(${pyString(`${here} reads the picture from ${why}.`)})`;
    const step = (target: Filter) => `step ${stepTag(allFilters, target.id)}, ${target.preset || 'a custom filter'}`;
    const chain = (target: Chain<Filter>) => {
      const at = layoutChains(allFilters).side.findIndex(candidate => candidate.id === target.id);
      return `side chain ${sideChainLetter(Math.max(at, 0))}, ${sideChainLabel(target)}`;
    };

    switch (reference.state) {
      case 'source':
        return 'original_clip';
      case 'file':
        return `vk_reference_video(${pyString(reference.video.path)}, ${reference.video.offset}, clip, ${first}, source=original_clip)`;
      case 'chain':
        // Its own timeline: lined up by time with the clip reading it.
        return emitted.has(id)
          ? `vk_paired_by_time(${STAGES}[${pyString(id)}], clip, ${first}, source=original_clip)`
          : missing(`${chain(reference.chain)}, which produced no picture`);
      case 'ready':
        // Emitted is the authority, not the resolution: a step that resolved
        // but wrote nothing is still nothing to read.
        return emitted.has(id)
          ? `${STAGES}[${pyString(id)}]`
          : missing(`${step(reference.step)}, which produces no picture of its own`);
      case 'chainOff':
        return missing(`${chain(reference.chain)}, which is turned off or has no video chosen`);
      case 'chainLoop':
        return missing(`${chain(reference.chain)}, which starts below its own side chain — a side chain can only read one above it`);
      case 'missing':
        return missing('a step that is no longer in the chain');
      case 'self':
        return missing('itself');
      case 'otherChain':
        return missing(`${step(reference.step)}, which is inside another chain — only a whole side chain can be read from outside it`);
      case 'disabled':
        return missing(`${step(reference.step)}, which is turned off`);
      case 'below':
        return missing(`${step(reference.step)}, which comes after it — a step can only read the picture from one above it`);
      case 'silent':
        return missing(`${step(reference.step)}, which produces no picture of its own`);
    }
  }

  /**
   * The script's head for the shared runtime (include/vk_runtime.py, copied
   * to data/config/): VK_BACKEND and VK_BUILD_ENV, which filter code reads,
   * the import of the helpers, and the configure() call that hands the
   * runtime this run's backend, the backend registry's id -> vsmlrt Backend
   * map, the paths of the model zoo, trtexec shim and migraphx-driver, and
   * the GPU chosen in Settings.
   * Custom .vkfilter code calls vk_backend(...) to get a vsmlrt Backend that
   * follows the backend dropdown.
   */
  private generateBackendHelper(defaultBackend: BackendId): string {
    const backendAttrs = BACKENDS
      .map(d => `${pyString(d.id)}: ${pyString(d.vsmlrtBackendAttr)}`)
      .join(', ');
    const buildEnvEntries = Object.entries(this.getEngineBuildEnv())
      .map(([key, value]) => `${pyString(key)}: ${pyString(value)}`)
      .join(', ');
    const posix = (p: string) => pyPath(p, this.platform);
    // On Linux the runtime picks the driver of the ROCm chosen in Settings.
    const migraphxDriver = this.platform === 'win32' ? posix(this.deps.paths.MIGX_DRIVER_WIN) : 'None';

    let code = '# Inference backend selected in the app; vk_backend() resolves it to a\n';
    code += '# vsmlrt Backend for custom filters (kwargs pass through, e.g. fp16=True)\n';
    code += `VK_BACKEND = "${defaultBackend}"\n`;
    code += '# vsmlrt builds TensorRT engines at runtime by spawning trtexec with a nearly\n';
    code += '# empty environment; these are what the app\'s trtexec shim needs to start.\n';
    code += `VK_BUILD_ENV = {${buildEnvEntries}}\n`;
    code += '# Helpers every script shares (data/config/vk_runtime.py)\n';
    code += 'import sys as _vk_sys\n';
    code += `if ${posix(this.deps.paths.CONFIG)} not in _vk_sys.path:\n`;
    code += `    _vk_sys.path.insert(0, ${posix(this.deps.paths.CONFIG)})\n`;
    code += 'import vk_runtime\n';
    code += `from vk_runtime import ${RUNTIME_HELPERS.join(', ')}\n`;
    code += `vk_runtime.configure(VK_BACKEND, {${backendAttrs}}, VK_BUILD_ENV,\n`;
    code += `                     models_path=${posix(this.deps.paths.VSMLRT_MODELS)},\n`;
    code += `                     trtexec_path=${posix(this.deps.paths.TRTEXEC_SHIM)},\n`;
    code += `                     migraphx_driver_path=${migraphxDriver},\n`;
    code += `                     gpu=${this.deps.gpuTarget})\n\n`;
    return code;
  }

  /**
   * Environment seeded into vsmlrt's TensorRT backend (`custom_env`). vsmlrt
   * spawns the engine builder with `{"CUDA_MODULE_LOADING": "LAZY"}` and nothing
   * else, which on Windows is not enough for cmd.exe to launch the .cmd shim,
   * and which would build the engine on another GPU than the one chosen.
   */
  private getEngineBuildEnv(): Record<string, string> {
    const gpu = { ...this.deps.gpuEnv };
    if (this.platform !== 'win32') {
      return gpu;
    }
    const systemRoot = this.deps.systemRoot;
    return {
      SystemRoot: systemRoot,
      // A Windows path whatever the host: path.join gave C:\\Windows/System32 off Windows.
      COMSPEC: path.win32.join(systemRoot, 'System32', 'cmd.exe'),
      ...gpu,
    };
  }

  /**
   * The script for `config`, from the template's text. `scriptPath` is where
   * it will be written; the source timecodes file is named after it.
   */
  render(template: string, config: ScriptConfig, scriptPath: string): string {
    // This main-process boundary protects against imported settings, workflows,
    // and queue items containing a backend unsupported by the current OS.
    const defaultBackend = normalizeBackendForPlatform(config.defaultBackend, this.platform);

    // Apply colorimetry settings
    const overwriteMatrix = config.colorimetry?.overwriteMatrix ? 'True' : 'False';
    const matrix709 = config.colorimetry?.matrix709 ? 'True' : 'False';
    const defaultMatrix = sanitizeColorimetryToken(config.colorimetry?.defaultMatrix);
    const defaultPrimaries = sanitizeColorimetryToken(config.colorimetry?.defaultPrimaries);
    const defaultTransfer = sanitizeColorimetryToken(config.colorimetry?.defaultTransfer);
    const outputFormat = assertValidOutputFormat(config.outputFormat || 'vs.YUV420P8');

    // When every clip on the timeline has its own custom workflow, zero clips
    // use the Default ("whole video") workflow — skip emitting it so unused
    // filters or resolution-bound models in Default never run or fail.
    const customClips = config.timeline ? timelineCustomClips(config.timeline) : [];
    const totalTimelineClips = config.timeline
      ? config.timeline.items.filter(item => item.path !== null).length
      : 0;
    const skipWholeWorkflow = totalTimelineClips > 0 && customClips.length === totalTimelineClips;

    // Process filters sequentially
    const filters = skipWholeWorkflow ? [] : (config.filters || []);
    // The list is linear; what runs is a graph (chainGraph.ts). Side chains
    // that run, each its own short list, then the main chain. Steps of a side
    // chain that does not run, and steps whose side chain is gone, run nowhere.
    const layout = layoutChains(filters);
    const sideChains = layout.side.filter(sideChainRuns);
    const enabledMain = layout.main.steps.filter(f => f.enabled);
    const enabledFilters = [...sideChains.flatMap(chain => chain.steps.filter(f => f.enabled)), ...enabledMain];
    // Where the main chain's segment starts, in its source's frames: what a
    // picture from another timeline is lined up against. Side chains are
    // never trimmed, so for them it is always 0.
    //
    // A timeline takes no segment, with one exception: a preview of one clip
    // that has its own workflow (the renderer sends that workflow as the
    // chain and the clip's frames of the edit as the segment). The clip's
    // steps then start from its stretch, as they do in a render, where they
    // also count from 0.
    const segment = config.timeline && !config.generatePreviewOutputs ? undefined : config.segment;
    const mainFirst = !config.timeline && !config.validationMode && segment?.enabled ? segment.startFrame : 0;

    const backendHelper = this.generateBackendHelper(defaultBackend);
    let filterCode = '';

    // A profile run's markers. Each is a SetFrameProps, which copies no
    // picture, and whatever was built since the marker before it is what
    // vspipe's timing graph is read as that stage (profileReport.ts).
    const stages: ProfileStage[] = [];
    let profileWhere = '';
    const mark = (part: ProfileStage['part'], label: string, step: string | null = null, streams?: number): string => {
      if (!config.profile) return '';
      const key = stages.length;
      stages.push({ key, step, part, label, where: profileWhere, ...(streams === undefined ? {} : { streams }) });
      return `clip = core.std.SetFrameProps(clip, _vk_stage="${key}")\n`;
    };
    filterCode += mark('source', 'Source');

    // An alignment is measured against one main video; against another (a
    // different file, a batch job) it says nothing, and the side chain is
    // paired by time like an unaligned one.
    // Nor does it say anything about a timeline, whose frames are an edit's.
    const alignmentOf = (chain: Chain<Filter>) => {
      const align = config.timeline ? undefined : chain.head?.align;
      return align && align.sections.length > 0 && samePath(align.alignedTo, config.inputVideo) ? align : undefined;
    };
    // The timeline goes first: every line below, validation's trim included,
    // then works on the edit as it would on one video. Only a run cuts audio,
    // so only a run has the script write down what it cut.
    if (config.timeline) {
      const edl = config.validationMode || config.generatePreviewOutputs ? null : timelineEdlPathFor(scriptPath);
      filterCode += timelineScriptCode(config.timeline, this.platform, edl);
      filterCode += mark('timeline', 'Timeline');
    }

    if (sideChains.some(alignmentOf)) {
      filterCode += '# The main source as loaded, before any trim: what an aligned side chain is put on\n';
      filterCode += 'vk_source = original_clip\n\n';
    }

    // Add validation mode trimming (first 5 seconds only)
    if (config.validationMode) {
      // Calculate frames for 5 seconds based on source FPS (default to 30 if unknown)
      const fps = config.sourceFps || 30;
      const validationFrames = Math.ceil(fps * 5);
      // Clamped to the clip: a source shorter than the window would make Trim
      // fail ("last frame beyond clip end") and the workflow look broken.
      filterCode += '# Validation Mode - Only process first 5 seconds\n';
      filterCode += `clip = core.std.Trim(clip, first=0, last=min(${validationFrames - 1}, clip.num_frames - 1))\n`;
      filterCode += `original_clip = core.std.Trim(original_clip, first=0, last=min(${validationFrames - 1}, original_clip.num_frames - 1))\n\n`;
    }
    // Add segment trimming if enabled (and not in validation mode)
    else if (segment?.enabled) {
      const startFrame = Math.trunc(assertFiniteNum(segment.startFrame, 'segment.startFrame'));
      const endFrame = Math.trunc(assertFiniteNum(segment.endFrame, 'segment.endFrame'));

      filterCode += '# Segment Selection (Trim)\n';
      if (endFrame === -1) {
        // Trim from start to end
        filterCode += `clip = core.std.Trim(clip, first=${startFrame})\n`;
        filterCode += `original_clip = core.std.Trim(original_clip, first=${startFrame})\n\n`;
      } else {
        // Trim from start to specific end frame
        filterCode += `clip = core.std.Trim(clip, first=${startFrame}, last=${endFrame - 1})\n`;
        filterCode += `original_clip = core.std.Trim(original_clip, first=${startFrame}, last=${endFrame - 1})\n\n`;
      }
    }

    // Kept for the clips that have their own workflow: each starts from its
    // stretch of the edit as it stands here, after validation's trim, and not
    // from what the whole video's workflow made of it.
    if (config.timeline && timelineCustomClips(config.timeline).length > 0) {
      filterCode += '_vk_timeline_clip = clip\n\n';
    }

    // For vs-view previews, name output tabs via vsview's set_output API and
    // always register the unprocessed (but trimmed) input as output 0, so a
    // single-stage workflow still has a "before" clip to compare against.
    if (config.generatePreviewOutputs) {
      // A flag the filter code can read, for the few steps that have to
      // behave differently while a look is still being built. A Load LUT
      // with no table is the case that matters: the table is measured from
      // the frames on either side of it in this very session, so a step that
      // refused to open until the table existed would make the table
      // impossible to make. A render has no such excuse and still stops.
      filterCode += 'VK_PREVIEW = True\n';
      filterCode += '# Preview outputs (named tabs in vs-view)\n';
      filterCode += 'try:\n';
      filterCode += '    from vsview import set_output as _vk_set_output\n';
      filterCode += 'except ImportError:\n';
      filterCode += '    def _vk_set_output(c, i, n=None):\n';
      filterCode += '        c.set_output(i)\n';
      filterCode += '_vk_set_output(original_clip, 0, "Source")\n\n';
    }

    // Only steps somebody names are kept. Every kept clip is a node the chain
    // above it has to be able to produce a second time, so a script that held
    // on to all of them would make every chain pay for a feature only some use.
    const wantedStages = this.referencedStageIds(enabledFilters);
    const emittedStages = new Set<string>();
    if (wantedStages.size > 0 || sideChains.length > 0) {
      filterCode += '# Pictures kept for a step below that reads them\n';
      filterCode += `${STAGES} = {}\n\n`;
    }

    let previewOutputIndex = 0;

    /** One step's code, and its picture kept when something names it. */
    /**
     * Whose steps are being written. The main chain's, normally; a clip with
     * its own workflow brings its own list, so a stage reference in it names
     * a step of that workflow, and the pictures it keeps are its own.
     */
    interface StepScope { chain: Filter[]; wanted: Set<string>; emitted: Set<string> }
    const mainScope: StepScope = { chain: filters, wanted: wantedStages, emitted: emittedStages };

    // A model hands back RGB. The step after it gets YUV, as every step has,
    // unless that step is another model, which would only turn it back: the
    // chain then stays RGB between the two, and a preview tab or a kept
    // picture of the first is converted on its own branch, off the chain.
    const emitStep = (
      filter: Filter,
      first: number,
      outputIndex: number | null = null,
      scope: StepScope = mainScope,
      next: Filter | undefined = undefined,
    ): string | null => {
      let stageLabel: string | null = null;
      const staysRgb = modelFeedsModel(filter, next);

      if (filter.filterType === 'aiModel' && isDiffusionModel(filter.modelPath)) {
        // No backend of its own to pick: vk_diffusion runs it, one frame at a time.
        const modelLabel = this.basename(filter.modelPath!).replace(/\.vkmodel$/i, '');
        filterCode += this.generateDiffusionCode(filter, defaultMatrix, defaultPrimaries, defaultTransfer, !staysRgb,
          part => mark(part, modelLabel, filter.id, part === 'model' ? 1 : undefined));
        stageLabel = modelLabel;
      } else if (filter.filterType === 'aiModel' && filter.modelPath) {
        // Generate AI model upscaling code with this filter's effective backend
        // Check precision and model type for THIS specific model from config, not filter state
        const filterBackend = normalizeBackendForPlatform(
          resolveFilterBackend(filter.backend, defaultBackend),
          this.platform,
        );
        const provider = getProvider(filterBackend);
        const model = this.deps.model(filter.modelPath);
        const filterUseFp32 = model.fp32;
        const filterModelType = model.type;
        const filterTemporalFrames = model.temporalFrames;
        const modelLabel = this.basename(filter.modelPath).replace(/\.(onnx|engine)$/i, '');
        const streams = sanitizeNumStreams(filter.numStreams ?? config.numStreams);
        filterCode += this.generateAIModelCode(filter, provider, filterUseFp32, filterModelType, defaultMatrix, defaultPrimaries, defaultTransfer, filter.numStreams ?? config.numStreams, filterTemporalFrames, !staysRgb,
          part => mark(part, modelLabel, filter.id, part === 'model' ? streams : undefined));
        stageLabel = modelLabel;
      } else if (filter.filterType === 'custom' && filter.code.trim()) {
        // Insert custom filter code
        filterCode += '# Custom Filter: ' + sanitizePyComment(filter.preset || 'Unnamed') + '\n';
        filterCode += this.renderCustomFilterCode(
          filter,
          variable => this.renderStageReference(filter, variable, scope.emitted, scope.chain, first),
          // Only a main-chain step in a preview has an output to pair it with.
          indent => config.generatePreviewOutputs && outputIndex !== null
            ? `${indent}_vk_set_output(clip, ${GRADE_INPUT_OUTPUT_BASE + outputIndex}, "Grade input")`
            : '',
        ) + '\n\n';
        stageLabel = filter.preset || 'Custom Filter';
        const marker = mark('filter', stageLabel, filter.id);
        if (marker) filterCode = filterCode.replace(/\n\n$/, '\n') + marker + '\n';
      }

      // Kept after the step's own code, so what is stored is what the step
      // produced. `emittedStages` is written here and nowhere else, which is
      // what lets a step further down resolve on having actually seen the line
      // rather than on a second opinion about whether it would be emitted.
      if (stageLabel !== null && scope.wanted.has(filter.id)) {
        filterCode += `${STAGES}[${pyString(filter.id)}] = ${staysRgb ? MODEL_OUTPUT_YUV : 'clip'}\n\n`;
        scope.emitted.add(filter.id);
      }
      return stageLabel;
    };
    /** Each step of a chain with the step that runs after it. */
    const withNext = (chain: Filter[]): Array<[Filter, Filter | undefined]> => {
      const running = chain.filter(emitsCode);
      return running.map((filter, at) => [filter, running[at + 1]]);
    };

    // Side chains run first, in the order their Load Videos sit, so anything
    // below can read them. Each borrows `clip` and `original_clip` for its own
    // video and hands both back, so a filter inside one — VIVTC rebinding
    // original_clip, a colour fix reading it — acts on the side chain's own
    // source without knowing it is in one. Its last picture is kept under the
    // Load Video's id, which is the id a step reading the chain stores.
    for (const chain of sideChains) {
      const head = chain.head!;
      filterCode += `# Side chain ${sideChainLetter(layout.side.indexOf(chain))}: ${sanitizePyComment(sideChainLabel(chain))}\n`;
      filterCode += '_vk_main = (clip, original_clip)\n';
      filterCode += `clip = vk_open_video(${pyString(head.sourcePath!)}, globals())\n`;
      const align = alignmentOf(chain);
      if (align) {
        const speed = assertFiniteNum(align.speed, 'align.speed');
        const sections = align.sections
          .map(sec => `(${assertFiniteNum(sec.from, 'align.section.from')}, ${assertFiniteNum(sec.offset, 'align.section.offset')})`)
          .join(', ');
        const framing = (align.framing ?? [])
          .map(f => `(${assertFiniteNum(f.from, 'align.framing.from')}, ${assertFiniteNum(f.left, 'align.framing.left')}, ${assertFiniteNum(f.top, 'align.framing.top')}, ${assertFiniteNum(f.width, 'align.framing.width')}, ${assertFiniteNum(f.height, 'align.framing.height')})`)
          .join(', ');
        filterCode += framing
          ? `clip = vk_conform(clip, vk_source, ${speed}, [${sections}], [${framing}])\n`
          : `clip = vk_conform(clip, vk_source, ${speed}, [${sections}])\n`;
      }
      profileWhere = `Side chain ${sideChainLetter(layout.side.indexOf(chain))}`;
      filterCode += mark('side-source', sideChainLabel(chain), head.id);
      filterCode += 'original_clip = clip\n\n';
      for (const [filter, next] of withNext(chain.steps.filter(f => f.enabled))) emitStep(filter, 0, null, mainScope, next);
      profileWhere = '';
      filterCode += `${STAGES}[${pyString(head.id)}] = clip\n`;
      filterCode += 'clip, original_clip = _vk_main\n\n';
      emittedStages.add(head.id);
    }

    let lastOutputLabel = 'Source';
    for (const [filter, next] of withNext(enabledMain)) {
      const stageLabel = emitStep(filter, mainFirst, previewOutputIndex + 1, mainScope, next);
      // Register an output after each stage that actually emitted code
      if (config.generatePreviewOutputs && stageLabel !== null) {
        previewOutputIndex++;
        lastOutputLabel = `${previewOutputIndex}. ${stageLabel}`;
        // A tab shows YUV whichever way the chain went on.
        const shown = modelFeedsModel(filter, next) ? MODEL_OUTPUT_YUV : 'clip';
        filterCode += `_vk_set_output(${shown}, ${previewOutputIndex}, ${pyString(lastOutputLabel)})\n\n`;
      }
    }

    // Clips with their own workflow. Each runs its steps on its own stretch
    // of the edit, as the timeline cut it, and is put back over its frames of
    // what the whole video's workflow made. They have no tabs of their own:
    // the last tab is pointed at the result, so it shows the edit as rendered.
    if (customClips.length > 0) {
      filterCode += '# Clips with their own workflow, each put back over its frames\n';
      filterCode += 'from vk_runtime import vk_splice_over\n';
      if (wantedStages.size === 0 && sideChains.length === 0) filterCode += `${STAGES} = {}\n`;
      filterCode += '_vk_pieces = []\n';
      filterCode += '_vk_whole = (clip, original_clip)\n\n';
      for (const custom of customClips) {
        const chain = layoutChains(custom.workflow as Filter[]).main.steps.filter(f => f.enabled);
        const scope: StepScope = { chain, wanted: this.referencedStageIds(chain), emitted: new Set() };
        filterCode += `# Clip ${custom.number}: its own workflow\n`;
        filterCode += `clip = _vk_timeline_clip[${custom.start}:${custom.end}] if ${custom.start} < _vk_timeline_clip.num_frames else _vk_timeline_clip[-1:]\n`;
        filterCode += 'original_clip = clip\n\n';
        profileWhere = `Clip ${custom.number}`;
        for (const [filter, next] of withNext(chain)) emitStep(filter, mainFirst, null, scope, next);
        profileWhere = '';
        filterCode += `_vk_pieces.append((${custom.start}, ${custom.end}, clip, ${pyString(`Clip ${custom.number}`)}))\n\n`;
      }
      filterCode += 'clip, original_clip = _vk_whole\n';
      filterCode += skipWholeWorkflow
        ? 'clip = vk_splice_over(clip, _vk_pieces, _vk_timeline_clip.num_frames, all_custom=True)\n'
        : 'clip = vk_splice_over(clip, _vk_pieces, _vk_timeline_clip.num_frames)\n';
      if (config.generatePreviewOutputs) {
        if (previewOutputIndex === 0) {
          previewOutputIndex = 1;
          lastOutputLabel = '1. Timeline';
        }
        filterCode += `_vk_set_output(clip, ${previewOutputIndex}, ${pyString(lastOutputLabel)})\n`;
      }
      filterCode += '\n';
    }

    // One tab per side chain, its last picture, clear of the main chain's
    // numbering (SIDE_CHAIN_OUTPUT_BASE) so adding one renumbers nothing.
    if (config.generatePreviewOutputs) {
      sideChains.forEach((chain, at) => {
        const label = `${sideChainLetter(layout.side.indexOf(chain))}. ${sideChainLabel(chain)}`;
        filterCode += `_vk_set_output(${STAGES}[${pyString(chain.id)}], ${SIDE_CHAIN_OUTPUT_BASE + at}, ${pyString(label)})\n`;
      });
      if (sideChains.length > 0) filterCode += '\n';
    }

    // One line, and JSON keeps it one: a name with a line break in it is escaped.
    if (config.profile) filterCode += PROFILE_STAGES_LINE + JSON.stringify(stages) + '\n';

    // Replace all placeholders. Function replacements, so a `$&` or `$'` in a
    // file name or in filter code is inserted as written rather than read as
    // a replacement pattern. The template quotes the two paths itself; the
    // quoted form is swapped for a full Python literal so a `"` or newline
    // in a (Linux) file name cannot end the string early.
    const inputLiteral = pyPath(config.inputVideo, this.platform);
    const timecodesLiteral = pyPath(timecodesPathFor(scriptPath), this.platform);
    const literal = (value: string) => () => value;
    template = template
      .replace(/"{{INPUT_VIDEO}}"/g, literal(inputLiteral))
      .replace(/"{{SOURCE_TIMECODES}}"/g, literal(timecodesLiteral))
      .replace(/{{INPUT_VIDEO}}/g, literal(inputLiteral.slice(1, -1)))
      .replace(/{{SOURCE_TIMECODES}}/g, literal(timecodesLiteral.slice(1, -1)))
      .replace(/{{OVERWRITE_MATRIX}}/g, literal(overwriteMatrix))
      .replace(/{{MATRIX_709}}/g, literal(matrix709))
      .replace(/"{{DEFAULT_MATRIX}}"/g, literal(pyString(defaultMatrix)))
      .replace(/"{{DEFAULT_PRIMARIES}}"/g, literal(pyString(defaultPrimaries)))
      .replace(/"{{DEFAULT_TRANSFER}}"/g, literal(pyString(defaultTransfer)))
      .replace(/{{DEFAULT_MATRIX}}/g, literal(defaultMatrix))
      .replace(/{{DEFAULT_PRIMARIES}}/g, literal(defaultPrimaries))
      .replace(/{{DEFAULT_TRANSFER}}/g, literal(defaultTransfer))
      .replace(/{{OUTPUT_FORMAT}}/g, literal(outputFormat))
      .replace(/{{BACKEND_HELPER}}/g, literal(backendHelper))
      .replace(/{{FILTERS}}/g, literal(filterCode));

    // Remove the final clip.set_output() call if we're generating preview outputs
    // since we want only the numbered outputs for vs-view
    if (config.generatePreviewOutputs) {
      template = template.replace(/clip\.set_output\(\)\s*$/, '');
    }

    // Metadata/preview/encode setup remains lazy. Explicit validation executes one
    // frame through the whole graph, without seeking to the end of the source.
    if (config.validationMode) template += '\n# Validate the first output frame.\nclip.get_frame(0)\n';
    // Script print() calls are diagnostics. Only vspipe may write media to fd 1.
    return 'import sys as _vk_sys\n_vk_sys.stdout = _vk_sys.stderr\n' + template;
  }

  /**
   * The model call. A model whose width and height must be multiples of N
   * (its contract's spatialMultiple; FDAT needs 16) gets its input padded on
   * the right and bottom up to that, and its output cropped back, when the
   * backend runs the ONNX directly. The TensorRT loader does the same itself.
   */
  private paddedModelCall(inputExpr: string, modelFile: string, provider: InferenceProvider, callOptions: Parameters<InferenceProvider['modelCallCode']>[2]): string {
    const multiple = provider.descriptor.requiresEngineBuild ? 1 : (this.deps.spatialMultiple?.(modelFile) ?? 1);
    if (multiple <= 1) return provider.modelCallCode(inputExpr, modelFile, callOptions);
    return 'import vk_model_runtime as _vk_models\n'
      + `_vk_model_in, _vk_unpad = _vk_models.pad_to_multiple(${inputExpr}, ${multiple})\n`
      + provider.modelCallCode('_vk_model_in', modelFile, callOptions)
      + 'clip = _vk_unpad(clip)\n';
  }

  /**
   * Generate VapourSynth code for an AI model filter. The clip preparation
   * (RGB conversion, temporal frame shifting, YUV restore) is backend-agnostic;
   * the model invocation itself comes from the filter's inference provider.
   * `toYuv` is off only for a model whose output goes straight into another.
   */
  private generateAIModelCode(filter: Filter, provider: InferenceProvider, useFp32: boolean, modelType: ModelType, defaultMatrix: string, defaultPrimaries: string, defaultTransfer: string, numStreams?: number, temporalFrames?: number, toYuv = true, mark: (part: 'to-rgb' | 'model' | 'to-yuv') => string = () => ''): string {
    if (!filter.modelPath) return '';

    // Constant for the VapourSynth clip variable name
    const CLIP = 'clip';

    const modelFile = provider.resolveModelFile(filter.modelPath);

    let code = '# AI Model\n';

    // Add RGB conversion before model processing and clamp to 0-1 range
    // Use RGBS (float32) for fp32 models, RGBH (float16) for fp16 models
    code += this.modelInputCode(useFp32 ? 'vs.RGBS' : 'vs.RGBH', defaultMatrix, defaultPrimaries, defaultTransfer);
    code += mark('to-rgb');

    // Determine num_streams value (default 1: a second stream can fill VRAM and run slower)
    const callOptions = { numStreams: sanitizeNumStreams(numStreams), useFp32, platform: this.platform };

    const { keep, mix } = this.strengthCode(filter);
    code += keep;

    // Generate model inference code based on model type
    if (modelType === 'vsr') {
      // Use temporalFrames parameter or default to 5 for backward compatibility
      const frames = temporalFrames ?? 5;
      if (!Number.isInteger(frames) || frames < 1 || frames % 2 === 0) throw new Error('Centered temporal models require a positive odd frame count; this model needs a dedicated frame-order adapter.');
      code += `# Temporal upscaling (${frames}-frame VSR architecture)\n`;
      code += 'import vk_model_runtime as _vk_models\n';
      code += `_vk_window = _vk_models.temporal_window(${CLIP}, ${frames})\n`;
      code += `_vk_centre = ${CLIP}\n`;
      code += this.paddedModelCall('_vk_window', modelFile, provider, callOptions);
      code += `${CLIP} = core.std.CopyFrameProps(${CLIP}, _vk_centre)\n`;
      code += mix;
      code += mark('model');
      code += '\n';
    } else {
      code += '# Single-frame upscaling (non-temporal architecture)\n';
      code += this.paddedModelCall(CLIP, modelFile, provider, callOptions);
      code += mix;
      code += mark('model');
      code += '\n';
    }

    return code + this.modelOutputCode(toYuv, mark);
  }

  /**
   * Below full strength, the model's input is kept (`keep`, before the model)
   * to mix back into its result (`mix`, after it), both still in RGB. At full
   * strength nothing is written.
   */
  private strengthCode(filter: Filter): { keep: string; mix: string } {
    const strength = sanitizeStrength(filter.strength);
    if (strength >= 1) return { keep: '', mix: '' };
    return {
      keep: '_vk_model_source = clip\n',
      mix: `# Model strength: ${Number((strength * 100).toFixed(2))}%, the rest is the picture going into the model\n`
        + 'from vk_runtime import vk_model_strength\n'
        + `clip = vk_model_strength(clip, _vk_model_source, ${strength})\n`,
    };
  }

  /** The clip as the RGB a model takes, within 0 to 1. */
  private modelInputCode(rgbFormat: 'vs.RGBS' | 'vs.RGBH', matrix: string, primaries: string, transfer: string): string {
    return '# Convert to RGB format for upscaling\n'
      + `if clip.format.id != ${rgbFormat}:\n`
      + '    if clip.format.color_family == vs.RGB:\n'
      + `        clip = core.resize.Point(clip, format=${rgbFormat})\n`
      + '    else:\n'
      + `        clip = core.resize.Bilinear(clip, format=${rgbFormat}, matrix_in_s=${pyString(matrix)}, primaries_in_s=${pyString(primaries)}, transfer_in_s=${pyString(transfer)})\n`
      + "clip = core.std.Expr(clip, expr=['x 0 max 1 min'])\n";
  }

  /** A model's RGB picture as the step after it takes it. */
  private modelOutputCode(toYuv: boolean, mark: (part: 'to-yuv') => string): string {
    if (!toYuv) return '# Left in RGB: the next step is a model too\n\n';
    return `# Convert to YUV for filter compatibility\nclip = ${MODEL_OUTPUT_YUV}\n${mark('to-yuv')}\n`;
  }

  /** A diffusion model's step: the same conversions around vk_diffusion's call. */
  private generateDiffusionCode(filter: Filter, matrix: string, primaries: string, transfer: string, toYuv: boolean, mark: (part: 'to-rgb' | 'model' | 'to-yuv') => string): string {
    const { scale, seed, color_match } = diffusionValues(filter.parameters);
    const { keep, mix } = this.strengthCode(filter);
    return '# Diffusion Model\n'
      + this.modelInputCode('vs.RGBS', matrix, primaries, transfer)
      + mark('to-rgb')
      + keep
      + 'import vk_diffusion as _vk_diffusion\n'
      + `clip = _vk_diffusion.upscale(clip, ${pyPath(filter.modelPath!, this.platform)}, scale=${scale}, seed=${seed}, color_match=${pyString(color_match)})\n`
      + mix
      + mark('model') + '\n'
      + this.modelOutputCode(toYuv, mark);
  }

}
