import { useState, useEffect, useCallback, useRef } from 'react';
import type { BackendId, ModelImportProgress } from '../electron.d';
import type { Dims } from '../../electron/engineCatalog';
import { notify } from '../utils/notifications';
import {
  DEFAULT_IMPORT_FORM,
  buildRequest,
  buildablePrecision,
  failureSummary,
  freshForm,
  paddedSize,
  withBuildChoices,
  type CustomSize,
  type ImportForm,
  type SizeChoice,
} from '../utils/engineBuildForm';

export type { ImportForm } from '../utils/engineBuildForm';

/** The progress to show next: a failure keeps the bar where the build stopped. */
export function progressAfter(prev: ModelImportProgress | null, next: ModelImportProgress): ModelImportProgress {
  return next.type === 'error' && prev ? { ...next, progress: prev.progress } : next;
}

/** A shape the builder reported ("1x3x720x1280") as numbers, or null. */
function parseShape(text: string | undefined): number[] | null {
  const dims = (text ?? '').split('x').map(Number);
  return dims.length >= 4 && dims.every(n => Number.isInteger(n) && n > 0) ? dims : null;
}

export const useModelImport = (
  defaultBackend: BackendId,
  onImportComplete: (enginePath?: string) => void,
  addConsoleLog: (message: string) => void,
  /** The loaded video's size, for "only this video's size"; null with none loaded. */
  videoSize: Dims | null = null,
) => {
  const [showImportModal, setShowImportModalState] = useState(false);
  const [modalMode, setModalMode] = useState<'import' | 'build'>('import');
  const [importProgress, setImportProgress] = useState<ModelImportProgress | null>(null);
  const setShowImportModal = useCallback((show: boolean) => {
    if (show) setImportProgress(null);
    setShowImportModalState(show);
  }, []);
  const [isImporting, setIsImporting] = useState(false);
  const [importForm, setImportForm] = useState<ImportForm>(DEFAULT_IMPORT_FORM);
  // Ref to access skipValidation inside callbacks without re-creating them
  const skipValidationRef = useRef(importForm.skipValidation);
  skipValidationRef.current = importForm.skipValidation;

  // Guard to ensure completion handlers run only once per import/build
  const completionGuardRef = useRef(false);

  // Update import form when the default backend changes
  useEffect(() => {
    setImportForm(prev => ({ ...prev, backend: defaultBackend }));
  }, [defaultBackend]);

  // Keep the loaded video's size at hand for "only this video's size". A
  // rebuild keeps the size its engine was built for.
  const videoWidth = videoSize?.width;
  const videoHeight = videoSize?.height;
  useEffect(() => {
    setImportForm(prev => {
      const size = videoWidth && videoHeight ? { width: videoWidth, height: videoHeight } : null;
      const next = { ...prev, videoSize: size };
      if (prev.sizeChoice !== 'static' || prev.targetEnginePath) return next;
      if (!size) return withBuildChoices({ ...next, sizeChoice: '1080p' });
      return withBuildChoices({ ...next, staticSize: paddedSize(size, prev.spatialMultiple) });
    });
  }, [videoWidth, videoHeight]);

  const handleSelectOnnxFile = useCallback(async (): Promise<void> => {
    setImportProgress(null);
    try {
      const result = await window.electronAPI.selectOnnxFile();
      if (result) {
        // Extract filename without extension for auto-fill
        const filename = result.split(/[\\/]/).pop() || '';
        const modelName = filename.replace(/\.onnx$/i, '');
        
        // Validate the model to extract input name and detect properties
        let extractedInputName = 'input'; // Default fallback
        let detectedIsStatic = false;
        let detectedShape: number[] | undefined;
        let detectedModelType: 'vsr' | 'image' | undefined;
        let detectedTemporalFrames: number | undefined;
        let detectedPrecision: 'fp16' | 'bf16' | 'fp32' | undefined;
        let buildPrecisions: Array<'fp16' | 'bf16' | 'fp32'> | null = null;
        let spatialMultiple = 1;
        let detectionFailed = false;

        if (skipValidationRef.current) {
          addConsoleLog(`[Model] Skipping ONNX auto-detection (skip validation enabled)`);
        } else {
        try {
          const validation = await window.electronAPI.validateOnnxModel(result);
          if (!validation.isValid) {
            detectionFailed = true;
          }
          if (validation.compatibilityError) { notify.error('Unsupported model layout', validation.compatibilityError); return; }
          if (validation.isValid && validation.inputName) {
            extractedInputName = validation.inputName;
            addConsoleLog(`[Model] Detected input name: ${extractedInputName}`);
          }
          if (validation.isValid && validation.inputShape) {
            if (validation.isStatic) {
              detectedIsStatic = true;
              detectedShape = validation.inputShape;
              addConsoleLog(`[Model] Detected static model with shape: ${detectedShape.join('x')}`);
            } else {
              addConsoleLog(`[Model] Detected dynamic model`);
            }
          }
          // Auto-detect VSR model type and temporal frames from channel count
          if (validation.isValid && validation.inputShape && validation.inputShape.length >= 4) {
            const inputChannels = validation.inputShape[1];
            if (inputChannels > 3 && inputChannels % 3 === 0) {
              detectedModelType = 'vsr';
              detectedTemporalFrames = inputChannels / 3;
              addConsoleLog(`[Model] Detected VSR model with ${detectedTemporalFrames} temporal frames (${inputChannels} channels)`);
            } else if (inputChannels === 3) {
              detectedModelType = 'image';
              addConsoleLog(`[Model] Detected image model (3 channels)`);
            }
          }
          // Precision comes from the main process, which reads the model name
          // and the ONNX weights - a BF16 export still has FP32 inputs, so the
          // input data type cannot answer this on its own
          if (validation.precision) {
            detectedPrecision = validation.precision;
            addConsoleLog(`[Model] Detected ${validation.precision.toUpperCase()} precision`);
          }
          if (validation.spatialMultiple) spatialMultiple = validation.spatialMultiple;
          if (validation.buildPrecisions) buildPrecisions = validation.buildPrecisions;
        } catch (validationError) {
          console.warn('Could not validate ONNX model:', validationError);
          detectionFailed = true;
        }
        }

        setImportForm(prev => {
          const precision = buildablePrecision(detectedPrecision ?? (prev.useFp32 ? 'fp32' : prev.useBf16 ? 'bf16' : 'fp16'), buildPrecisions);
          const useFp32 = precision === 'fp32';
          const useBf16 = precision === 'bf16';
          const finalForm = withBuildChoices({
            ...prev,
            onnxPath: result,
            modelName: modelName,
            inputName: extractedInputName,
            modelType: detectedModelType ?? prev.modelType,
            temporalFrames: detectedTemporalFrames ?? prev.temporalFrames,
            useFp32,
            useBf16,
            fixedShape: detectedIsStatic && detectedShape && detectedShape.length >= 4 ? detectedShape : null,
            spatialMultiple,
            buildPrecisions,
            targetEnginePath: undefined,
            detectionFailed,
          });
          addConsoleLog(`[Model] Build command: ${finalForm.customTrtexecParams}`);
          return finalForm;
        });
      }
    } catch (error) {
      console.error('Error selecting ONNX file:', error);
    }
  }, [addConsoleLog]);

  const handlePrecisionChange = useCallback((precision: 'fp16' | 'bf16' | 'fp32'): void => {
    setImportForm(prev => withBuildChoices({ ...prev, useFp32: precision === 'fp32', useBf16: precision === 'bf16' }));
  }, []);

  const handleModelTypeChange = useCallback((modelType: 'vsr' | 'image'): void => {
    setImportForm(prev => withBuildChoices({ ...prev, modelType }));
  }, []);

  const handleTemporalFramesChange = useCallback((temporalFrames: number): void => {
    setImportForm(prev => withBuildChoices({ ...prev, temporalFrames }));
  }, []);

  /** Picks a size. "Only this video's size" takes the loaded video's, padded to what the model takes. */
  const handleSizeChoiceChange = useCallback((sizeChoice: SizeChoice): void => {
    setImportForm(prev => {
      if (sizeChoice === 'static' && !prev.videoSize) return prev;
      const staticSize = sizeChoice === 'static' && prev.videoSize ? paddedSize(prev.videoSize, prev.spatialMultiple) : prev.staticSize;
      return withBuildChoices({ ...prev, sizeChoice, staticSize });
    });
  }, []);

  const handleCustomSizeChange = useCallback((customSize: CustomSize): void => {
    setImportForm(prev => withBuildChoices({ ...prev, sizeChoice: 'custom', customSize }));
  }, []);

  const handleImportModel = useCallback(async (): Promise<void> => {
    if (!importForm.onnxPath || !importForm.modelName) return;

    setIsImporting(true);
    setImportProgress(null);
    // Reset completion guard at the start of a new import/build
    completionGuardRef.current = false;
    try {
      const request = buildRequest(importForm, modalMode);
      if (request.kind === 'initialize') {
        await window.electronAPI.initializeModel(request.params);
      } else {
        await window.electronAPI.importCustomModel(request.params);
      }
    } catch (error) {
      console.error('Error importing model:', error);
      setIsImporting(false);
    }
  }, [importForm, modalMode]);

  const handleCancelBuild = useCallback(async (): Promise<void> => {
    try {
      addConsoleLog('[Model] Cancelling build...');
      await window.electronAPI.cancelModelImport();
      setIsImporting(false);
      setImportProgress(null);
      addConsoleLog('[Model] Build cancelled');
    } catch (error) {
      console.error('Error cancelling build:', error);
    }
  }, [addConsoleLog]);

  const resetImportForm = useCallback((): void => {
    setImportForm(prev => freshForm(prev, defaultBackend));
  }, [defaultBackend]);

  // Listen for model import/build progress
  useEffect(() => {
    const handleModelInitProgress = (progress: ModelImportProgress): void => {
      setImportProgress(prev => progressAfter(prev, progress));
      addConsoleLog(`[Build] ${progress.message}`);
      
      // Update form if static model is detected
      if (progress.detectedStatic && progress.detectedShape) {
        const fixedShape = parseShape(progress.detectedShape);
        if (fixedShape) setImportForm(prev => withBuildChoices({ ...prev, fixedShape }));
        addConsoleLog(`[Build] Auto-updated to static mode with shape: ${progress.detectedShape}`);
      }
      
      if (progress.type === 'complete') {
        if (completionGuardRef.current) return;
        completionGuardRef.current = true;
        setIsImporting(false);
        setShowImportModal(false);
        // Pass the enginePath to the completion handler
        onImportComplete(progress.enginePath);
        resetImportForm();
        notify.success('Model Built', 'Model built successfully!');
      } else if (progress.type === 'error') {
        setIsImporting(false);
        notify.error('Model Build Failed', failureSummary(progress.message));
      }
    };

    const handleModelImportProgress = (progress: ModelImportProgress): void => {
      setImportProgress(prev => progressAfter(prev, progress));
      addConsoleLog(`[Import] ${progress.message}`);
      
      // Update form if static model is detected
      if (progress.detectedStatic && progress.detectedShape) {
        const fixedShape = parseShape(progress.detectedShape);
        if (fixedShape) setImportForm(prev => withBuildChoices({ ...prev, fixedShape }));
        addConsoleLog(`[Import] Auto-updated to static mode with shape: ${progress.detectedShape}`);
      }
      
      if (progress.type === 'complete') {
        if (completionGuardRef.current) return;
        completionGuardRef.current = true;
        setIsImporting(false);
        setShowImportModal(false);
        // Pass the enginePath to the completion handler
        onImportComplete(progress.enginePath);
        resetImportForm();
        notify.success('Model Imported', 'Model imported successfully!');
      } else if (progress.type === 'error') {
        setIsImporting(false);
        notify.error('Model Import Failed', failureSummary(progress.message));
      }
    };

    const offInit = window.electronAPI.onModelInitProgress(handleModelInitProgress);
    const offImport = window.electronAPI.onModelImportProgress(handleModelImportProgress);

    // Cleanup to prevent multiple listeners accumulating across re-renders
    return () => {
      try { offInit && offInit(); } catch {}
      try { offImport && offImport(); } catch {}
    };
  }, [addConsoleLog, onImportComplete, resetImportForm]);

  return {
    showImportModal,
    setShowImportModal,
    modalMode,
    setModalMode,
    importProgress,
    isImporting,
    importForm,
    setImportForm,
    handleSelectOnnxFile,
    handleModelTypeChange,
    handlePrecisionChange,
    handleTemporalFramesChange,
    handleSizeChoiceChange,
    handleCustomSizeChange,
    handleImportModel,
    handleCancelBuild,
    resetImportForm,
  };
};
