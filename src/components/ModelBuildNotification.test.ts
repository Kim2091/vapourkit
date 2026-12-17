import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Filter, ModelFile } from '../electron.d';
import { ModelBuildNotification, missingEngineText, staleEngineText } from './ModelBuildNotification';
import type { EngineStaleReason } from '../../electron/engineCatalog';
import { rememberEnginesRemovedByUpdate, wasRemovedByUpdate } from '../utils/removedEngines';

const onnx: ModelFile = { id: 'o', name: 'CelFormer', path: '/m/cel.onnx', precision: 'FP16', backend: 'onnx', modelType: 'image' };
const step = (modelPath: string, enabled = true): Filter => ({ id: 's1', enabled, filterType: 'aiModel', preset: 'AI Model', code: '', order: 0, modelPath });
const bar = (filters: Filter[], models: ModelFile[] = [onnx], staleEngines?: Record<string, EngineStaleReason[]>) => renderToStaticMarkup(createElement(ModelBuildNotification, {
  defaultBackend: 'tensorrt', availableModels: models, uninitializedModels: [], filters, staleEngines, onBuildEngine: () => {},
}));

describe('the missing-engine bar', () => {
  it('appears for an enabled step whose engine is gone, and offers to rebuild it', () => {
    const html = bar([step('/m/cel_fp16_1080p.engine')]);
    expect(html).toContain('The engine for CelFormer is missing');
    expect(html).toContain('Rebuild it (FP16, 240p to 1080p) to use this step again.');
    expect(html).toContain('Rebuild engine');
  });

  it('stays away while the engine is there or the step is off', () => {
    const engine: ModelFile = { id: 'e', name: 'cel_fp16_1080p', path: '/m/cel_fp16_1080p.engine', precision: 'FP16', backend: 'tensorrt' };
    expect(bar([step(engine.path)], [onnx, engine])).toBe('');
    expect(bar([step('/m/cel_fp16_1080p.engine', false)])).toBe('');
  });

  it('says when a vs-mlrt update removed it', () => {
    const missing = { stepId: 's1', enginePath: '/m/cel_bf16.engine', onnx, precision: 'bf16' as const, size: null };
    expect(missingEngineText(missing, true)).toEqual({
      title: 'The engine for CelFormer was removed when vs-mlrt was updated',
      detail: 'Rebuild it (BF16) to use this step again. Building takes a few minutes.',
    });
    expect(missingEngineText({ ...missing, onnx: null }, false).detail).toMatch(/Pick another model/);
  });

  it('remembers which engines the update removed', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } };
    rememberEnginesRemovedByUpdate(['C:\\Models\\Cel_fp16.engine'], storage);
    expect(wasRemovedByUpdate('c:/models/cel_fp16.engine', storage)).toBe(true);
    expect(wasRemovedByUpdate('/m/other.engine', storage)).toBe(false);
  });
});

describe('the rebuild bar for an engine that is there but will not run', () => {
  const engine: ModelFile = { id: 'e', name: 'cel_fp16_1080p', path: '/m/cel_fp16_1080p.engine', precision: 'FP16', backend: 'tensorrt' };

  it('appears for an engine that failed to load, and offers the same rebuild', () => {
    const html = bar([step(engine.path)], [onnx, engine], { [engine.path]: ['failed'] });
    expect(html).toContain('The engine for CelFormer could not be loaded');
    expect(html).toContain('It was most likely built for another TensorRT version, graphics card or driver. Rebuild it (FP16, 240p to 1080p) to use this step again.');
    expect(html).toContain('Rebuild engine');
  });

  it('stays away when the engine is not marked', () => {
    expect(bar([step(engine.path)], [onnx, engine], {})).toBe('');
  });

  it('says to pick another model when the ONNX is gone', () => {
    const stale = { stepId: 's1', enginePath: engine.path, onnx: null, precision: 'fp16' as const, size: null, reasons: ['failed' as const] };
    expect(staleEngineText(stale).detail).toMatch(/pick another model for this step/);
  });
});
