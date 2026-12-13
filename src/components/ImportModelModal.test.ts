import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ImportModelModal, importErrorSummary, sizeChoiceText } from './ImportModelModal';
import { DEFAULT_IMPORT_FORM, withBuildChoices, type ImportForm } from '../utils/engineBuildForm';
import { InstallFailureDetails } from './InstallFailureDetails';

describe('a failed import in the Import dialog', () => {
  const message = 'Import failed: This model uses a tensor with 9 dimensions, and TensorRT can only run tensors with up to 8.';
  const log = 'Engine build failed with code 1: [vk-build] begin Building TensorRT engine: celformer\nONNX parse error: ...';

  it('leads with the plain sentence, without repeating "Import failed"', () => {
    expect(importErrorSummary(message)).toBe('This model uses a tensor with 9 dimensions, and TensorRT can only run tensors with up to 8.');
    expect(importErrorSummary('Model build cancelled')).toBe('Model build cancelled');
    expect(importErrorSummary('Initialization failed: Your GPU ran out of video memory building for up to 4K. Try Up to 1080p, or a smaller custom size.'))
      .toBe('Your GPU ran out of video memory building for up to 4K. Try Up to 1080p, or a smaller custom size.');
  });

  it('keeps the build log behind Details, closed until opened', () => {
    const html = renderToStaticMarkup(createElement(InstallFailureDetails, { failure: { summary: message, evidence: log } }));
    expect(html).toMatch(/^<details/);
    expect(html).not.toMatch(/<details[^>]* open/);
    expect(html).toContain('Details');
    expect(html).toContain('ONNX parse error');
    // Nothing to show without a log.
    expect(renderToStaticMarkup(createElement(InstallFailureDetails, { failure: { summary: message } }))).toBe('');
  });
});

describe('the build page', () => {
  const noop = () => {};
  const page = (form: Partial<ImportForm>, mode: 'import' | 'build') => renderToStaticMarkup(createElement(ImportModelModal, {
    show: true, onClose: noop, isImporting: false,
    importForm: withBuildChoices({ ...DEFAULT_IMPORT_FORM, onnxPath: '/m/cel.onnx', modelName: 'cel', ...form }),
    setImportForm: noop, handleSelectOnnxFile: noop, handleImportModel: noop, handleCancelBuild: noop,
    handleModelTypeChange: noop, handlePrecisionChange: noop, handleTemporalFramesChange: noop,
    handleSizeChoiceChange: noop, handleCustomSizeChange: noop, importProgress: null, mode,
  }));

  it('offers plain size choices, with the build command behind Advanced', () => {
    const html = page({}, 'build');
    for (const label of ['Up to 1080p', 'Up to 4K', 'Only this video&#x27;s size', 'Custom', 'Build engine', 'cel_fp16_1080p.engine']) {
      expect(html).toContain(label);
    }
    expect(html).toMatch(/<details[^>]*>.*Advanced.*--minShapes=input:1x3x240x240/s);
    expect(html).not.toMatch(/<details[^>]* open/);
    expect(html).not.toMatch(/RGBH|RGBS|trtexec(?! syntax)/);
    // No Browse button: a new engine comes from the installed ONNX.
    expect(html).not.toContain('Browse');
  });

  it('turns off the precisions an FP16 export can\'t be built at, and says why', () => {
    const html = page({ buildPrecisions: ['fp16'] }, 'build');
    expect(html).toContain('This model was exported at FP16, so it can only be built at FP16.');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*title="This model was exported at FP16[^"]*"[^>]*>FP32<\/button>/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>FP16<\/button>/);
    expect(page({}, 'build')).not.toContain('so it can only be built at');
  });

  it('says what a rebuild replaces, with the choices locked', () => {
    const html = page({ targetEnginePath: '/m/cel_fp16.engine' }, 'build');
    expect(html).toContain('Rebuild engine');
    expect(html).toContain('cel_fp16.engine');
    expect(html).toMatch(/aria-checked="true"[^>]*disabled=""|disabled=""[^>]*aria-checked="true"/);
  });

  it('explains each size, and asks for a video before building for its size', () => {
    expect(sizeChoiceText({ ...DEFAULT_IMPORT_FORM, sizeChoice: '1080p' })).toMatch(/up to 1920x1088, so 1080p video fits/);
    expect(sizeChoiceText({ ...DEFAULT_IMPORT_FORM, sizeChoice: '4k' })).toMatch(/up to 3840x2176, so 4K video fits/);
    expect(sizeChoiceText({ ...DEFAULT_IMPORT_FORM, sizeChoice: '4k' })).toMatch(/longer to build and uses more video memory/);
    expect(sizeChoiceText({ ...DEFAULT_IMPORT_FORM, sizeChoice: 'static', staticSize: null })).toBe('Load a video to build an engine for its size.');
    expect(sizeChoiceText({ ...DEFAULT_IMPORT_FORM, sizeChoice: 'static', staticSize: { width: 1920, height: 1088 } })).toMatch(/^Works only for 1920x1088 frames/);
    expect(sizeChoiceText({ ...DEFAULT_IMPORT_FORM, fixedShape: [1, 3, 540, 720] })).toMatch(/only takes one size, 720x540/);
    const html = page({}, 'import');
    expect(html).toMatch(/disabled=""[^>]*title="Load a video first"|title="Load a video first"[^>]*disabled=""/);
  });
});
