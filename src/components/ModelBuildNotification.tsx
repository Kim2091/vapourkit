import { memo } from 'react';
import { AlertCircle, Hammer, RefreshCw } from 'lucide-react';
import type { BackendId, ModelFile, UninitializedModel, Filter } from '../electron.d';
import { findMissingEngineStep, findStaleEngineStep, getPortableModelName, shouldShowBuildNotification, type MissingEngine, type StaleEngine } from '../utils/modelUtils';
import { resolveFilterBackend } from '../utils/backends';
import { sizeLabel, type EngineStaleReason } from '../../electron/engineCatalog';
import { wasRemovedByUpdate } from '../utils/removedEngines';
import type { EngineBuildRequest } from '../hooks/useBackendOperations';

interface ModelBuildNotificationProps {
  defaultBackend: BackendId;
  availableModels: ModelFile[];
  uninitializedModels: UninitializedModel[];
  filters: Filter[];
  /** Engines to build again, by path (checkEngines). */
  staleEngines?: Record<string, EngineStaleReason[]>;
  /** Opens the build page, for the step that needs the engine. */
  onBuildEngine: (request: EngineBuildRequest, stepId?: string) => void;
}

const named = (model: { name: string; displayTag?: string }) => (model.displayTag ? `${model.name} [${model.displayTag}]` : model.name);

/** The reasons the bar names a stale engine for (the rest stay in the model picker). */
export const BAR_STALE_REASONS: ReadonlySet<EngineStaleReason> = new Set(['failed']);

/** What the bar says about a step whose engine is there but needs building again. */
export function staleEngineText(stale: StaleEngine): { title: string; detail: string } {
  const model = stale.onnx ? named(stale.onnx) : getPortableModelName(stale.enginePath);
  const what = [stale.precision?.toUpperCase(), stale.size ? sizeLabel(stale.size) : null].filter(Boolean).join(', ');
  const title = `The engine for ${model} could not be loaded`;
  const why = 'It was most likely built for another TensorRT version, graphics card or driver.';
  if (!stale.onnx) {
    return { title, detail: `${why} The model it was built from is not installed, so pick another model for this step.` };
  }
  return { title, detail: `${why} Rebuild it${what ? ` (${what})` : ''} to use this step again. Building takes a few minutes.` };
}

/** What the bar says about a step whose engine file is gone. */
export function missingEngineText(missing: MissingEngine, removedByUpdate: boolean): { title: string; detail: string } {
  const model = missing.onnx ? named(missing.onnx) : getPortableModelName(missing.enginePath);
  const what = [missing.precision?.toUpperCase(), missing.size ? sizeLabel(missing.size) : null].filter(Boolean).join(', ');
  const title = removedByUpdate
    ? `The engine for ${model} was deleted after a TensorRT update`
    : `The engine for ${model} is missing`;
  if (!missing.onnx) {
    return { title, detail: 'The model it was built from is not installed either. Pick another model for this step.' };
  }
  return { title, detail: `Rebuild it${what ? ` (${what})` : ''} to use this step again. Building takes a few minutes.` };
}

export const ModelBuildNotification = memo<ModelBuildNotificationProps>(({
  defaultBackend,
  availableModels,
  uninitializedModels,
  filters,
  staleEngines,
  onBuildEngine,
}: ModelBuildNotificationProps) => {
  // A step whose engine is gone (the update dialog deletes old ones) comes first:
  // rendering would fail on it.
  const missing = findMissingEngineStep(filters, availableModels, defaultBackend);
  if (missing) {
    const text = missingEngineText(missing, wasRemovedByUpdate(missing.enginePath));
    const onnx = missing.onnx;
    return (
      <div className="flex-shrink-0 flex items-center gap-3 px-4 py-2 bg-warn-500/10 border-b border-warn-500/30">
        <AlertCircle className="w-4 h-4 text-warn-400 flex-shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="text-[13px] font-medium text-ink-200 truncate">{text.title}</p>
          <p className="text-[12px] text-ink-400">{text.detail}</p>
        </div>
        {onnx && (
          <button
            onClick={() => onBuildEngine({
              onnxPath: onnx.path,
              name: onnx.name,
              modelType: onnx.modelType,
              displayTag: onnx.displayTag,
              rebuild: { enginePath: missing.enginePath, precision: missing.precision, size: missing.size },
            }, missing.stepId)}
            className="h-8 px-3 rounded-md inline-flex items-center gap-2 text-[12.5px] font-semibold bg-warn-600 border border-warn-600 text-ink-950 hover:bg-warn-500 transition-colors flex-shrink-0"
          >
            <RefreshCw className="w-4 h-4" />
            Rebuild engine
          </button>
        )}
      </div>
    );
  }

  // A step whose engine is there but won't load, or was built for another
  // TensorRT, GPU or driver: offer the same rebuild.
  const stale = staleEngines ? findStaleEngineStep(filters, availableModels, staleEngines, defaultBackend, reason => BAR_STALE_REASONS.has(reason)) : null;
  if (stale) {
    const text = staleEngineText(stale);
    const onnx = stale.onnx;
    return (
      <div className="flex-shrink-0 flex items-center gap-3 px-4 py-2 bg-warn-500/10 border-b border-warn-500/30">
        <AlertCircle className="w-4 h-4 text-warn-400 flex-shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="text-[13px] font-medium text-ink-200 truncate">{text.title}</p>
          <p className="text-[12px] text-ink-400">{text.detail}</p>
        </div>
        {onnx && (
          <button
            onClick={() => onBuildEngine({
              onnxPath: onnx.path,
              name: onnx.name,
              modelType: onnx.modelType,
              displayTag: onnx.displayTag,
              rebuild: { enginePath: stale.enginePath, precision: stale.precision, size: stale.size },
            }, stale.stepId)}
            className="h-8 px-3 rounded-md inline-flex items-center gap-2 text-[12.5px] font-semibold bg-warn-600 border border-warn-600 text-ink-950 hover:bg-warn-500 transition-colors flex-shrink-0"
          >
            <RefreshCw className="w-4 h-4" />
            Rebuild engine
          </button>
        )}
      </div>
    );
  }

  // Enabled AI-model filters, each judged against its own effective backend
  const aiFilters = filters.filter(f => f.enabled && f.filterType === 'aiModel' && f.modelPath);

  // If no models are in use, no notification needed
  if (aiFilters.length === 0) return null;

  // Find the first unbuilt model that's being used
  let unbuilt: Filter | null = null;
  for (const filter of aiFilters) {
    const modelObj = availableModels.find(m => m.path === filter.modelPath);
    const effectiveBackend = resolveFilterBackend(filter.backend, defaultBackend);
    if (shouldShowBuildNotification(modelObj ?? null, effectiveBackend)) {
      unbuilt = filter;
      break;
    }
  }

  // If no unbuilt models found, no notification needed
  if (!unbuilt) return null;

  // Check if there's an uninitialized model entry for this ONNX file
  const uninitModel = uninitializedModels.find(um => um.onnxPath === unbuilt.modelPath);
  if (!uninitModel) return null;

  return (
    <div className="flex-shrink-0 flex items-center gap-3 px-4 py-2 bg-warn-500/10 border-b border-warn-500/30">
      <AlertCircle className="w-4 h-4 text-warn-400 flex-shrink-0" />
      <div className="flex-1 min-w-0">
        <p className="text-[13px] font-medium text-ink-200 truncate">
          {named(uninitModel)} needs a TensorRT engine before it can run
        </p>
        <p className="text-[12px] text-ink-400">
          Choose a size and precision, then build it. Building takes a few minutes.
        </p>
      </div>
      <button
        onClick={() => onBuildEngine({
          onnxPath: uninitModel.onnxPath,
          name: uninitModel.name,
          modelType: uninitModel.modelType,
          displayTag: uninitModel.displayTag,
        }, unbuilt.id)}
        className="h-8 px-3 rounded-md inline-flex items-center gap-2 text-[12.5px] font-semibold bg-warn-600 border border-warn-600 text-ink-950 hover:bg-warn-500 transition-colors flex-shrink-0"
      >
        <Hammer className="w-4 h-4" />
        Build engine
      </button>
    </div>
  );
});
