import React, { memo } from 'react';
import { Upload, Info, Loader2, XCircle, FileUp, AlertTriangle, ChevronRight, Hammer } from 'lucide-react';
import type { ModelImportProgress } from '../electron.d';
import type { ImportForm } from '../hooks/useModelImport';
import { exportPrecisionText } from '../../electron/modelPrecision';
import { engineBaseName, PRESET_MIN, SIZE_PRESETS, sizeFromBuildParams, sizeLabel } from '../../electron/engineCatalog';

const wxh = (dims: { width: number; height: number }) => `${dims.width}x${dims.height}`;
import { engineSizeFor, type CustomSize, type SizeChoice } from '../utils/engineBuildForm';
import { getBackendDescriptor } from '../utils/backends';
import { BF16_PRECISION_HINT } from '../utils/precisionHints';
import { ModalSectionHeader } from './ModalSectionHeader';
import { ModalShell } from './ModalShell';
import { InstallFailureDetails } from './InstallFailureDetails';

/** A failed import's message without the "Import failed:" the line above already says. */
export function importErrorSummary(message: string): string {
  return message.replace(/^Import failed:\s*/, '');
}

const SIZE_OPTIONS: ReadonlyArray<{ id: SizeChoice; label: string }> = [
  { id: '1080p', label: 'Up to 1080p' },
  { id: '4k', label: 'Up to 4K' },
  { id: 'static', label: "Only this video's size" },
  { id: 'custom', label: 'Custom' },
];

/** What the chosen size means, as a sentence under the size buttons. */
export function sizeChoiceText(form: Pick<ImportForm, 'sizeChoice' | 'staticSize' | 'customSize' | 'spatialMultiple' | 'fixedShape' | 'videoSize' | 'targetEnginePath'>): string {
  if (form.fixedShape && form.fixedShape.length >= 4) {
    return `This model only takes one size, ${form.fixedShape[form.fixedShape.length - 1]}x${form.fixedShape[form.fixedShape.length - 2]}, so the engine is built for that.`;
  }
  const size = engineSizeFor(form);
  switch (form.sizeChoice) {
    case '1080p':
      return `Works for any frame from ${wxh(PRESET_MIN)} up to ${wxh(SIZE_PRESETS['1080p'].max)}, so 1080p video fits. The usual choice.`;
    case '4k':
      return `Works for any frame from ${wxh(PRESET_MIN)} up to ${wxh(SIZE_PRESETS['4k'].max)}, so 4K video fits. Takes longer to build and uses more video memory than up to 1080p.`;
    case 'static':
      if (size?.kind !== 'static') return 'Load a video to build an engine for its size.';
      return `Works only for ${size.width}x${size.height} frames${form.targetEnginePath ? '' : ' (the loaded video, padded to what the model takes)'}. Builds fastest, but a step that gets any other size cannot use it.`;
    case 'custom':
      return 'Works for any frame between the smallest and largest size. Larger ranges take longer to build and use more video memory.';
  }
}

// Shared recipes — see ActionBar.tsx / SettingsModal.tsx.
const LABEL = 'block text-[10px] font-display font-semibold uppercase tracking-[0.09em] text-ink-500 mb-1';
const INPUT = 'w-full h-7 bg-ink-850 border border-ink-750 rounded px-2 text-[12.5px] placeholder-ink-500 focus:outline-none focus:border-accent-500 transition-colors disabled:opacity-50';
// Option buttons: selection is an accent fill, never a grey band + accent edge
const OPT = 'flex-1 h-7 px-2 rounded border text-[12px] font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
const OPT_ON = 'border-transparent bg-accent-500/15 ring-1 ring-inset ring-accent-500/50 text-ink-100';
const OPT_OFF = 'bg-ink-850 border-ink-750 text-ink-300 hover:border-ink-700 hover:text-ink-200';
const SUB_LABEL = 'text-[10px] font-display font-semibold uppercase tracking-[0.09em] text-ink-500';

interface ImportModelModalProps {
  show: boolean;
  onClose: () => void;
  isImporting: boolean;
  importForm: ImportForm;
  setImportForm: React.Dispatch<React.SetStateAction<ImportForm>>;
  handleSelectOnnxFile: () => void;
  handleImportModel: () => void;
  handleCancelBuild: () => void;
  handleModelTypeChange: (modelType: 'vsr' | 'image') => void;
  handlePrecisionChange: (precision: 'fp16' | 'bf16' | 'fp32') => void;
  handleTemporalFramesChange: (temporalFrames: number) => void;
  handleSizeChoiceChange: (choice: SizeChoice) => void;
  handleCustomSizeChange: (size: CustomSize) => void;
  importProgress: ModelImportProgress | null;
  mode: 'import' | 'build';
}

/** One width x height pair of number fields. */
function SizeFields({ label, value, disabled, onChange }: {
  label: string;
  value: { width: number; height: number };
  disabled: boolean;
  onChange: (value: { width: number; height: number }) => void;
}) {
  const field = (key: 'width' | 'height') => (
    <input
      type="number"
      min={16}
      max={8192}
      step={16}
      aria-label={`${label} ${key}`}
      value={value[key]}
      disabled={disabled}
      onChange={(e) => {
        const next = parseInt(e.target.value, 10);
        if (Number.isInteger(next) && next > 0) onChange({ ...value, [key]: next });
      }}
      className={`${INPUT} w-[84px] tabular-nums`}
    />
  );
  return (
    <div>
      <label className={LABEL}>{label}</label>
      <div className="flex items-center gap-1.5">
        {field('width')}
        <span className="text-[11px] text-ink-500">x</span>
        {field('height')}
      </div>
    </div>
  );
}

export const ImportModelModal = memo<ImportModelModalProps>(({
  show,
  onClose,
  isImporting,
  importForm,
  setImportForm,
  handleSelectOnnxFile,
  handleImportModel,
  handleCancelBuild,
  handleModelTypeChange,
  handlePrecisionChange,
  handleTemporalFramesChange,
  handleSizeChoiceChange,
  handleCustomSizeChange,
  importProgress,
  mode,
}) => {
  if (!show) return null;

  const isBuilding = mode === 'build';
  const isRebuild = isBuilding && !!importForm.targetEnginePath;
  const title = isRebuild ? 'Rebuild Engine' : isBuilding ? 'Build New Engine' : 'Import Custom Model';
  // Capabilities of the form's target backend drive which options render
  const backend = getBackendDescriptor(importForm.backend);
  const buildsEngine = backend.requiresEngineBuild;
  const buttonText = isRebuild ? 'Rebuild engine' : isBuilding ? 'Build engine' : buildsEngine ? 'Import and build engine' : 'Import model';
  const precision = importForm.useFp32 ? 'fp32' : importForm.useBf16 ? 'bf16' : 'fp16';
  const precisions = backend.importPrecisions;
  // An FP16 or BF16 export builds only at its own precision (build_trt_engine.py).
  const precisionLimit = buildsEngine && importForm.buildPrecisions && precisions.some(option => !importForm.buildPrecisions!.includes(option))
    ? exportPrecisionText(importForm.buildPrecisions)
    : null;
  const fixedShape = !!importForm.fixedShape && importForm.fixedShape.length >= 4;
  const locked = isImporting || isRebuild;
  const engineName = importForm.targetEnginePath
    ? importForm.targetEnginePath.split(/[\\/]/).pop()
    : importForm.modelName
      ? `${engineBaseName(importForm.modelName, precision, sizeFromBuildParams({
        minShapes: importForm.minShapes, optShapes: importForm.optShapes, maxShapes: importForm.maxShapes,
        useStaticShape: importForm.useStaticShape,
        customParams: importForm.useCustomTrtexecParams ? importForm.customTrtexecParams : undefined,
      }))}.engine`
      : null;
  const customSize = importForm.customSize;

  return (
    <ModalShell
      title={title}
      panelProps={{ role: 'dialog', 'aria-label': title, 'aria-modal': true }}
      icon={isBuilding ? Hammer : FileUp}
      onClose={onClose}
      closeDisabled={isImporting}
      closeOnEscape={false}
      className="max-w-4xl w-full max-h-[90vh] overflow-hidden flex flex-col"
    >
      {/* Content */}
      <div className="flex-1 overflow-y-auto">
        <div className="p-4 space-y-3">
          {/* Top Row: ONNX File + Model Name */}
          <div className="grid grid-cols-2 gap-3">
            {/* ONNX File Selection */}
            <div>
              <label className={LABEL}>ONNX Model File</label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={importForm.onnxPath}
                  readOnly
                  placeholder="No file selected"
                  title={importForm.onnxPath}
                  className="flex-1 min-w-0 h-7 bg-ink-850 border border-ink-750 rounded px-2 text-[12.5px] text-ink-300 placeholder-ink-500 focus:outline-none focus:border-accent-500 transition-colors"
                />
                {!isBuilding && (
                  <button
                    onClick={handleSelectOnnxFile}
                    disabled={isImporting}
                    className="h-7 px-2.5 rounded inline-flex items-center gap-1.5 text-[11.5px] font-semibold bg-ink-850 border border-ink-750 text-ink-300 hover:bg-ink-800 hover:border-ink-700 transition-colors flex-shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    Browse
                  </button>
                )}
              </div>
              {isBuilding && <p className="text-[11px] text-ink-500 mt-1">Built from the installed model; nothing is imported again.</p>}
            </div>

            {/* Model Name */}
            <div>
              <label className={LABEL}>Model Name</label>
              <input
                type="text"
                value={importForm.modelName}
                onChange={(e) => setImportForm(prev => ({ ...prev, modelName: e.target.value }))}
                disabled={isImporting || isBuilding}
                placeholder="e.g., my_custom_model"
                className={INPUT}
              />
              <p className="text-[11px] text-ink-500 mt-1">This name will appear in the model list</p>
            </div>
          </div>

          {/* Display Tag */}
          <div>
            <label className={LABEL}>Display Tag (Optional)</label>
            <input
              type="text"
              value={importForm.displayTag}
              onChange={(e) => setImportForm(prev => ({ ...prev, displayTag: e.target.value }))}
              disabled={isImporting}
              placeholder="e.g., Modern Anime, Old Anime, Realistic"
              className={INPUT}
            />
            <p className="text-[11px] text-ink-500 mt-1">Add a custom tag to help identify this model (e.g., &quot;Modern Anime&quot;)</p>
          </div>
        </div>

        {/* Model type and precision */}
        <section className="mt-2 border-t border-ink-700">
          <ModalSectionHeader title="Model" />
          <div className="px-4 py-3">
            <div className="grid grid-cols-2 gap-3">
              {/* Model Type Toggle */}
              <div>
                <p className={SUB_LABEL}>Model Type</p>
                <p className="text-[11px] text-ink-500 mt-0.5 mb-1.5">
                  {importForm.modelType === 'vsr' ? 'Video: uses several frames at once' : 'Image: one frame at a time'}
                </p>
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => handleModelTypeChange('image')}
                    disabled={locked}
                    className={`${OPT} ${importForm.modelType === 'image' ? OPT_ON : OPT_OFF}`}
                  >
                    Image
                  </button>
                  <button
                    onClick={() => handleModelTypeChange('vsr')}
                    disabled={locked}
                    className={`${OPT} ${importForm.modelType === 'vsr' ? OPT_ON : OPT_OFF}`}
                  >
                    Video
                  </button>
                </div>
              </div>

              {/* Precision Toggle */}
              <div>
                <p className={SUB_LABEL}>Precision</p>
                <p className="text-[11px] text-ink-500 mt-0.5 mb-1.5">
                  {precision === 'fp32' ? 'FP32: most accurate, slowest' : precision === 'bf16' ? 'BF16: for models that fail or go black at FP16' : 'FP16: fast and accurate for most models (recommended)'}
                </p>
                <div className="flex items-center gap-1.5">
                  {precisions.map(option => {
                    const unbuildable = buildsEngine && !!importForm.buildPrecisions && !importForm.buildPrecisions.includes(option);
                    return (
                      <button
                        key={option}
                        onClick={() => handlePrecisionChange(option)}
                        disabled={locked || unbuildable}
                        title={unbuildable && importForm.buildPrecisions ? exportPrecisionText(importForm.buildPrecisions) : undefined}
                        className={`${OPT} ${precision === option ? OPT_ON : OPT_OFF}`}
                      >
                        {option.toUpperCase()}
                      </button>
                    );
                  })}
                </div>
                {precisionLimit && (
                  <p className="text-[11px] text-ink-400 mt-1.5">{precisionLimit}</p>
                )}
                {precision === 'bf16' && (
                  <p className="text-[11px] text-ink-500 mt-1.5">{BF16_PRECISION_HINT}</p>
                )}
              </div>
            </div>

            {/* Temporal Frames - Only show for VSR models */}
            {importForm.modelType === 'vsr' && (
              <div className="mt-3">
                <label className={LABEL}>
                  Frames per step
                </label>
                <input
                  type="number"
                  min="1"
                  max="99"
                  step="2"
                  value={importForm.temporalFrames}
                  onChange={(e) => {
                    const value = parseInt(e.target.value, 10);
                    if (!Number.isNaN(value)) {
                      handleTemporalFramesChange(value);
                    }
                  }}
                  disabled={locked}
                  className={`${INPUT} max-w-[120px]`}
                />
                <p className="text-[11px] text-ink-500 mt-1">How many frames the video model looks at for each output frame (usually 5)</p>
              </div>
            )}
          </div>
        </section>

        {/* Size range - only for backends that build engines */}
        {buildsEngine && (
          <section className="mt-2 border-t border-ink-700">
            <ModalSectionHeader title="Video Size" />
            <div className="px-4 py-3">
              {!fixedShape && (
                <div className="flex items-center gap-1.5" role="radiogroup" aria-label="Video size">
                  {SIZE_OPTIONS.map(option => {
                    const unavailable = option.id === 'static' && !importForm.videoSize && importForm.sizeChoice !== 'static';
                    return (
                      <button
                        key={option.id}
                        role="radio"
                        aria-checked={importForm.sizeChoice === option.id}
                        onClick={() => handleSizeChoiceChange(option.id)}
                        disabled={locked || unavailable}
                        title={unavailable ? 'Load a video first' : undefined}
                        className={`${OPT} ${importForm.sizeChoice === option.id ? OPT_ON : OPT_OFF}`}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              )}
              <p className="text-[11px] text-ink-500 mt-1.5">{sizeChoiceText(importForm)}</p>

              {!fixedShape && importForm.sizeChoice === 'custom' && (
                <div className="mt-2.5 flex items-end gap-4">
                  <SizeFields label="Smallest frame" value={customSize.min} disabled={locked} onChange={min => handleCustomSizeChange({ ...customSize, min })} />
                  <SizeFields label="Largest frame" value={customSize.max} disabled={locked} onChange={max => handleCustomSizeChange({ ...customSize, max })} />
                  <p className="text-[11px] text-ink-500 pb-1.5">Built for {sizeLabel(engineSizeFor(importForm))}</p>
                </div>
              )}

              {engineName && (
                <p className="text-[11px] text-ink-500 mt-2.5">
                  {isRebuild ? 'Replaces ' : 'Saved as '}
                  <span className="font-mono text-ink-400 break-all">{engineName}</span>
                  {isRebuild ? ' once the new build passes its check. Precision and size stay as they were.' : ''}
                </p>
              )}
            </div>
          </section>
        )}

        {/* Detection failed warning */}
        {importForm.detectionFailed && importForm.onnxPath && (
          <div className="flex items-center gap-2.5 px-4 py-2 mt-2 bg-warn-500/10 border-t border-warn-500/20">
            <AlertTriangle className="w-4 h-4 text-warn-400 flex-shrink-0" />
            <p className="text-[11.5px] text-warn-300/90">
              Automatic model detection failed. Please verify the settings above are correct.
            </p>
          </div>
        )}

        {/* Build command - behind Advanced, for backends with a custom build step */}
        {backend.supportsCustomBuildParams && (
          <details className="group mt-2 border-t border-ink-700">
            <summary className="h-9 px-4 cursor-pointer select-none list-none flex items-center gap-1.5 text-[11px] font-display font-semibold uppercase tracking-[0.09em] text-ink-400 hover:text-ink-200 [&::-webkit-details-marker]:hidden">
              <ChevronRight className="w-3 h-3 transition-transform group-open:rotate-90" />
              Advanced
            </summary>
            <div className="px-4 pb-3">
              <label className={LABEL}>Build command (trtexec syntax)</label>
              <textarea
                value={importForm.customTrtexecParams}
                onChange={(e) => setImportForm(prev => ({ ...prev, customTrtexecParams: e.target.value }))}
                disabled={isImporting}
                rows={3}
                className="w-full bg-ink-850 border border-ink-750 rounded px-2 py-1.5 text-[12px] font-mono focus:outline-none focus:border-accent-500 transition-colors disabled:opacity-50 resize-y"
              />
              <p className="text-[11px] text-ink-500 mt-1.5">
                The choices above write this command; changing one of them writes it again. OUTPUT_PATH stands for where the engine is saved. The engine is named for the sizes in this command.
              </p>

              {/* Skip Validation Checkbox */}
              {!isBuilding && (
                <div className="mt-2.5 flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="skipValidation"
                    checked={importForm.skipValidation}
                    onChange={(e) => setImportForm(prev => ({ ...prev, skipValidation: e.target.checked }))}
                    disabled={isImporting}
                    className="w-3.5 h-3.5 flex-shrink-0"
                  />
                  <label htmlFor="skipValidation" className="text-[12.5px] text-ink-300 cursor-pointer">
                    Skip the model check
                  </label>
                  <span className="text-[11px] text-ink-500">(no automatic detection, and no check before the build)</span>
                </div>
              )}
            </div>
          </details>
        )}

        {/* ONNX-direct backend info */}
        {!buildsEngine && (
          <div className="flex items-start gap-2.5 px-4 py-2.5">
            <Info className="w-3.5 h-3.5 text-ink-500 flex-shrink-0 mt-0.5" />
            <div className="text-[11px] text-ink-500 min-w-0">
              <p className="font-medium text-ink-400 mb-1">{backend.label}</p>
              <p>
                {backend.label} runs the model file directly, with nothing to build. Precision sets how exactly frames are passed to the model: FP32 is more exact, FP16 is faster and uses less memory.
              </p>
            </div>
          </div>
        )}

        {/* Progress */}
        {importProgress && (
          <div className={`relative mt-2 px-4 py-2.5 border-t ${
            importProgress.type === 'error'
              ? 'bg-bad-500/10 border-bad-500/30'
              : importProgress.type === 'complete'
                ? 'bg-ok-500/10 border-ok-500/30'
                : 'bg-warn-500/10 border-warn-500/30'
          }`}>
            <span
              className={`absolute top-0 left-0 h-[2px] transition-all duration-300 ${
                importProgress.type === 'error'
                  ? 'bg-bad-500'
                  : importProgress.type === 'complete'
                    ? 'bg-ok-500'
                    : 'bg-warn-500'
              }`}
              style={{ width: `${importProgress.progress}%` }}
              role="progressbar"
              aria-valuenow={importProgress.progress}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Model import progress"
            />
            <div className="flex items-center justify-between gap-3">
              <span className="text-[12.5px] font-medium text-ink-200 truncate">{importProgress.type === 'error' ? (isBuilding ? 'Build failed' : 'Import failed') : importProgress.message}</span>
              <div className="flex items-center gap-2 flex-shrink-0">
                <span className="text-[12px] font-mono tabular-nums text-ink-400">{importProgress.progress}%</span>
                {isImporting && importProgress.type === 'converting' && (
                  <button
                    onClick={handleCancelBuild}
                    className="h-[22px] px-2 rounded inline-flex items-center text-[11px] font-medium bg-transparent border border-bad-500/50 text-bad-400 hover:bg-bad-500/10 transition-colors"
                    title="Cancel engine build"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </div>
            {importProgress.type === 'error' && (
              <>
                <p className="text-bad-400 text-[11.5px] leading-relaxed mt-1.5 flex items-start gap-1.5">
                  <XCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                  <span className="min-w-0 whitespace-pre-wrap break-words">{importErrorSummary(importProgress.message).replace(/^Initialization failed:\s*/, '')}</span>
                </p>
                {/* The builder's output stays behind Details: the sentence above is what most people need. */}
                <InstallFailureDetails failure={{ summary: importProgress.message, evidence: importProgress.details }} />
              </>
            )}
          </div>
        )}

        {/* Tips */}
        {buildsEngine && (
          <div className="flex items-start gap-2.5 px-4 py-3">
            <Info className="w-3.5 h-3.5 text-ink-500 flex-shrink-0 mt-0.5" />
            <div className="text-[11px] text-ink-500 min-w-0">
              <ul className="list-disc list-inside space-y-1">
                <li>Building takes a few minutes, longer for larger sizes and FP32.</li>
                <li>An engine works only for the sizes and precision it was built for. Build another one for other sizes; each is kept, and the model list lets you switch between them.</li>
                <li>Engines are made for this GPU and its TensorRT version. After an update, the model list shows which ones need rebuilding.</li>
              </ul>
            </div>
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="flex-shrink-0 flex items-center gap-2 px-4 py-3 border-t border-ink-800">
        <button
          onClick={onClose}
          disabled={isImporting}
          className="flex-1 h-8 px-3 rounded-md inline-flex items-center justify-center gap-2 text-[12.5px] font-semibold bg-ink-850 border border-ink-750 text-ink-300 hover:bg-ink-800 hover:border-ink-700 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
        >
          Cancel
        </button>
        <button
          onClick={handleImportModel}
          disabled={isImporting || !importForm.onnxPath || !importForm.modelName || (buildsEngine && !fixedShape && importForm.sizeChoice === 'static' && !importForm.staticSize)}
          className="flex-1 h-8 px-3 rounded-md inline-flex items-center justify-center gap-2 text-[12.5px] font-semibold bg-accent-500 border border-accent-500 text-accent-ink hover:bg-accent-400 transition-colors disabled:bg-ink-800 disabled:border-ink-750 disabled:text-ink-600 disabled:cursor-not-allowed"
        >
          {isImporting ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              {isBuilding ? 'Building...' : 'Importing...'}
            </>
          ) : (
            <>
              {isBuilding ? <Hammer className="w-4 h-4" /> : <FileUp className="w-4 h-4" />}
              {buttonText}
            </>
          )}
        </button>
      </div>
    </ModalShell>
  );
});
