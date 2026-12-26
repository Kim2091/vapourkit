import { sendEvent } from './ipc/send';
import { deleteDiffusionModel, listDiffusionModels } from './diffusionInstaller';
import { DIFFUSION_EXTENSION, isDiffusionModel } from './diffusionModels';
import { modelMetadataKey } from './modelIdentity';
import { ENGINE_SIDECARS, deleteModelFile, importModelPackage, listModelFiles, pairEnginesWithSources, removeImportedPackage, undoImport, type ImportedModel } from './modelPackage';
import { describeModel, parseModelDescriptor } from './modelContract';
import { inspectResolvedOnnxGraph } from './modelGraphResolver';
import { BrowserWindow } from 'electron';
import * as path from 'path';
import * as fs from 'fs-extra';
import { logger } from './logger';
import { assertFileInsideDir, assertSafeBasename } from './pathSecurity';
import { PATHS } from './constants';
import { configManager } from './configManager';
import { withLogSeparator } from './utils';
import { sendModelImportProgress } from './ipcUtilities';
import { handleContract } from './ipc/handle';
import { resolveProvider } from './providers/registry';
import { precisionOf, withPrecisionSuffix } from './modelPrecision';
import { engineStaleReasons, engineTargetPath, parseEngineName, precisionFromManifest, sizeFromManifest, sizeFromTag } from './engineCatalog';
import { currentEngineRuntime } from './engineRuntime';
import { engineFailureKey, failuresStillHolding, withEngineFailure } from './engineLoadFailures';
import { setEngineLoadFailureListener } from './vapourSynthErrorFormatter';
import { getGpuChoice } from './gpuSelection';
import type { EngineDetails } from './ipc/types';
import { EngineBuildError } from './engineBuildFailure';
import type { EngineBuildParams, InferenceProvider, ModelBuildJob } from './providers/types';

// Module-level build job reference for cancellation support
let activeBuildJob: ModelBuildJob | null = null;

/** Whether a model engine build or conversion is running. */
export function isModelOperationActive(): boolean {
  return activeBuildJob !== null;
}

/**
 * Cancels any active model build/import operation
 */
export function cancelActiveModelOperation(): void {
  if (activeBuildJob) {
    activeBuildJob.cancel();
    activeBuildJob = null;
  }
}

/**
 * Builds an engine as the active (cancellable) build job, mapping its progress
 * into [baseProgress, baseProgress + progressRange]. Returns false when the
 * user cancelled it and throws when it failed. A static-shape build that only
 * succeeded without shape arguments is announced on `channel` with the shape
 * the model declares, so the renderer can switch its form to static mode.
 */
async function buildModelEngine(
  mainWindow: BrowserWindow | null,
  provider: InferenceProvider,
  params: EngineBuildParams,
  channel: 'onModelInitProgress' | 'onModelImportProgress',
  baseProgress: number,
  progressRange: number,
  onProgress: (message: string, progress: number) => void,
): Promise<boolean> {
  if (!provider.createBuildJob) {
    throw new Error(`Backend ${provider.descriptor.label} does not build model engines`);
  }
  const job = provider.createBuildJob();
  activeBuildJob = job;
  try {
    const outcome = await job.buildWithProgress(params, baseProgress, progressRange, onProgress);
    if (outcome.kind === 'cancelled') {
      // The renderer already cleared its progress UI when the user pressed
      // Cancel, so no failure is reported for it.
      logger.model('Model build cancelled');
      return false;
    }
    if (outcome.staticShapeFallback) {
      const { detectedShape } = outcome.staticShapeFallback;
      logger.model('Static shape build succeeded with fallback to no shape parameters');
      sendEvent(mainWindow, channel, {
        type: 'converting',
        progress: baseProgress + progressRange,
        message: `Build succeeded without shape parameters.${detectedShape ? ` Detected shape: ${detectedShape}` : ''}`,
        detectedShape,
        detectedStatic: true,
      });
    }
    return true;
  } finally {
    if (activeBuildJob === job) activeBuildJob = null;
  }
}

/** Takes back what a failed import added (undoImport in modelPackage.ts). */
type ModelMetadata = NonNullable<ReturnType<typeof configManager.getModelMetadata>>;
const undoFailedImport = (imported: ImportedModel<ModelMetadata> | null) => undoImport(imported, {
  remove: onnxPath => removeImportedPackage(onnxPath, PATHS.MODELS),
  deleteMetadata: id => configManager.deleteModelMetadata(id),
  restoreMetadata: (id, metadata) => configManager.updateModelMetadata(id, metadata),
  log: message => logger.model(message),
});

/**
 * Registers all model-related IPC handlers
 */
export function registerModelHandlers(mainWindow: BrowserWindow | null) {
  handleContract('getAvailableModels', async () => {
    logger.info('Getting available models');
    try {
      await fs.ensureDir(PATHS.MODELS);
      
      const files = await listModelFiles(PATHS.MODELS);
      const engineFiles = files.filter(f => f.endsWith('.engine'));
      const onnxFiles = files.filter(f => f.endsWith('.onnx'));
      // Each engine's build record and the ONNX it came from (its record's
      // source, else name pairing: modelname.onnx -> modelname_fp16_1080p.engine).
      const sources = await pairEnginesWithSources(PATHS.MODELS, files);
      const onnxWithEngines = new Set([...sources.values()].flatMap(entry => entry.source ? [entry.source] : []));

      const precisionLabel = (precision: string | undefined) => precision?.toUpperCase();

      // Include both .engine files (for TensorRT) and .onnx files (for DirectML)
      const engines = await Promise.all(engineFiles.map(async file => {
        const metadataId = modelMetadataKey(file, PATHS.MODELS);
        const id = `${metadataId}::engine`;
        const metadata = configManager.getModelMetadata(metadataId);
        const enginePath = path.join(PATHS.MODELS, file);
        const { source, manifest } = sources.get(file) ?? { manifest: null };
        const stat = await fs.stat(enginePath).catch(() => null);
        const named = parseEngineName(path.basename(file, '.engine'));
        const precision = precisionFromManifest(manifest) ?? (metadata ? precisionOf(metadata.useFp32, metadata.useBf16) : named.precision);
        const engine: EngineDetails = {
          precision,
          size: sizeFromManifest(manifest) ?? (named.sizeTag ? sizeFromTag(named.sizeTag) : null),
          fileSize: stat?.size ?? 0,
          builtAt: stat?.mtimeMs ?? 0,
          ...(source ? { sourceOnnxPath: path.join(PATHS.MODELS, source) } : {}),
          hasBuildRecord: manifest !== null,
        };
        return {
          id,
          metadataId,
          name: path.basename(file, path.extname(file)),
          path: enginePath,
          // The build record says what the engine is; the settings only what was asked for.
          precision: precisionLabel(precision) ?? 'FP16',
          backend: 'tensorrt' as const,
          modelType: metadata?.modelType || 'image',
          displayTag: metadata?.displayTag,
          description: metadata?.description,
          category: metadata?.category,
          engine,
        };
      }));
      const diffusion = (await listDiffusionModels(PATHS.MODELS)).map(file => {
        const metadataId = modelMetadataKey(file, PATHS.MODELS);
        const metadata = configManager.getModelMetadata(metadataId);
        return {
          id: `${metadataId}::diffusion`,
          metadataId,
          name: path.basename(file, DIFFUSION_EXTENSION),
          path: file,
          precision: 'FP16',
          backend: 'diffusion' as const,
          modelType: 'image' as const,
          displayTag: metadata?.displayTag,
          description: metadata?.description,
          category: metadata?.category,
        };
      });
      const models = [
        ...engines,
        ...diffusion,
        ...onnxFiles.map(file => {
          const metadataId = modelMetadataKey(file, PATHS.MODELS);
          const id = `${metadataId}::onnx`;
          const metadata = configManager.getModelMetadata(metadataId);
          const hasEngine = onnxWithEngines.has(file);
          
          return {
            id,
            metadataId,
            name: path.basename(file, path.extname(file)),
            path: path.join(PATHS.MODELS, file),
            precision: metadata?.useFp32 ? 'FP32' : metadata?.useBf16 ? 'BF16' : 'FP16',
            backend: 'onnx' as const,
            hasEngine,
            modelType: metadata?.modelType || 'image',
            displayTag: metadata?.displayTag,
            description: metadata?.description,
            category: metadata?.category
          };
        })
      ];
      
      logger.info(`Found ${models.length} model(s): ${models.map(m => m.id).join(', ')}`);
      return models;
    } catch (error) {
      logger.error('Error getting available models:', error);
      throw error;
    }
  });

  // An engine a render, preview, Measure or Validate could not load is
  // remembered until its file changes, and the window is told, so the bar
  // at the top offers its rebuild.
  setEngineLoadFailureListener(enginePath => {
    void (async () => {
      const stat = await fs.stat(enginePath).catch(() => null);
      if (!stat?.isFile()) return;
      logger.warn(`Engine failed to load, marked for rebuild: ${enginePath}`);
      await configManager.setEnginesFailedToLoad(withEngineFailure(configManager.getEnginesFailedToLoad(), enginePath, { size: stat.size, mtimeMs: stat.mtimeMs }));
      sendEvent(mainWindow, 'onEngineLoadFailed', { enginePath });
    })().catch(error => logger.warn(`Could not mark the engine for rebuild: ${error instanceof Error ? error.message : String(error)}`));
  });

  handleContract('checkEngines', async () => {
    try {
      const files = await listModelFiles(PATHS.MODELS).catch(() => [] as string[]);
      const result: Record<string, ReturnType<typeof engineStaleReasons>> = {};

      // Engines that failed to load, while their file is still the one that failed.
      const remembered = configManager.getEnginesFailedToLoad();
      if (Object.keys(remembered).length > 0) {
        const stamps = new Map<string, { size: number; mtimeMs: number } | null>();
        for (const failure of Object.values(remembered)) {
          const stat = await fs.stat(failure.path).catch(() => null);
          stamps.set(failure.path, stat?.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : null);
        }
        const holding = failuresStillHolding(remembered, file => stamps.get(file) ?? null);
        if (Object.keys(holding).length !== Object.keys(remembered).length) await configManager.setEnginesFailedToLoad(holding);
        for (const file of files.filter(f => /\.engine$/i.test(f))) {
          const full = path.join(PATHS.MODELS, file);
          if (holding[engineFailureKey(full)]) result[full] = ['failed'];
        }
      }

      const sources = await pairEnginesWithSources(PATHS.MODELS, files);
      const recorded = [...sources.entries()].flatMap(([file, entry]) => entry.manifest?.runtime ? [[file, entry.manifest.runtime] as const] : []);
      if (recorded.length === 0) return result;
      const pluginPaths = recorded.flatMap(([, runtime]) => {
        const plugin = (runtime as { plugin?: { path?: unknown } }).plugin;
        return typeof plugin?.path === 'string' ? [plugin.path] : [];
      });
      const current = await currentEngineRuntime({
        sitePackages: PATHS.SITE_PACKAGES,
        chosenCudaUuid: getGpuChoice()?.cudaUuid,
        pluginPaths,
      });
      for (const [file, runtime] of recorded) {
        const full = path.join(PATHS.MODELS, file);
        const reasons = [...(result[full] ?? []), ...engineStaleReasons(runtime, current)];
        if (reasons.length > 0) result[full] = reasons;
      }
      if (Object.keys(result).length > 0) logger.info(`Engines to rebuild on this machine: ${Object.entries(result).map(([file, reasons]) => `${path.basename(file)} (${reasons.join(', ')})`).join('; ')}`);
      return result;
    } catch (error) {
      logger.warn(`Could not check engines: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  });

  handleContract('getUninitializedModels', async () => {
    logger.info('Getting uninitialized models');
    try {
      await fs.ensureDir(PATHS.MODELS);
      
      const files = await listModelFiles(PATHS.MODELS);
      const onnxFiles = files.filter(f => f.endsWith('.onnx'));
      const sources = await pairEnginesWithSources(PATHS.MODELS, files);
      const built = new Set([...sources.values()].flatMap(entry => entry.source ? [entry.source] : []));
      
      // Find ONNX models without an engine built from them
      const uninitializedModels = onnxFiles
        .filter(onnxFile => !built.has(onnxFile))
        .map(file => {
          const modelName = path.basename(file, '.onnx');
          const metadata = configManager.getModelMetadata(modelMetadataKey(file, PATHS.MODELS));
          
          return {
            id: modelMetadataKey(file, PATHS.MODELS),
            name: modelName,
            onnxPath: path.join(PATHS.MODELS, file),
            modelType: metadata?.modelType,
            displayTag: metadata?.displayTag
          };
        });
      
      logger.info(`Found ${uninitializedModels.length} uninitialized model(s): ${uninitializedModels.map(m => m.name).join(', ')}`);
      return uninitializedModels;
    } catch (error) {
      logger.error('Error getting uninitialized models:', error);
      throw error;
    }
  });

  handleContract('initializeModel', async ([params]) => {
    return await withLogSeparator(async () => {
      logger.model('Starting model initialization');
      logger.model(`ONNX path: ${params.onnxPath}`);
      logger.model(`Model name: ${params.modelName}`);
      logger.model(`Precision: ${params.useFp32 ? 'FP32' : params.useBf16 ? 'BF16' : 'FP16'}`);
      logger.model(`Model type: ${params.modelType || 'image'}`);
      
      try {
        await assertFileInsideDir(PATHS.MODELS, params.onnxPath, ['.onnx'], {
          mustBeExistingFile: true,
          label: 'ONNX model',
        });
        assertSafeBasename(params.modelName, 'model name');

        // Model initialization is an engine build — only backends that
        // pre-build models offer it (TensorRT today). resolveProvider maps an
        // unset backend to the TensorRT default.
        const provider = resolveProvider(undefined);

        // Send progress updates
        const sendProgress = (type: 'converting' | 'complete' | 'error', progress: number, message: string, enginePath?: string) => {
          sendEvent(mainWindow, 'onModelInitProgress', { type, progress, message, enginePath });
        };

        const inspected = await inspectResolvedOnnxGraph(params.onnxPath);
        if (!inspected) throw new Error('Cannot inspect model graph.');
        describeModel(inspected, { modelType: params.modelType, temporalFrames: params.temporalFrames });
        sendProgress('converting', 0, 'Starting TensorRT engine conversion...');

        // A rebuild replaces the engine it was asked for, under its own name.
        // A new engine is named for its precision and size, so builds of one
        // model for other sizes or precisions sit beside each other.
        const enginePath = params.targetEnginePath
          ? await assertFileInsideDir(PATHS.MODELS, params.targetEnginePath, ['.engine'], { label: 'engine' })
          : engineTargetPath(params.onnxPath, params.modelName, params);
        logger.model(`Engine: ${enginePath}`);

        const built = await buildModelEngine(
          mainWindow,
          provider,
          {
            onnxPath: params.onnxPath,
            enginePath,
            minShapes: params.minShapes,
            optShapes: params.optShapes,
            maxShapes: params.maxShapes,
            useFp32: params.useFp32,
            useBf16: params.useBf16,
            useStaticShape: params.useStaticShape || false,
            customBuildParams: params.useCustomTrtexecParams ? params.customTrtexecParams : undefined,
          },
          'onModelInitProgress',
          0,
          99,
          (message, progress) => sendProgress('converting', progress, message),
        );
        if (!built) {
          return { success: false, error: 'Model build cancelled' };
        }

        logger.model(`Engine created: ${enginePath}`);
        const builtManifest = await fs.readJson(enginePath + '.json').catch(() => null);
        if (builtManifest?.precision) { params.useFp32 = builtManifest.precision === 'fp32'; params.useBf16 = builtManifest.precision === 'bf16'; }
        
        // Save model metadata including type and display tag. A rebuilt
        // engine keeps its description and categories.
        const engineKey = modelMetadataKey(enginePath, PATHS.MODELS);
        const modelType = (params.modelType as 'vsr' | 'image') || 'image';
        const temporalFrames = params.modelType === 'vsr' ? params.temporalFrames : undefined;
        if (configManager.getModelMetadata(engineKey)) {
          await configManager.updateModelMetadata(engineKey, {
            useFp32: params.useFp32, useBf16: params.useBf16, modelType, temporalFrames,
            ...(params.displayTag ? { displayTag: params.displayTag } : {}),
          });
        } else {
          await configManager.setModelMetadata(engineKey, params.useFp32, modelType, params.displayTag, undefined, params.useBf16, temporalFrames);
        }

        // Complete
        sendProgress('complete', 100, 'Model initialized successfully!', enginePath);

        return {
          success: true,
          enginePath
        };

      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : 'Unknown error';
        const details = error instanceof EngineBuildError ? error.details : undefined;
        logger.error('Model initialization failed:', errorMsg);
        
        sendEvent(mainWindow, 'onModelInitProgress', {
          type: 'error',
          progress: 0,
          message: `Initialization failed: ${errorMsg}`,
          details,
        });
        
        return {
          success: false,
          error: errorMsg,
          details,
        };
      }
    });
  });

  handleContract('importCustomModel', async ([params]) => {
    return await withLogSeparator(async () => {
      let imported: ImportedModel<ModelMetadata> | null = null;
      const provider = resolveProvider(params.backend);
      logger.model('Starting custom model import');
      logger.model(`ONNX path: ${params.onnxPath}`);
      logger.model(`Model name: ${params.modelName}`);
      logger.model(`Precision: ${params.useFp32 ? 'FP32' : params.useBf16 ? 'BF16' : 'FP16'}`);
      logger.model(`Model type: ${params.modelType || 'image'}`);
      logger.model(`Target backend: ${provider.descriptor.label}`);
      logger.model(`Skip validation: ${params.skipValidation ? 'yes' : 'no'}`);

      try {

        const inspected = await inspectResolvedOnnxGraph(params.onnxPath);
        if (!inspected) throw new Error('Cannot inspect model graph.');
        describeModel(inspected, { modelType: params.modelType, temporalFrames: params.temporalFrames });
        // Validation can skip a reference-runtime load, never the input contract.
        // Validate ONNX model unless skipValidation is set
        if (!params.skipValidation) {
          const { ModelValidator } = await import('./modelValidator');
          const validator = new ModelValidator();
          
          sendModelImportProgress(mainWindow, 'validating', 10, 'Validating ONNX model...');
          const validationResult = await validator.validateOnnxModel(params.onnxPath);
          
          if (!validationResult.isValid) {
            logger.error(`Model validation failed: ${validationResult.error}`);
            sendModelImportProgress(mainWindow, 'error', 0, validationResult.error || 'Model validation failed');
            return {
              success: false,
              error: validationResult.error || 'Model validation failed'
            };
          }

          // A graph ONNX Runtime rejects (any BF16 one) is still buildable into
          // a TensorRT engine, but a backend that runs the ONNX directly would
          // only hit the same error later, at preview or encode time.
          if (validationResult.runtimeError && !provider.descriptor.requiresEngineBuild) {
            const error = `${provider.descriptor.label} runs models through ONNX Runtime, which cannot load this one: ${validationResult.runtimeError}`;
            logger.error(`Model validation failed: ${error}`);
            sendModelImportProgress(mainWindow, 'error', 0, error);
            return { success: false, error };
          }

          logger.model('Model validation passed');
        } else {
          logger.model('Skipping ONNX model validation as requested');
        }
        
        // Copy ONNX
        sendModelImportProgress(mainWindow, 'copying', 30, 'Copying ONNX model to models directory...');
        await fs.ensureDir(PATHS.MODELS);
        
        // Add precision suffix to model name only if it doesn't already have fp16/fp32/bf16
        const modelNameWithPrecision = withPrecisionSuffix(
          params.modelName,
          precisionOf(params.useFp32, params.useBf16)
        );
        if (modelNameWithPrecision === params.modelName) {
          logger.model('Model name already ends in the precision it is built at, using as-is');
        } else {
          logger.model(`Added precision suffix: ${modelNameWithPrecision.slice(params.modelName.length)}`);
        }
        
        const copied: { created?: boolean } = {};
        const targetOnnxPath = await importModelPackage(params.onnxPath, PATHS.MODELS, modelNameWithPrecision, copied);
        logger.model(`ONNX copied to: ${targetOnnxPath}`);
        const metadataId = modelMetadataKey(targetOnnxPath, PATHS.MODELS);
        // From here a failed import takes back what it added (undoImport).
        imported = { onnxPath: targetOnnxPath, created: copied.created === true, metadataId, metadataBefore: configManager.getModelMetadata(metadataId) ?? null };
        
        // Save model metadata including type and display tag
        await configManager.setModelMetadata(
          metadataId,
          params.useFp32,
          (params.modelType as 'vsr' | 'image') || 'image',
          params.displayTag,
          undefined,
          params.useBf16,
          params.modelType === 'vsr' ? params.temporalFrames : undefined
        );

        // Backends that run ONNX directly (DirectML, and later NCNN/OpenVINO)
        // are done after the copy — no engine build step.
        if (!provider.descriptor.requiresEngineBuild || !provider.createBuildJob) {
          logger.model(`${provider.descriptor.label} runs ONNX directly - skipping engine build`);
          sendModelImportProgress(mainWindow, 'complete', 100, `Model imported successfully for ${provider.descriptor.label} use!`, targetOnnxPath);
          return {
            success: true,
            onnxPath: targetOnnxPath
          };
        }

        // Build the backend-specific engine (TensorRT)
        sendModelImportProgress(mainWindow, 'converting', 30, `Converting to TensorRT engine (${params.useFp32 ? 'FP32' : params.useBf16 ? 'BF16' : 'FP16'})...`);

        const enginePath = engineTargetPath(targetOnnxPath, modelNameWithPrecision, params);

        const built = await buildModelEngine(
          mainWindow,
          provider,
          {
            onnxPath: targetOnnxPath,
            enginePath,
            minShapes: params.minShapes,
            optShapes: params.optShapes,
            maxShapes: params.maxShapes,
            useFp32: params.useFp32,
            useBf16: params.useBf16,
            useStaticShape: params.useStaticShape || false,
            customBuildParams: params.useCustomTrtexecParams ? params.customTrtexecParams : undefined,
          },
          'onModelImportProgress',
          30,
          69,
          (message, progress) => {
            const cleanMessage = message.replace(/\.\.\.\s\d+%$/, '...');
            sendModelImportProgress(mainWindow, 'converting', progress, cleanMessage);
          },
        );
        if (!built) {
          await undoFailedImport(imported);
          return { success: false, error: 'Model build cancelled' };
        }

        logger.model(`Engine created: ${enginePath}`);
        
        const builtManifest = await fs.readJson(enginePath + '.json').catch(() => null);
        if (builtManifest?.precision) await configManager.updateModelMetadata(modelMetadataKey(targetOnnxPath, PATHS.MODELS), { useFp32: builtManifest.precision === 'fp32', useBf16: builtManifest.precision === 'bf16' });

        // Complete
        sendModelImportProgress(mainWindow, 'complete', 100, 'Model imported successfully!', enginePath);

        return {
          success: true,
          enginePath
        };

      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : 'Unknown error';
        const details = error instanceof EngineBuildError ? error.details : undefined;
        logger.error('Model import failed:', errorMsg);
        await undoFailedImport(imported);
        sendEvent(mainWindow, 'onModelImportProgress', { type: 'error', progress: 0, message: `Import failed: ${errorMsg}`, details });
        
        return {
          success: false,
          error: errorMsg,
          details,
        };
      }
    });
  });

  handleContract('getModelMetadata', async ([modelId]) => {
    logger.info(`Getting metadata for model: ${modelId}`);
    try {
      // Model ID is now the exact filename without extension - direct lookup
      const metadata = configManager.getModelMetadata(modelId);
      return metadata;
    } catch (error) {
      logger.error('Error getting model metadata:', error);
      throw error;
    }
  });

  handleContract('updateModelMetadata', async ([modelId, metadata]) => {
    logger.info(`Updating metadata for model: ${modelId}`);
    try {
      // Model ID is now the exact filename without extension - direct lookup
      // If metadata doesn't exist yet, create it
      const existing = configManager.getModelMetadata(modelId);
      if (!existing) {
        await configManager.setModelMetadata(
          modelId,
          metadata.useFp32 ?? false,
          metadata.modelType ?? 'image',
          metadata.displayTag,
          metadata.description
        );
      } else {
        await configManager.updateModelMetadata(modelId, metadata);
      }
      return { success: true };
    } catch (error) {
      logger.error('Error updating model metadata:', error);
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      return {
        success: false,
        error: errorMsg
      };
    }
  });

  handleContract('deleteModel', async ([modelPath, modelId]) => {
    logger.info(`Deleting model: ${modelPath} (id: ${modelId})`);
    try {
      const safePath = await assertFileInsideDir(PATHS.MODELS, modelPath, ['.onnx', '.engine', DIFFUSION_EXTENSION], {
        mustBeExistingFile: true,
        label: 'model',
      });
      if (isDiffusionModel(safePath)) {
        await deleteDiffusionModel(safePath, PATHS.MODELS);
        await configManager.deleteModelMetadata(modelMetadataKey(safePath, PATHS.MODELS));
        logger.info(`Deleted diffusion model: ${path.dirname(safePath)}`);
        return { success: true };
      }
      // The validated model file, never recursively: an engine with the
      // sidecars it owns (its build record), an ONNX with its contract, and
      // an imported package's folder once its last model is gone.
      const { removedPackage } = await deleteModelFile(PATHS.MODELS, safePath);
      logger.info(`Deleted file: ${safePath}${removedPackage ? ` and its package ${path.dirname(safePath)}` : ''}`);

      // Delete metadata only for this specific model ID
      await configManager.deleteModelMetadata(modelMetadataKey(safePath, PATHS.MODELS));
      logger.info(`Deleted metadata for model: ${modelId}`);

      return { success: true };
    } catch (error) {
      logger.error('Error deleting model:', error);
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      return {
        success: false,
        error: errorMsg
      };
    }
  });

  handleContract('renameModel', async ([modelPath, modelId, newName]) => {
    logger.info(`Renaming model: ${modelId} -> ${newName}`);
    try {
      assertSafeBasename(newName, 'model name');
      const safeSource = await assertFileInsideDir(PATHS.MODELS, modelPath, ['.onnx', '.engine'], {
        mustBeExistingFile: true,
        label: 'model',
      });
      const ext = path.extname(safeSource);
      const dir = path.dirname(safeSource);
      const newPath = await assertFileInsideDir(PATHS.MODELS, path.join(dir, `${newName}${ext}`), ['.onnx', '.engine'], {
        label: 'model',
      });

      // Check if target already exists
      if (await fs.pathExists(newPath)) {
        return { success: false, error: `A model named "${newName}${ext}" already exists` };
      }

      // Rename the file
      await fs.rename(safeSource, newPath);
      for (const suffix of ENGINE_SIDECARS) {
        if (await fs.pathExists(safeSource + suffix)) await fs.rename(safeSource + suffix, newPath + suffix);
      }
      logger.info(`Renamed file: ${safeSource} -> ${newPath}`);

      // Migrate metadata from old key to new key
      const oldMetadata = configManager.getModelMetadata(modelMetadataKey(safeSource, PATHS.MODELS));
      if (oldMetadata) {
        await configManager.setModelMetadata(
          modelMetadataKey(newPath, PATHS.MODELS),
          oldMetadata.useFp32,
          oldMetadata.modelType,
          oldMetadata.displayTag,
          oldMetadata.description,
          oldMetadata.useBf16,
          oldMetadata.temporalFrames
        );
        // Copy category if present
        if (oldMetadata.category) {
          await configManager.updateModelMetadata(modelMetadataKey(newPath, PATHS.MODELS), { category: oldMetadata.category });
        }
        await configManager.deleteModelMetadata(modelMetadataKey(safeSource, PATHS.MODELS));
        logger.info(`Migrated metadata: ${modelId} -> ${newName}`);
      }

      return { success: true, newPath, newId: modelMetadataKey(newPath, PATHS.MODELS) };
    } catch (error) {
      logger.error('Error renaming model:', error);
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      return { success: false, error: errorMsg };
    }
  });

  handleContract('cancelModelImport', async () => {
    logger.info('Cancelling model import/initialization');
    cancelActiveModelOperation();
    return { success: true };
  });

  handleContract('forceStopModelImport', async () => {
    logger.info('Force stopping model import/initialization');
    if (activeBuildJob) {
      activeBuildJob.forceStop();
      activeBuildJob = null;
    }
    return { success: true };
  });

  handleContract('validateOnnxModel', async ([onnxPath]) => {
    logger.info(`Validating ONNX model: ${onnxPath}`);
    try {
      const { ModelValidator } = await import('./modelValidator');
      const validator = new ModelValidator();
      const result = await validator.validateOnnxModel(onnxPath);
      // A model package's size rule, for building an engine of one exact size.
      const { spatialMultiple } = parseModelDescriptor(await fs.readFile(`${onnxPath}.contract.json`, 'utf8').catch(() => ''));
      
      return {
        ...(spatialMultiple ? { spatialMultiple } : {}),
        isValid: result.isValid,
        error: result.error,
        inputShape: result.inputShape,
        outputShape: result.outputShape,
        inputName: result.inputName || 'input', // Default to 'input' if not found
        isStatic: result.isStatic,
        inputDataType: result.inputDataType,
        precision: result.precision,
        ...(result.buildPrecisions ? { buildPrecisions: result.buildPrecisions } : {}),
      };
    } catch (error) {
      logger.error('Error validating ONNX model:', error);
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      return {
        isValid: false,
        error: errorMsg
      };
    }
  });

  handleContract('getModelCategories', async () => {
    logger.info('Getting model categories');
    try {
      return configManager.getAllModelCategories();
    } catch (error) {
      logger.error('Error getting model categories:', error);
      return [];
    }
  });

  handleContract('updateModelCategory', async ([modelId, category]) => {
    logger.info(`Updating category for model: ${modelId}`);
    try {
      await configManager.updateModelMetadata(modelId, { category });
      return { success: true };
    } catch (error) {
      logger.error('Error updating model category:', error);
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      return { success: false, error: errorMsg };
    }
  });
}
