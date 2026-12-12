import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ModelFile } from '../electron.d';
import { groupModels } from '../utils/modelUtils';
import { ModelSelectorModal, engineMeta, preferredEngine, rebuildInfo, selectionLabel, selectionParts } from './ModelSelectorModal';

const MB = 1024 * 1024;
const onnx: ModelFile = { id: 'o', name: 'CelFormer v3 60k', path: '/m/packages/cel-1/cel.onnx', precision: 'FP16', backend: 'onnx', modelType: 'vsr', hasEngine: true };
const dynamic = { kind: 'dynamic' as const, min: { width: 240, height: 240 }, opt: { width: 1280, height: 720 }, max: { width: 1920, height: 1088 } };
const fp16: ModelFile = {
  id: 'a', name: 'cel_fp16_1080p', path: '/m/packages/cel-1/cel_fp16_1080p.engine', precision: 'FP16', backend: 'tensorrt',
  engine: { precision: 'fp16', size: dynamic, fileSize: 76 * MB, builtAt: new Date(2026, 11, 10).getTime(), sourceOnnxPath: onnx.path, hasBuildRecord: true },
};
const fp32: ModelFile = {
  id: 'b', name: 'cel_fp32_720p-static', path: '/m/packages/cel-1/cel_fp32_720p-static.engine', precision: 'FP32', backend: 'tensorrt',
  engine: { precision: 'fp32', size: { kind: 'static', width: 1280, height: 720 }, fileSize: 70 * MB, builtAt: new Date(2026, 11, 9).getTime(), sourceOnnxPath: onnx.path, hasBuildRecord: true },
};
const old: ModelFile = { id: 'c', name: 'cel_fp16', path: '/m/packages/cel-1/cel_fp16.engine', precision: 'FP16', backend: 'tensorrt', engine: { precision: 'fp16', size: null, fileSize: 0, builtAt: 0, hasBuildRecord: false } };
const plain: ModelFile = { id: 'p', name: 'AnimeSharp', path: '/m/AnimeSharp.onnx', precision: 'FP16', backend: 'onnx', modelType: 'image' };
const models = [fp16, fp32, old, onnx, plain];

describe('the model picker', () => {
  it('lists each model once, with its engines under it and buttons that say what they do', () => {
    const html = renderToStaticMarkup(createElement(ModelSelectorModal, {
      isOpen: true, onClose: () => {}, availableModels: models, backendId: 'tensorrt',
      onSelectModel: () => {}, onBuildEngine: () => {}, currentSelection: fp16.path,
    }));
    expect(html.match(/CelFormer v3 60k/g)?.length).toBeGreaterThanOrEqual(2); // the row, and the current selection bar
    expect(html).toContain('FP16 · 240p to 1080p');
    expect(html).toContain('FP32 · 720p only');
    expect(html).toContain('FP16 · Size unknown');
    expect(html).toContain('76 MB · built 10 Dec');
    expect(html).toContain('In use');
    expect(html).toContain('Build new engine');
    expect(html).toContain('Build engine'); // AnimeSharp has none yet
    expect(html).toContain('Not built yet');
    expect(html).toContain('Rebuild');
    expect(html).toContain('>Use<');
    // Engines are not rows of their own, and no internal names show.
    expect(html).not.toMatch(/cel_fp16_1080p<|RGBH|RGBS|\[Unbuilt\]|TensorRT<\/span>|ONNX<\/span>/);
  });

  it('lists only models, with no engines or build buttons, on a backend that runs ONNX directly', () => {
    const html = renderToStaticMarkup(createElement(ModelSelectorModal, {
      isOpen: true, onClose: () => {}, availableModels: models, backendId: 'directml', onSelectModel: () => {}, onBuildEngine: () => {},
    }));
    expect(html).toContain('CelFormer v3 60k');
    expect(html).not.toContain('Build new engine');
    expect(html).not.toContain('240p to 1080p');
  });

  it('uses the engine the step already uses, else the newest one that does not need rebuilding', () => {
    const [group] = groupModels(models);
    expect(group.engines.map(engine => engine.name)).toEqual(['cel_fp16_1080p', 'cel_fp32_720p-static', 'cel_fp16']);
    expect(preferredEngine(group, fp32.path, {})).toBe(fp32);
    expect(preferredEngine(group, '', {})).toBe(fp16);
    expect(preferredEngine(group, '', { [fp16.path]: ['driver'] })).toBe(fp32);
  });

  it('names the current engine plainly', () => {
    expect(selectionLabel(fp32.path, models)).toBe('CelFormer v3 60k · FP32 · 720p only');
    expect(selectionLabel(plain.path, models)).toBe('AnimeSharp');
    expect(selectionLabel('/m/gone_fp16.engine', models)).toBe('gone · FP16 · Size unknown · engine missing');
    expect(selectionLabel('/m/packages/cel-1/cel_fp16_4k.engine', models)).toBe('CelFormer v3 60k · FP16 · 240p to 4K · engine missing');
  });

  it('gives an engine its size on disk and build date', () => {
    expect(engineMeta(fp16, new Date(2026, 11, 11))).toBe('76 MB · built 10 Dec');
    expect(engineMeta(fp16, new Date(2027, 0, 2))).toBe('76 MB · built 10 Dec 2026');
    expect(engineMeta({ ...fp16, engine: { ...fp16.engine!, fileSize: 5.2 * MB, builtAt: 0 } })).toBe('5.2 MB');
  });
});

describe('rebuilding an engine from the picker', () => {
  it('rebuilds with the same precision and size', () => {
    expect(rebuildInfo(fp16, true)).toEqual({ enabled: true, title: 'Build this engine again with the same precision and size (FP16 · 240p to 1080p)' });
  });

  it('rebuilds an engine of unknown size up to 1080p, and says so', () => {
    expect(rebuildInfo(old, true)).toEqual({ enabled: true, title: 'Build this engine again at FP16. Its size is not recorded, so it is built for videos up to 1080p.' });
  });

  it('says why when it cannot', () => {
    expect(rebuildInfo(fp16, false).enabled).toBe(false);
    expect(rebuildInfo(fp16, false).title).toMatch(/ONNX model it was built from is not installed/);
    const unknown: ModelFile = { id: 'u', name: 'mystery', path: '/m/mystery.engine', precision: '', backend: 'tensorrt' };
    expect(rebuildInfo(unknown, true)).toEqual({ enabled: false, title: 'Can\'t rebuild: its precision is not recorded. Use Build new engine to make one.' });
  });

  it('gives every engine a Delete button and every engine but the one in use a Use button', () => {
    const html = renderToStaticMarkup(createElement(ModelSelectorModal, {
      isOpen: true, onClose: () => {}, availableModels: models, backendId: 'tensorrt',
      onSelectModel: () => {}, onBuildEngine: () => {}, currentSelection: fp16.path,
    }));
    expect(html.match(/aria-label="Delete this engine"/g)?.length).toBe(3);
    expect(html.match(/>Use<\/button>/g)?.length).toBe(2);
    expect(html.match(/>Rebuild<\/button>/g)?.length).toBe(3);
  });
});

describe('the Current Selection bar', () => {
  it('keeps "engine missing" apart from the name, so the name is what gets cut short', () => {
    expect(selectionParts('/m/packages/cel-1/cel_fp16_4k.engine', models)).toEqual({ name: 'CelFormer v3 60k', detail: 'FP16 · 240p to 4K', status: 'engine missing' });
    const html = renderToStaticMarkup(createElement(ModelSelectorModal, {
      isOpen: true, onClose: () => {}, availableModels: models, backendId: 'tensorrt',
      onSelectModel: () => {}, onBuildEngine: () => {}, currentSelection: '/m/packages/cel-1/cel_fp16_4k.engine',
    }));
    expect(html).toMatch(/<span class="truncate">CelFormer v3 60k<\/span>/);
    expect(html).toMatch(/<span class="flex-shrink-0 whitespace-pre text-warn-400"> · engine missing<\/span>/);
  });
});
