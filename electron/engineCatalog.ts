// electron/engineCatalog.ts
//
// What a built TensorRT engine is: the size range and precision it was built
// for, the name that goes with them, the ONNX it came from, and whether the
// machine has changed since it was built. Pure functions, shared by the main
// process (modelHandlers.ts) and the model picker.
//
// Engine names: `<model>_<precision>_<size>.engine`. The precision part is
// withPrecisionSuffix's (`foo_fp32` built at FP16 is `foo_fp32_fp16`); the
// size part keeps builds of one model for different sizes from overwriting
// each other: `1080p`, `4k`, `720p-static`, `1280x544-static`, or for a custom
// range its largest size (`2560x1440`), led by its smallest when that is not
// the usual 240x240 (`480x480-2560x1440`). Engines built before size tags
// existed (`foo_fp16.engine`) keep their names and still pair with their ONNX.

import { precisionFromName, withPrecisionSuffix, type ModelPrecision } from './modelPrecision';

export interface Dims { width: number; height: number }

/** The input sizes an engine takes: one exact size, or a range. */
export type EngineSize =
  | { kind: 'static'; width: number; height: number }
  | { kind: 'dynamic'; min: Dims; opt: Dims; max: Dims };

/** The smallest input of the preset ranges. */
export const PRESET_MIN: Dims = { width: 240, height: 240 };

/**
 * The preset ranges. "Up to 1080p" is the range builds always had. Heights
 * are padded to a multiple of 64 (1088, 2176), which covers every spatial
 * multiple a model asks for up to 64, so a padded 1080p or 2160p frame still
 * fits.
 */
export const SIZE_PRESETS = {
  '1080p': { min: PRESET_MIN, opt: { width: 1280, height: 720 }, max: { width: 1920, height: 1088 } },
  '4k': { min: PRESET_MIN, opt: { width: 1920, height: 1088 }, max: { width: 3840, height: 2176 } },
} as const;

export type SizePresetId = keyof typeof SIZE_PRESETS;

const sameDims = (a: Dims, b: Dims) => a.width === b.width && a.height === b.height;

/** Common sizes by name; the padded heights a model may need are accepted too. */
const NAMED_SIZES: ReadonlyArray<{ tag: string; label: string; width: number[]; height: number[] }> = [
  { tag: '4k', label: '4K', width: [3840], height: [2160, 2176] },
  { tag: '1440p', label: '1440p', width: [2560], height: [1440, 1472] },
  { tag: '1080p', label: '1080p', width: [1920], height: [1080, 1088] },
  { tag: '720p', label: '720p', width: [1280], height: [720, 736] },
  { tag: '576p', label: '576p', width: [1024], height: [576] },
  { tag: '480p', label: '480p', width: [848, 852, 854, 856, 864], height: [480] },
  { tag: '360p', label: '360p', width: [640], height: [360, 368] },
];

function namedSize(dims: Dims): { tag: string; label: string } | undefined {
  return NAMED_SIZES.find(size => size.width.includes(dims.width) && size.height.includes(dims.height));
}

/** A size as people say it: "1080p", "4K", "240p" for the small square minimum, else "1440x1080". */
export function dimsLabel(dims: Dims): string {
  const named = namedSize(dims);
  if (named) return named.label;
  if (dims.width === dims.height && dims.height <= 480) return `${dims.height}p`;
  return `${dims.width}x${dims.height}`;
}

/** "240p to 1080p", "720p only", or "Size unknown" for an engine without a build record. */
export function sizeLabel(size: EngineSize | null | undefined): string {
  if (!size) return 'Size unknown';
  if (size.kind === 'static') return `${dimsLabel(size)} only`;
  return `${dimsLabel(size.min)} to ${dimsLabel(size.max)}`;
}

/** The largest frame an engine takes, as a phrase: "up to 4K", "720p only"; '' when not known. */
export function sizePhrase(size: EngineSize | null | undefined): string {
  if (!size) return '';
  return size.kind === 'static' ? `${dimsLabel(size)} only` : `up to ${dimsLabel(size.max)}`;
}

/** The part of an engine name that says its size, without the leading underscore; '' when the size is not known. */
export function sizeTag(size: EngineSize | null | undefined): string {
  if (!size) return '';
  if (size.kind === 'static') {
    return `${namedSize(size)?.tag ?? `${size.width}x${size.height}`}-static`;
  }
  for (const [id, preset] of Object.entries(SIZE_PRESETS)) {
    if (sameDims(size.min, preset.min) && sameDims(size.max, preset.max)) return id;
  }
  const max = `${size.max.width}x${size.max.height}`;
  return sameDims(size.min, PRESET_MIN) ? max : `${size.min.width}x${size.min.height}-${max}`;
}

const SIZE_TAG = String.raw`(?:\d+p|4k|\d+x\d+(?:-\d+x\d+)?)(?:-static)?`;
const ENGINE_SUFFIX = new RegExp(String.raw`_(fp16|fp32|bf16)(?:_(${SIZE_TAG}))?$`, 'i');

/** The size a tag names, as far as the tag says it (a custom range's middle is not in its name). */
export function sizeFromTag(tag: string): EngineSize | null {
  const lower = tag.toLowerCase();
  const isStatic = lower.endsWith('-static');
  const body = isStatic ? lower.slice(0, -'-static'.length) : lower;
  const dims = (text: string): Dims | null => {
    const match = /^(\d+)x(\d+)$/.exec(text);
    if (match) return { width: Number(match[1]), height: Number(match[2]) };
    const named = NAMED_SIZES.find(size => size.tag === text);
    return named ? { width: named.width[0], height: named.height[0] } : null;
  };
  if (isStatic) {
    const size = dims(body);
    return size ? { kind: 'static', ...size } : null;
  }
  if (body in SIZE_PRESETS) {
    const preset = SIZE_PRESETS[body as SizePresetId];
    return { kind: 'dynamic', min: { ...preset.min }, opt: { ...preset.opt }, max: { ...preset.max } };
  }
  const [low, high] = body.includes('-') ? body.split('-') : [null, body];
  const max = dims(high);
  const min = low === null ? { ...PRESET_MIN } : dims(low);
  if (!max || !min) return null;
  return { kind: 'dynamic', min, opt: { ...min }, max };
}

/** An engine's file name without `.engine`: the model name, its build precision, then its size. */
export function engineBaseName(modelName: string, precision: ModelPrecision, size: EngineSize | null | undefined): string {
  const tag = sizeTag(size);
  return withPrecisionSuffix(modelName, precision) + (tag ? `_${tag}` : '');
}

/**
 * Where a new engine for an ONNX goes: beside it, named for the model, the
 * precision and the size range the build asks for, so building another size
 * or precision never overwrites an engine, and the ONNX is never copied
 * again. String slicing rather than node's path, so the picker can use it.
 */
export function engineTargetPath(
  onnxPath: string,
  modelName: string,
  params: {
    minShapes?: string; optShapes?: string; maxShapes?: string; useStaticShape?: boolean;
    useFp32?: boolean; useBf16?: boolean; useCustomTrtexecParams?: boolean; customTrtexecParams?: string;
  },
): string {
  const size = sizeFromBuildParams({
    minShapes: params.minShapes,
    optShapes: params.optShapes,
    maxShapes: params.maxShapes,
    useStaticShape: params.useStaticShape,
    customParams: params.useCustomTrtexecParams ? params.customTrtexecParams : undefined,
  });
  const precision: ModelPrecision = params.useFp32 ? 'fp32' : params.useBf16 ? 'bf16' : 'fp16';
  const dir = onnxPath.slice(0, Math.max(onnxPath.lastIndexOf('/'), onnxPath.lastIndexOf('\\')) + 1);
  return `${dir}${engineBaseName(modelName, precision, size)}.engine`;
}

/** What an engine's name says about it: its precision and size, when it names them. */
export function parseEngineName(engineStem: string): { precision?: ModelPrecision; sizeTag?: string } {
  const match = ENGINE_SUFFIX.exec(engineStem);
  if (!match) return { precision: precisionFromName(engineStem) };
  return { precision: match[1].toLowerCase() as ModelPrecision, ...(match[2] ? { sizeTag: match[2].toLowerCase() } : {}) };
}

/**
 * The names an engine's ONNX may have, best guess first, for an engine
 * without a build record. `foo_fp16_1080p` came from `foo_fp16` (an ONNX
 * already named for its precision) or from `foo`; old engines are `foo` or
 * `foo_fp16`.
 */
export function onnxStemCandidates(engineStem: string): string[] {
  const candidates = [engineStem];
  const match = ENGINE_SUFFIX.exec(engineStem);
  if (match) {
    if (match[2]) candidates.push(engineStem.slice(0, engineStem.length - match[2].length - 1));
    candidates.push(engineStem.slice(0, match.index));
  }
  return [...new Set(candidates)];
}

/** Strips an engine name down to the model it belongs to: `foo_fp16_1080p` and `foo_bf16` are `foo`. */
export function stripEngineSuffix(stem: string): string {
  const match = ENGINE_SUFFIX.exec(stem);
  const base = match ? stem.slice(0, match.index) : stem;
  // An ONNX named for its precision, built at that precision: `foo_fp16` + `_1080p`.
  return base.replace(/_(fp16|fp32|bf16)$/i, '');
}

/** Parses one trtexec shape list (`input:1x3x720x1280,other:...`) into its first input's width and height. */
export function parseShapeArg(value: string): Dims | null {
  const first = value.split(',')[0];
  const dims = first.slice(first.lastIndexOf(':') + 1).split('x').map(Number);
  if (dims.length < 2 || dims.some(n => !Number.isInteger(n) || n <= 0)) return null;
  return { width: dims[dims.length - 1], height: dims[dims.length - 2] };
}

/** Splits a trtexec command the way the builder does (engineBuilder.ts splitCustomBuildParams). */
function splitCommand(command: string): string[] {
  return (command.match(/(?:[^\s"]+|"[^"]*")+/g) || []).map(token => token.replace(/"/g, ''));
}

/**
 * The size an engine is built for, from the build's arguments: the custom
 * trtexec command when one is used, else the shape fields. Null when the
 * build passes no shapes (the model's own fixed shape is used).
 */
export function sizeFromBuildParams(params: {
  minShapes?: string; optShapes?: string; maxShapes?: string;
  useStaticShape?: boolean; customParams?: string;
}): EngineSize | null {
  const values: Record<string, string> = {};
  if (params.customParams?.trim()) {
    for (const arg of splitCommand(params.customParams)) {
      const match = /^--(minShapes|optShapes|maxShapes|shapes)=(.+)$/.exec(arg);
      if (match) values[match[1]] = match[2];
    }
  } else if (params.useStaticShape) {
    if (params.optShapes) values.optShapes = params.optShapes;
  } else if (params.minShapes && params.optShapes && params.maxShapes) {
    values.minShapes = params.minShapes;
    values.optShapes = params.optShapes;
    values.maxShapes = params.maxShapes;
  }
  const fixed = values.shapes ?? (!values.minShapes && !values.maxShapes ? values.optShapes : undefined);
  if (fixed) {
    const dims = parseShapeArg(fixed);
    return dims ? { kind: 'static', ...dims } : null;
  }
  const min = values.minShapes ? parseShapeArg(values.minShapes) : null;
  const max = values.maxShapes ? parseShapeArg(values.maxShapes) : null;
  if (!min || !max) return null;
  const opt = (values.optShapes ? parseShapeArg(values.optShapes) : null) ?? min;
  if (sameDims(min, max)) return { kind: 'static', ...min };
  return { kind: 'dynamic', min, opt, max };
}

const isShape = (value: unknown): value is number[] =>
  Array.isArray(value) && value.length >= 2 && value.every(n => typeof n === 'number');
const dimsOf = (shape: number[]): Dims => ({ width: shape[shape.length - 1], height: shape[shape.length - 2] });

/**
 * The size an engine takes, from its build record (`<engine>.json`, written
 * by include/vk_model_runtime.py): its input's fixed shape, or its first
 * optimisation profile. Null when the record does not say.
 */
export function sizeFromManifest(manifest: unknown): EngineSize | null {
  const inputs = (manifest as { bindings?: { inputs?: unknown } } | null)?.bindings?.inputs;
  const input = Array.isArray(inputs) ? inputs[0] as { shape?: unknown; profiles?: unknown } : undefined;
  if (!input || !isShape(input.shape)) return null;
  if (input.shape.every(n => n > 0)) return { kind: 'static', ...dimsOf(input.shape) };
  const profile = Array.isArray(input.profiles) ? input.profiles[0] : undefined;
  if (!Array.isArray(profile) || profile.length !== 3 || !profile.every(isShape)) return null;
  const [min, opt, max] = (profile as number[][]).map(dimsOf);
  return sameDims(min, max) ? { kind: 'static', ...min } : { kind: 'dynamic', min, opt, max };
}

/** The precision an engine's build record names. */
export function precisionFromManifest(manifest: unknown): ModelPrecision | undefined {
  const value = (manifest as { precision?: unknown } | null)?.precision;
  return value === 'fp16' || value === 'bf16' || value === 'fp32' ? value : undefined;
}

// ---------------------------------------------------------------------------
// Out-of-date engines

/** Why an engine should be built again on this machine. */
export type EngineStaleReason = 'failed' | 'gpu' | 'tensorrt' | 'plugin' | 'driver';

/** Each reason in a few plain words, for "Needs rebuild: ...". */
export const STALE_REASON_TEXT: Record<EngineStaleReason, string> = {
  failed: 'it could not be loaded',
  gpu: 'built for a different GPU',
  tensorrt: 'TensorRT was updated',
  plugin: 'vs-mlrt was updated',
  driver: 'GPU driver changed',
};

const STALE_REASON_SHORT: Record<EngineStaleReason, string> = {
  failed: 'failed to load', gpu: 'different GPU', tensorrt: 'TensorRT updated', plugin: 'vs-mlrt updated', driver: 'driver changed',
};

/** "a, b and c" */
function listed(items: readonly string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * Why an engine needs rebuilding, short enough for one line beside "In use"
 * ("Needs rebuild: different GPU", "Needs rebuild (3 reasons)"), and in full
 * for its tooltip.
 */
export function staleText(reasons: readonly EngineStaleReason[]): { short: string; full: string } {
  const full = `Needs rebuild: ${listed(reasons.map(reason => STALE_REASON_TEXT[reason]))}. It may not run until it is rebuilt.`;
  if (reasons.length === 1) return { short: `Needs rebuild: ${STALE_REASON_SHORT[reasons[0]]}`, full };
  return { short: `Needs rebuild (${reasons.length} reasons)`, full };
}

/** What this machine runs now, as far as it could be found out; anything unknown is not compared. */
export interface CurrentRuntime {
  /** The installed TensorRT Python package's version. */
  tensorrt?: string;
  /** Every NVIDIA GPU's UUID (normalizeGpuUuid). */
  gpuUuids?: string[];
  /** The GPU chosen in Settings, when one is (normalizeGpuUuid). */
  chosenGpuUuid?: string;
  /** cuDriverGetVersion's number for the installed driver, e.g. 12080 for CUDA 12.8. */
  cudaDriver?: number;
  /** SHA-256 of the TensorRT plugin binary at each recorded path that still exists. */
  pluginSha256?: Record<string, string>;
}

/** A GPU UUID as 32 lowercase hex digits: nvidia-smi's `GPU-xxxxxxxx-...` and the runtime's raw hex compare equal. */
export function normalizeGpuUuid(value: string): string {
  return value.trim().toLowerCase().replace(/^gpu-/, '').replace(/-/g, '');
}

/** Whether two version strings name the same release, compared over the numeric parts both have. */
export function sameVersion(a: string, b: string): boolean {
  const parts = (v: string) => (/^\d+(?:\.\d+)*/.exec(v.trim())?.[0] ?? '').split('.').filter(Boolean);
  const left = parts(a), right = parts(b);
  if (left.length === 0 || right.length === 0) return a.trim() === b.trim();
  const length = Math.min(left.length, right.length);
  return left.slice(0, length).every((part, i) => Number(part) === Number(right[i]));
}

/**
 * Why an engine built under `recorded` (its build record's `runtime`)
 * should be rebuilt here, most important first; empty when nothing known has
 * changed. Only what both sides know is compared, so an engine without a
 * record, or a machine where nvidia-smi said nothing, never warns.
 */
export function engineStaleReasons(recorded: unknown, current: CurrentRuntime): EngineStaleReason[] {
  if (!recorded || typeof recorded !== 'object') return [];
  const runtime = recorded as { tensorrt?: unknown; gpu?: unknown; cudaDriver?: unknown; plugin?: unknown };
  const reasons: EngineStaleReason[] = [];
  if (typeof runtime.gpu === 'string' && runtime.gpu) {
    const built = normalizeGpuUuid(runtime.gpu);
    if (current.chosenGpuUuid ? current.chosenGpuUuid !== built
      : current.gpuUuids && current.gpuUuids.length > 0 && !current.gpuUuids.includes(built)) {
      reasons.push('gpu');
    }
  }
  if (typeof runtime.tensorrt === 'string' && current.tensorrt && !sameVersion(runtime.tensorrt, current.tensorrt)) {
    reasons.push('tensorrt');
  }
  const plugin = runtime.plugin as { path?: unknown; binarySha256?: unknown } | undefined;
  if (plugin && typeof plugin.path === 'string' && typeof plugin.binarySha256 === 'string') {
    const now = current.pluginSha256?.[plugin.path];
    if (now && now !== plugin.binarySha256 && !reasons.includes('tensorrt')) reasons.push('plugin');
  }
  if (typeof runtime.cudaDriver === 'number' && current.cudaDriver !== undefined && runtime.cudaDriver !== current.cudaDriver) {
    reasons.push('driver');
  }
  return reasons;
}
