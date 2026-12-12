// src/utils/engineBuildForm.ts - The import and build page's form, and what its choices build.
//
// The page offers plain choices (precision, and a size: up to 1080p, up to 4K,
// only this video's size, or a custom range). They are turned into the
// trtexec-style command the builder runs (shown under Advanced, where it can
// still be edited) and the shape fields the main process names the engine
// from (electron/engineCatalog.ts).

import type { BackendId, InitializeModelParams, ImportModelParams } from '../electron.d';
import { PRESET_MIN, SIZE_PRESETS, type Dims, type EngineSize } from '../../electron/engineCatalog';

/** The size choices on the page; 'static' is "only this video's size" (or a rebuilt engine's one size). */
export type SizeChoice = '1080p' | '4k' | 'static' | 'custom';

/** A custom range. The middle size is kept only for a rebuild, which builds the same range again. */
export interface CustomSize { min: Dims; max: Dims; opt?: Dims }

export const DEFAULT_CUSTOM_SIZE: CustomSize = { min: { ...PRESET_MIN }, max: { width: 2560, height: 1440 } };

export interface ImportForm {
  onnxPath: string;
  modelName: string;
  inputName: string;
  minShapes: string;
  optShapes: string;
  maxShapes: string;
  useFp32: boolean;
  useBf16: boolean;
  modelType: 'vsr' | 'image';
  temporalFrames: number;
  backend: BackendId;
  displayTag: string;
  useStaticShape: boolean;
  useCustomTrtexecParams: boolean;
  customTrtexecParams: string;
  skipValidation: boolean;
  detectionFailed: boolean;
  /** The size to build for. */
  sizeChoice: SizeChoice;
  /** The one size of a 'static' build, already padded to the model's multiple. */
  staticSize: Dims | null;
  customSize: CustomSize;
  /** Width and height must be multiples of this (the model's contract); 1 when it does not say. */
  spatialMultiple: number;
  /** The ONNX's own fixed input shape, when it has one; the size choices do not apply then. */
  fixedShape: number[] | null;
  /** The precisions this export can be built at; null when not known (every one is offered). */
  buildPrecisions: Array<'fp16' | 'bf16' | 'fp32'> | null;
  /** The loaded video's size, for "only this video's size"; null with no video loaded. */
  videoSize: Dims | null;
  /** Rebuild this engine in place, under its own name; the choices are those it was built with. */
  targetEnginePath?: string;
}

/** Rounds up to a multiple. */
export const padTo = (value: number, multiple: number): number =>
  multiple > 1 ? Math.ceil(value / multiple) * multiple : value;

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

/** A video size padded to what the model takes, which is the one size a "this video" engine is built for. */
export function paddedSize(size: Dims, multiple: number): Dims {
  return { width: padTo(size.width, multiple), height: padTo(size.height, multiple) };
}

/** The input channels: 3, or 3 per frame for a video model. */
export function channelsOf(form: Pick<ImportForm, 'modelType' | 'temporalFrames'>): number {
  return form.modelType === 'vsr' ? form.temporalFrames * 3 : 3;
}

/** The size the choices ask for; null for a model whose ONNX fixes its own shape. */
export function engineSizeFor(form: Pick<ImportForm, 'sizeChoice' | 'staticSize' | 'customSize' | 'spatialMultiple' | 'fixedShape'>): EngineSize | null {
  if (form.fixedShape && form.fixedShape.length >= 4) return null;
  switch (form.sizeChoice) {
    case '1080p':
    case '4k': {
      const preset = SIZE_PRESETS[form.sizeChoice];
      return { kind: 'dynamic', min: { ...preset.min }, opt: { ...preset.opt }, max: { ...preset.max } };
    }
    case 'static':
      if (form.staticSize) return { kind: 'static', ...form.staticSize };
      break;
    case 'custom': {
      const max = paddedSize(form.customSize.max, form.spatialMultiple);
      const min = { width: Math.min(form.customSize.min.width, max.width), height: Math.min(form.customSize.min.height, max.height) };
      const wanted = form.customSize.opt ?? SIZE_PRESETS['1080p'].opt;
      const opt = { width: clamp(wanted.width, min.width, max.width), height: clamp(wanted.height, min.height, max.height) };
      return min.width === max.width && min.height === max.height
        ? { kind: 'static', ...max }
        : { kind: 'dynamic', min, opt, max };
    }
  }
  const preset = SIZE_PRESETS['1080p'];
  return { kind: 'dynamic', min: { ...preset.min }, opt: { ...preset.opt }, max: { ...preset.max } };
}

/** The choices that rebuild an engine of this size. An engine of unknown size is rebuilt as the default range. */
export function choicesForSize(size: EngineSize | null): Pick<ImportForm, 'sizeChoice' | 'staticSize' | 'customSize'> {
  if (!size) return { sizeChoice: '1080p', staticSize: null, customSize: DEFAULT_CUSTOM_SIZE };
  if (size.kind === 'static') return { sizeChoice: 'static', staticSize: { width: size.width, height: size.height }, customSize: DEFAULT_CUSTOM_SIZE };
  for (const id of ['1080p', '4k'] as const) {
    const preset = SIZE_PRESETS[id];
    if (size.min.width === preset.min.width && size.min.height === preset.min.height
      && size.max.width === preset.max.width && size.max.height === preset.max.height) {
      return { sizeChoice: id, staticSize: null, customSize: DEFAULT_CUSTOM_SIZE };
    }
  }
  return { sizeChoice: 'custom', staticSize: null, customSize: { min: { ...size.min }, max: { ...size.max }, opt: { ...size.opt } } };
}

const shape = (input: string, channels: number, dims: Dims) => `${input}:1x${channels}x${dims.height}x${dims.width}`;

/**
 * Sets the shape fields and the build command from the form's choices. The
 * command is trtexec syntax (include/build_trt_engine.py reads it), with
 * OUTPUT_PATH where the engine goes.
 */
export function withBuildChoices(form: ImportForm): ImportForm {
  const input = form.inputName || 'input';
  const channels = channelsOf(form);
  const precisionFlag = form.useFp32 ? '' : form.useBf16 ? ' --bf16' : ' --fp16';
  const tail = ` --saveEngine=OUTPUT_PATH --builderOptimizationLevel=3${precisionFlag}`;
  if (form.fixedShape && form.fixedShape.length >= 4) {
    const fixed = `${input}:${form.fixedShape.join('x')}`;
    return { ...form, useStaticShape: true, minShapes: fixed, optShapes: fixed, maxShapes: fixed, useCustomTrtexecParams: true, customTrtexecParams: `--shapes=${fixed}${tail}` };
  }
  const size = engineSizeFor(form)!;
  if (size.kind === 'static') {
    const fixed = shape(input, channels, size);
    return { ...form, useStaticShape: true, minShapes: fixed, optShapes: fixed, maxShapes: fixed, useCustomTrtexecParams: true, customTrtexecParams: `--shapes=${fixed}${tail}` };
  }
  const min = shape(input, channels, size.min);
  const opt = shape(input, channels, size.opt);
  const max = shape(input, channels, size.max);
  return {
    ...form,
    useStaticShape: false,
    minShapes: min,
    optShapes: opt,
    maxShapes: max,
    useCustomTrtexecParams: true,
    customTrtexecParams: `--minShapes=${min} --optShapes=${opt} --maxShapes=${max}${tail}`,
  };
}

/**
 * What the page's button asks the main process for. Building an engine for a
 * model already in the list ('build') never imports the ONNX again: the
 * engine is built from the installed file, beside it.
 */
export function buildRequest(form: ImportForm, mode: 'import' | 'build'):
  | { kind: 'initialize'; params: InitializeModelParams }
  | { kind: 'import'; params: ImportModelParams } {
  const common = {
    onnxPath: form.onnxPath,
    modelName: form.modelName,
    minShapes: form.minShapes,
    optShapes: form.optShapes,
    maxShapes: form.maxShapes,
    useFp32: form.useFp32,
    useBf16: form.useBf16,
    modelType: form.modelType,
    temporalFrames: form.modelType === 'vsr' ? form.temporalFrames : undefined,
    displayTag: form.displayTag || undefined,
    useStaticShape: form.useStaticShape,
    useCustomTrtexecParams: form.useCustomTrtexecParams,
    customTrtexecParams: form.customTrtexecParams || undefined,
  };
  if (mode === 'build') {
    return { kind: 'initialize', params: { ...common, ...(form.targetEnginePath ? { targetEnginePath: form.targetEnginePath } : {}) } };
  }
  return { kind: 'import', params: { ...common, backend: form.backend, skipValidation: form.skipValidation } };
}

export const DEFAULT_IMPORT_FORM: ImportForm = withBuildChoices({
  onnxPath: '',
  modelName: '',
  inputName: 'input',
  minShapes: '',
  optShapes: '',
  maxShapes: '',
  useFp32: false,
  useBf16: false,
  modelType: 'image',
  temporalFrames: 5,
  backend: 'tensorrt',
  displayTag: '',
  useStaticShape: false,
  // The command is what the builder runs: the choices write it, and
  // Advanced lets it be edited.
  useCustomTrtexecParams: true,
  customTrtexecParams: '',
  skipValidation: false,
  detectionFailed: false,
  sizeChoice: '1080p',
  staticSize: null,
  customSize: DEFAULT_CUSTOM_SIZE,
  spatialMultiple: 1,
  fixedShape: null,
  buildPrecisions: null,
  videoSize: null,
});

/**
 * A blank form for the next build or import. The loaded video stays loaded,
 * so its size stays at hand for "only this video's size".
 */
export function freshForm(prev: Pick<ImportForm, 'videoSize'>, backend: BackendId): ImportForm {
  return { ...DEFAULT_IMPORT_FORM, backend, videoSize: prev.videoSize };
}

/** A precision the export can be built at: the one asked for when it can, else the first it can. */
export function buildablePrecision(
  wanted: 'fp16' | 'bf16' | 'fp32',
  allowed: ReadonlyArray<'fp16' | 'bf16' | 'fp32'> | null | undefined,
): 'fp16' | 'bf16' | 'fp32' {
  return !allowed || allowed.length === 0 || allowed.includes(wanted) ? wanted : allowed[0];
}

/** A failed build's or import's message without the "Import failed:" or "Initialization failed:" the main process puts first. */
export function failureSummary(message: string): string {
  return message.replace(/^(?:Import|Initialization) failed:\s*/, '');
}
