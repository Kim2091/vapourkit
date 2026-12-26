import type { BackendId, FilterBackend, ModelFile } from '../electron.d';
import { getBackendDescriptor, resolveFilterBackend } from './backends';
import { onnxStemCandidates, parseEngineName, sizeFromTag, sizeLabel, stripEngineSuffix, type Dims, type EngineSize, type EngineStaleReason } from '../../electron/engineCatalog';
import { DIFFUSION_EXTENSION, isDiffusionModel } from '../../electron/diffusionModels';
import { pathKey } from './pathKey';

// NOTE: ModelFile.backend describes the model FILE kind ('tensorrt' = built
// .engine file, 'onnx' = portable .onnx file), not the inference backend the
// user selected — that's the BackendId parameter below.

/**
 * Filters and sorts models based on an inference backend.
 *
 * Rules:
 * - Backends that run ONNX directly (DirectML, NCNN, OpenVINO): only ONNX models
 * - Engine-building backends (TensorRT): ALL models (engines + all ONNX for
 *   rebuilding), with engines sorted to the top
 */
export function filterModels(
  models: ModelFile[],
  backendId: BackendId
): ModelFile[] {
  const backend = getBackendDescriptor(backendId);

  const filtered = models.filter(model => {
    // Diffusion models run the same way whatever backend is picked.
    if (model.backend === 'diffusion') return true;
    if (backend.requiresEngineBuild) {
      // Show engines + all ONNX (allows rebuilding)
      return model.backend === 'tensorrt' || model.backend === 'onnx';
    }
    // ONNX-direct backends: only show ONNX models
    return model.backend === 'onnx';
  });

  // For engine-building backends, sort engines to the top
  if (backend.requiresEngineBuild) {
    return filtered.sort((a, b) => {
      // Engines first
      if (a.backend === 'tensorrt' && b.backend !== 'tensorrt') return -1;
      if (a.backend !== 'tensorrt' && b.backend === 'tensorrt') return 1;
      // Maintain original order for same file kind
      return 0;
    });
  }

  return filtered;
}

/**
 * Gets the display name for a model with appropriate labels.
 * Engine-building backends add an [Unbuilt] prefix for ONNX without engines.
 */
export function getModelDisplayName(
  model: ModelFile,
  backendId: BackendId
): string {
  // Build display name: base name + optional display tag
  let displayName = model.name;

  // Add display tag if available
  if (model.displayTag) {
    displayName = `${displayName} [${model.displayTag}]`;
  }

  // Add [Unbuilt] label for ONNX without engines when the backend builds engines
  if (getBackendDescriptor(backendId).requiresEngineBuild && model.backend === 'onnx' && !model.hasEngine) {
    displayName = '[Unbuilt] ' + displayName;
  }

  return displayName;
}

/**
 * Checks if a model needs to be built before use with the given backend.
 * Returns true for an ONNX model without a built engine when the backend
 * requires engines.
 */
export function modelNeedsBuild(
  model: ModelFile | null,
  backendId: BackendId
): boolean {
  if (!model || !getBackendDescriptor(backendId).requiresEngineBuild) {
    return false;
  }

  return model.backend === 'onnx' && !model.hasEngine;
}

/**
 * True when an enabled model filter runs on an engine-building backend but
 * still points at a raw ONNX. The engine has to be built (once, normally with
 * a dynamic shape range) before processing.
 */
export function hasUnbuiltEngineModel(
  filters: ReadonlyArray<{ enabled: boolean; filterType: string; modelPath?: string; backend?: FilterBackend }>,
  defaultBackend: BackendId
): boolean {
  return filters.some(f =>
    f.enabled &&
    f.filterType === 'aiModel' &&
    !!f.modelPath &&
    f.modelPath.toLowerCase().endsWith('.onnx') &&
    getBackendDescriptor(resolveFilterBackend(f.backend, defaultBackend)).requiresEngineBuild
  );
}

/**
 * Checks if a model should show the build notification.
 * Shows notification for ANY ONNX model (allows rebuilding).
 */
export function shouldShowBuildNotification(
  model: ModelFile | null,
  backendId: BackendId
): boolean {
  if (!model || !getBackendDescriptor(backendId).requiresEngineBuild) {
    return false;
  }

  // Show notification for ANY ONNX model (allows rebuilding)
  return model.backend === 'onnx';
}

/**
 * Extracts all AI model paths from enabled filters.
 * Used to determine which models are actually being used.
 */
export function getEnabledAIModelPaths(filters: Array<{ 
  enabled: boolean; 
  filterType: string; 
  modelPath?: string 
}>): string[] {
  return filters
    .filter(f => f.enabled && f.filterType === 'aiModel' && f.modelPath)
    .map(f => f.modelPath!);
}

/**
 * Extracts a portable model name from a full model path: the model's name
 * without its file extension, precision or engine size, so a profile or
 * workflow saved on one machine finds the same model on another, whatever
 * precision or size it was built at there.
 * 
 * Examples:
 * - "C:\\...\\2x-AniRemaster_TSPAN_fp16.onnx" -> "2x-AniRemaster_TSPAN"
 * - "C:\\...\\2x-AniRemaster_TSPAN_fp16_fp16.engine" -> "2x-AniRemaster_TSPAN"
 * - "2x-AnimeSharpV4_Fast_bf16_1080p.engine" -> "2x-AnimeSharpV4_Fast"
 * - "2x-AnimeSharpV4_Fast_bf16" (an older profile's name) -> "2x-AnimeSharpV4_Fast"
 */
export function getPortableModelName(modelPath: string): string {
  // Extract filename from path
  const filename = modelPath.split(/[\\/]/).pop() || modelPath;

  // An engine: its precision and size tag (engineCatalog.ts), and the
  // precision its ONNX was already named for.
  if (/\.engine$/i.test(filename)) return stripEngineSuffix(filename.replace(/\.engine$/i, ''));

  if (isDiffusionModel(filename)) return filename.slice(0, -DIFFUSION_EXTENSION.length);

  // An ONNX, or a name a profile saved: up to two precision suffixes
  // ("_fp16_fp16" from older engine builds).
  return filename.replace(/\.onnx$/i, '').replace(/_(fp16|fp32|bf16)(_(fp16|fp32|bf16))?$/i, '');
}

/**
 * Resolves a portable model name to an actual model path from available models.
 * Looks for any model that matches the base name, regardless of precision, size or extension.
 * Prefers TensorRT engines over ONNX models when both are available, and of
 * several engines the one built last.
 * 
 * @param portableModelName - The portable model name (e.g., "2x-AniRemaster_TSPAN")
 * @param availableModels - List of available models
 * @returns The full path to the matching model, or null if not found
 */
export function resolvePortableModelName(
  portableModelName: string,
  availableModels: ModelFile[]
): string | null {
  if (!portableModelName) {
    return null;
  }
  
  // Find all models that match the portable name
  const matchingModels = availableModels.filter(model => {
    const modelPortableName = getPortableModelName(model.path);
    return modelPortableName === portableModelName;
  });
  
  if (matchingModels.length === 0) {
    return null;
  }
  
  // Prefer TensorRT engines over ONNX models, the newest first
  const engines = matchingModels.filter(m => m.backend === 'tensorrt');
  if (engines.length > 0) {
    return engines.reduce((best, engine) => ((engine.engine?.builtAt ?? 0) > (best.engine?.builtAt ?? 0) ? engine : best)).path;
  }
  
  // Fall back to first ONNX model
  const onnxModel = matchingModels.find(m => m.backend === 'onnx');
  if (onnxModel) {
    return onnxModel.path;
  }
  
  // Return first available match as last resort
  return matchingModels[0].path;
}

// ---------------------------------------------------------------------------
// Engines and the ONNX they were built from

/** A path in the form to compare by: one separator, case folded where the file system ignores it. */
export function samePath(a: string, b: string): boolean {
  return pathKey(a.replace(/\\/g, '/')) === pathKey(b.replace(/\\/g, '/'));
}

const folderOf = (file: string) => file.slice(0, Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1);
const stemOf = (file: string) => file.slice(folderOf(file).length).replace(/\.(onnx|engine)$/i, '');

/**
 * The ONNX model an engine was built from, among models: the one its build
 * record names, else one in the same folder its name pairs with. For an
 * engine that is not in the list (a step pointing at an engine that was
 * deleted), its path alone is enough.
 */
export function engineSourceOf(engine: Pick<ModelFile, 'path'> & { engine?: ModelFile['engine'] }, models: readonly ModelFile[]): ModelFile | null {
  const onnx = models.filter(model => model.backend === 'onnx');
  const recorded = engine.engine?.sourceOnnxPath;
  if (recorded) {
    const found = onnx.find(model => samePath(model.path, recorded));
    if (found) return found;
  }
  const folder = folderOf(engine.path);
  for (const stem of onnxStemCandidates(stemOf(engine.path))) {
    const found = onnx.find(model => samePath(model.path, `${folder}${stem}.onnx`));
    if (found) return found;
  }
  return null;
}

/** One model in the picker: an ONNX with the engines built from it, or an engine whose ONNX is gone. */
export interface ModelGroup {
  /** The ONNX's path, or the engine's for an engine on its own. */
  key: string;
  /** The ONNX, or a diffusion model's manifest, which has no engines to pick from. */
  onnx: ModelFile | null;
  /** Its engines, newest first. */
  engines: ModelFile[];
}

/** The model shown for a group: its ONNX, or its only engine. */
export const groupModel = (group: ModelGroup): ModelFile => group.onnx ?? group.engines[0];

/** Puts each engine under the ONNX it was built from (engineSourceOf); engines without one stand alone. */
export function groupModels(models: readonly ModelFile[]): ModelGroup[] {
  const groups = new Map<string, ModelGroup>();
  const orphans: ModelGroup[] = [];
  for (const model of models) {
    if (model.backend !== 'tensorrt') groups.set(pathKey(model.path), { key: model.path, onnx: model, engines: [] });
  }
  for (const model of models) {
    if (model.backend !== 'tensorrt') continue;
    const source = engineSourceOf(model, models);
    const group = source ? groups.get(pathKey(source.path)) : undefined;
    if (group) group.engines.push(model);
    else orphans.push({ key: model.path, onnx: null, engines: [model] });
  }
  const all = [...groups.values(), ...orphans];
  for (const group of all) group.engines.sort((a, b) => (b.engine?.builtAt ?? 0) - (a.engine?.builtAt ?? 0));
  return all;
}

const PRECISION_NAMES = { fp16: 'FP16', bf16: 'BF16', fp32: 'FP32' } as const;

/** An engine's precision, from what the main process found, else its name. */
export function enginePrecision(model: Pick<ModelFile, 'path' | 'engine'>): 'fp16' | 'bf16' | 'fp32' | undefined {
  return model.engine?.precision ?? parseEngineName(stemOf(model.path)).precision;
}

/** An engine's size, from what the main process found, else its name. */
export function engineSize(model: Pick<ModelFile, 'path' | 'engine'>): EngineSize | null {
  if (model.engine) return model.engine.size;
  const tag = parseEngineName(stemOf(model.path)).sizeTag;
  return tag ? sizeFromTag(tag) : null;
}

/** "FP16 · 240p to 1080p": an engine's precision and size in a few words. */
export function engineSummary(model: Pick<ModelFile, 'path' | 'engine'>): string {
  const precision = enginePrecision(model);
  return [precision ? PRECISION_NAMES[precision] : null, sizeLabel(engineSize(model))].filter(Boolean).join(' · ');
}

/** What a step that points at an engine that is no longer there needs to build it again. */
export interface MissingEngine {
  stepId: string;
  enginePath: string;
  /** The ONNX to build it from; null when that is gone too. */
  onnx: ModelFile | null;
  /** The missing engine's precision and size, from its name. */
  precision?: 'fp16' | 'bf16' | 'fp32';
  size: EngineSize | null;
}

/**
 * The first enabled AI step whose backend builds engines and whose engine
 * file is not among the models (removed by a vs-mlrt update, or deleted),
 * with the ONNX to rebuild it from. Null when every step's engine is there.
 */
export function findMissingEngineStep(
  filters: ReadonlyArray<{ id: string; enabled: boolean; filterType: string; modelPath?: string; backend?: FilterBackend }>,
  models: readonly ModelFile[],
  defaultBackend: BackendId,
): MissingEngine | null {
  for (const filter of filters) {
    if (!filter.enabled || filter.filterType !== 'aiModel' || !filter.modelPath) continue;
    if (!/\.engine$/i.test(filter.modelPath)) continue;
    if (!getBackendDescriptor(resolveFilterBackend(filter.backend, defaultBackend)).requiresEngineBuild) continue;
    if (models.some(model => samePath(model.path, filter.modelPath!))) continue;
    const enginePath = filter.modelPath;
    const onnx = engineSourceOf({ path: enginePath }, models)
      ?? models.find(model => model.backend === 'onnx' && getPortableModelName(model.path) === getPortableModelName(enginePath))
      ?? null;
    return { stepId: filter.id, enginePath, onnx, precision: enginePrecision({ path: enginePath }), size: engineSize({ path: enginePath }) };
  }
  return null;
}

/** A step whose engine is there but should be built again (engineCatalog.ts engineStaleReasons, or it failed to load). */
export interface StaleEngine extends MissingEngine {
  reasons: EngineStaleReason[];
}

/**
 * The first enabled AI step whose backend builds engines and whose engine is
 * marked for a rebuild in `stale` (checkEngines: path to reasons), with the
 * ONNX to rebuild it from. Only the reasons `which` accepts count.
 */
export function findStaleEngineStep(
  filters: ReadonlyArray<{ id: string; enabled: boolean; filterType: string; modelPath?: string; backend?: FilterBackend }>,
  models: readonly ModelFile[],
  stale: Readonly<Record<string, readonly EngineStaleReason[]>>,
  defaultBackend: BackendId,
  which: (reason: EngineStaleReason) => boolean = () => true,
): StaleEngine | null {
  const keys = new Map(Object.entries(stale).map(([file, reasons]) => [pathKey(file.replace(/\\/g, '/')), reasons]));
  for (const filter of filters) {
    if (!filter.enabled || filter.filterType !== 'aiModel' || !filter.modelPath) continue;
    if (!/\.engine$/i.test(filter.modelPath)) continue;
    if (!getBackendDescriptor(resolveFilterBackend(filter.backend, defaultBackend)).requiresEngineBuild) continue;
    const engine = models.find(model => samePath(model.path, filter.modelPath!));
    if (!engine) continue;
    const reasons = (keys.get(pathKey(engine.path.replace(/\\/g, '/'))) ?? []).filter(which);
    if (reasons.length === 0) continue;
    return {
      stepId: filter.id,
      enginePath: engine.path,
      onnx: engineSourceOf(engine, models),
      precision: enginePrecision(engine),
      size: engineSize(engine),
      reasons: [...reasons],
    };
  }
  return null;
}

/**
 * How a step names its model: the model's name (an engine's ONNX's, with
 * its display tag) and, for an engine, its precision and size. A model file
 * that is gone is named from its path.
 */
export function stepModelText(modelPath: string, models: readonly ModelFile[]): { name: string; engine?: string; missing: boolean } {
  const model = models.find(candidate => samePath(candidate.path, modelPath));
  const named = (m: ModelFile) => (m.displayTag ? `${m.name} [${m.displayTag}]` : m.name);
  if (!model) {
    const isEngine = /\.engine$/i.test(modelPath);
    // A missing engine is named for its ONNX when that is still installed.
    const source = isEngine ? engineSourceOf({ path: modelPath }, models) : null;
    return { name: source ? named(source) : getPortableModelName(modelPath), ...(isEngine ? { engine: engineSummary({ path: modelPath }) } : {}), missing: true };
  }
  if (model.backend !== 'tensorrt') return { name: named(model), missing: false };
  const source = engineSourceOf(model, models);
  return { name: named(source ?? model), engine: engineSummary(model), missing: false };
}

/**
 * Whether an engine takes frames of this size. A static engine is built for
 * the size padded to the model's multiple, so it may be a little larger.
 */
export function engineTakesSize(size: EngineSize, frame: Dims): boolean {
  if (size.kind === 'static') {
    return frame.width <= size.width && frame.height <= size.height
      && size.width - frame.width < 64 && size.height - frame.height < 64;
  }
  return frame.width >= size.min.width && frame.height >= size.min.height
    && frame.width <= size.max.width && frame.height <= size.max.height;
}

/**
 * Why Start can't run these steps on an engine, or null: a step's engine is
 * missing, or the first step's engine (which gets the video as it is) was
 * built for sizes that leave this video out. Sizes come from the engine's
 * build record only; an engine without one is not judged.
 */
export function engineStartProblem(
  filters: ReadonlyArray<{ id: string; enabled: boolean; filterType: string; modelPath?: string; backend?: FilterBackend; chain?: string }>,
  models: readonly ModelFile[],
  defaultBackend: BackendId,
  videoSize: Dims | null,
): string | null {
  // A diffusion model deleted while a step still uses it: say so before the render fails on it.
  const gone = filters.find(filter => filter.enabled && filter.filterType === 'aiModel' && filter.modelPath
    && isDiffusionModel(filter.modelPath) && !models.some(model => samePath(model.path, filter.modelPath!)));
  if (gone) return `${getPortableModelName(gone.modelPath!)} is no longer installed. Install it again in Settings, Models, or pick another model for this step.`;
  const missing = findMissingEngineStep(filters, models, defaultBackend);
  if (missing) {
    const source = missing.onnx;
    const name = source ? (source.displayTag ? `${source.name} [${source.displayTag}]` : source.name) : getPortableModelName(missing.enginePath);
    return source
      ? `The engine for ${name} is missing. Use Rebuild engine at the top of the window.`
      : `The engine for ${name} is missing, and so is the model it was built from. Pick another model for this step.`;
  }
  if (!videoSize) return null;
  const first = filters.find(filter => filter.enabled && !filter.chain && filter.filterType !== 'videoSource');
  if (!first || first.filterType !== 'aiModel' || !first.modelPath) return null;
  const model = models.find(candidate => samePath(candidate.path, first.modelPath!));
  const size = model?.engine?.hasBuildRecord ? model.engine.size : null;
  if (!model || !size || engineTakesSize(size, videoSize)) return null;
  return `The step's ${engineSummary(model)} engine can't take ${videoSize.width}x${videoSize.height} video. Pick or build an engine that covers it.`;
}

/**
 * The name of the first enabled diffusion model in these chains, or null.
 *
 * A diffusion model fills most of a graphics card on its own, so the preview
 * and a render must not each hold a copy at the same time.
 */
export function diffusionModelIn(
  chains: ReadonlyArray<ReadonlyArray<{ enabled: boolean; filterType: string; modelPath?: string }>>,
): string | null {
  for (const chain of chains) {
    const step = chain.find(filter => filter.enabled && filter.filterType === 'aiModel' && isDiffusionModel(filter.modelPath));
    if (step) return getPortableModelName(step.modelPath!);
  }
  return null;
}
