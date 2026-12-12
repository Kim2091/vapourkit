import { useCallback, type Dispatch, type SetStateAction } from 'react';
import type { BackendId } from '../electron.d';
import type { EngineSize } from '../../electron/engineCatalog';
import { getErrorMessage } from '../types/errors';
import { DEFAULT_IMPORT_FORM, buildablePrecision, choicesForSize, withBuildChoices, type ImportForm } from '../utils/engineBuildForm';

/** An engine to build from an installed ONNX: a new one, or a rebuild of one that exists (or existed). */
export interface EngineBuildRequest {
  onnxPath: string;
  /** The model's name: the ONNX file name without `.onnx`. */
  name: string;
  modelType?: 'vsr' | 'image';
  displayTag?: string;
  /** Build this engine again, in place, with the precision and size it had. */
  rebuild?: {
    enginePath: string;
    precision?: 'fp16' | 'bf16' | 'fp32';
    size: EngineSize | null;
  };
}

interface UseBackendOperationsProps {
  onLog: (message: string) => void;
  loadModels: () => Promise<void>;
  loadUninitializedModels: () => Promise<void>;
  loadTemplates: () => Promise<void>;
  setImportForm: Dispatch<SetStateAction<ImportForm>>;
  setModalMode: (mode: 'import' | 'build') => void;
  setShowImportModal: (show: boolean) => void;
  defaultBackend: BackendId;
  setIsReloading: (reloading: boolean) => void;
}

export function useBackendOperations({
  onLog,
  loadModels,
  loadUninitializedModels,
  loadTemplates,
  setImportForm,
  setModalMode,
  setShowImportModal,
  defaultBackend,
  setIsReloading,
}: UseBackendOperationsProps) {
  
  const handleReloadBackend = useCallback(async (): Promise<void> => {
    setIsReloading(true);
    onLog('Reloading backend...');
    
    // Small delay to ensure the spinning animation starts
    await new Promise(resolve => setTimeout(resolve, 100));
    
    try {
      const result = await window.electronAPI.reloadBackend();
      if (result.success) {
        await loadModels();
        await loadUninitializedModels();
        await loadTemplates();
        onLog('Backend reloaded successfully');
        
        // Ensure minimum animation duration for visual feedback
        await new Promise(resolve => setTimeout(resolve, 500));
      } else {
        onLog(`Error reloading backend: ${result.error}`);
      }
    } catch (error) {
      onLog(`Error reloading backend: ${getErrorMessage(error)}`);
    } finally {
      setIsReloading(false);
    }
  }, [onLog, loadModels, loadUninitializedModels, loadTemplates, setIsReloading]);

  /**
   * Opens the build page for an installed ONNX, filled in from the model: a
   * new engine beside the ones it has (the ONNX is not imported again), or a
   * rebuild of one engine with the precision and size it was built with.
   */
  const handleBuildModel = useCallback(async (model: EngineBuildRequest): Promise<void> => {
    // Metadata defaults (from the stock config), refined by ONNX detection below
    const displayTag = model.displayTag || '';
    let modelType: 'vsr' | 'image' = model.modelType || 'image';
    let temporalFrames = 5;

    // Precision is resolved in the main process from the model name and the
    // ONNX weights (see electron/modelPrecision.ts); FP16 stands in when
    // neither says
    let precision: 'fp16' | 'bf16' | 'fp32' = 'fp16';

    let inputName = 'input'; // Default fallback
    let fixedShape: number[] | null = null;
    let buildPrecisions: Array<'fp16' | 'bf16' | 'fp32'> | null = null;
    let spatialMultiple = 1;
    let detectionFailed = false;

    // Same ONNX auto-detection as the custom import path
    try {
      const validation = await window.electronAPI.validateOnnxModel(model.onnxPath);
      if (!validation.isValid) {
        detectionFailed = true;
      }
      if (validation.isValid && validation.inputName) {
        inputName = validation.inputName;
        onLog(`Detected input name: ${inputName}`);
      }
      if (validation.isValid && validation.inputShape && validation.inputShape.length >= 4) {
        const inputChannels = Number(validation.inputShape[1]);
        if (Number.isInteger(inputChannels) && inputChannels > 3 && inputChannels % 3 === 0) {
          modelType = 'vsr';
          temporalFrames = inputChannels / 3;
          onLog(`Detected VSR model with ${temporalFrames} temporal frames (${inputChannels} channels)`);
        } else if (inputChannels === 3) {
          modelType = 'image';
          onLog('Detected image model (3 channels)');
        }
        if (validation.isStatic) {
          fixedShape = validation.inputShape;
          onLog(`Detected static model with shape: ${fixedShape.join('x')}`);
        }
      }
      if (validation.buildPrecisions) buildPrecisions = validation.buildPrecisions;
      if (validation.precision) {
        precision = validation.precision;
        onLog(`Detected ${validation.precision.toUpperCase()} precision`);
      }
      if (validation.spatialMultiple) spatialMultiple = validation.spatialMultiple;
    } catch (validationError) {
      console.warn('Could not validate ONNX model:', validationError);
      detectionFailed = true;
    }

    // A rebuild builds what the engine was: its precision and size.
    if (model.rebuild?.precision) precision = model.rebuild.precision;
    else precision = buildablePrecision(precision, buildPrecisions);

    setImportForm(prev => withBuildChoices({
      ...DEFAULT_IMPORT_FORM,
      onnxPath: model.onnxPath,
      modelName: model.name,
      inputName,
      modelType,
      temporalFrames,
      useFp32: precision === 'fp32',
      useBf16: precision === 'bf16',
      backend: defaultBackend,
      displayTag,
      fixedShape,
      buildPrecisions,
      spatialMultiple,
      videoSize: prev.videoSize,
      detectionFailed,
      ...(model.rebuild ? { ...choicesForSize(model.rebuild.size), targetEnginePath: model.rebuild.enginePath } : {}),
    }));
    setModalMode('build');
    setShowImportModal(true);

    onLog(`Opening build page for ${model.name}${model.rebuild ? ` to rebuild ${model.rebuild.enginePath}` : ''} (${modelType}${modelType === 'vsr' ? `, ${temporalFrames} frames` : ''}, ${precision.toUpperCase()})`);
  }, [setImportForm, setModalMode, setShowImportModal, defaultBackend, onLog]);

  return {
    handleReloadBackend,
    handleBuildModel,
  };
}
