// Every vk_* helper that script or template code calls must be in scope when
// the script runs. Scripts import the shared helpers by name in their head
// (scriptRenderer's RUNTIME_HELPERS); a helper left off that list is a
// NameError the first time a step uses it, which no text-only test sees.

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { createPaths } from './platform/paths';

vi.mock('./logger', () => ({ logger: new Proxy({}, { get: () => vi.fn() }) }));
vi.mock('electron', () => ({ shell: { openPath: vi.fn() } }));
vi.mock('./constants', () => ({ PATHS: { PYTHON: 'python', CONFIG: '/tmp/vk-config', AVS_PLUGINS: '/tmp/vk-avs' } }));
vi.mock('./utils', () => ({ setupVSEnvironment: () => ({}) }));
vi.mock('./templateManager', () => ({ TemplateManager: class {} }));

import { ScriptRenderer, type Filter } from './scriptRenderer';
import { avsTemplateFor } from './avsPlugins';

const root = path.join(__dirname, '..');
const template = fs.readFileSync(path.join(root, 'include', 'vapoursynth_template.vpy'), 'utf8').replace(/\r\n/g, '\n');
const runtime = fs.readFileSync(path.join(root, 'include', 'vk_runtime.py'), 'utf8');

/** The helpers vk_runtime.py offers: its public vk_* functions. */
const offered = [...runtime.matchAll(/^def (vk_\w+)\(/gm)].map(m => m[1]);

/** Helpers imported where they are used rather than in every script's head. */
const importedInline: Record<string, string> = {
  vk_timeline: 'timelinePlan.ts',
  vk_splice_over: 'scriptRenderer.ts',
  vk_model_strength: 'scriptRenderer.ts',
};

function renderWin(filters: Filter[]): string {
  const renderer = new ScriptRenderer({
    platform: 'win32',
    paths: createPaths('win32', 'C:\\Vapourkit\\data', { fallbackPythonXY: '3.13' }),
    model: () => ({ fp32: false, type: 'image', temporalFrames: undefined }),
    gpuTarget: 'None',
    gpuEnv: {},
    systemRoot: 'C:\\Windows',
  });
  return renderer.render(template, {
    inputVideo: 'C:\\in.mkv',
    defaultBackend: 'tensorrt',
    filters: filters.map((filter, order) => ({ ...filter, order })),
  }, 'C:\\t.vpy');
}

/** The vk_* names a script brings into scope: imported from vk_runtime or defined. */
function inScope(script: string): Set<string> {
  const names = new Set<string>();
  for (const m of script.matchAll(/^\s*from vk_runtime import (.+)$/gm)) {
    for (const name of m[1].split(',')) names.add(name.trim());
  }
  for (const m of script.matchAll(/^\s*def (vk_\w+)\(/gm)) names.add(m[1]);
  return names;
}

/** The vk_* functions a piece of code calls. */
const called = (code: string) => new Set([...code.matchAll(/\b(vk_\w+)\s*\(/g)].map(m => m[1]));

const head = inScope(renderWin([]));

describe('runtime helpers', () => {
  it('imports every vk_runtime helper in the script head, or where it is used', () => {
    expect(offered.length).toBeGreaterThan(5);
    for (const name of offered) {
      if (importedInline[name]) {
        const source = fs.readFileSync(path.join(__dirname, importedInline[name]), 'utf8');
        expect(source, name).toContain(`from vk_runtime import ${name}`);
      } else {
        expect([...head], name).toContain(name);
      }
    }
  });

  it('has every helper a generated AviSynth step with settings calls in scope', () => {
    const avs = avsTemplateFor('Deblock.dll', {
      name: 'Deblock',
      signature: 'clip:vnode;quant:int:opt;aOffset:float:opt;mode:data:opt;planes:int[]:opt;',
      returns: 'clip:vnode;',
    });
    expect(avs.code).toContain('vk_avs_args(');
    const step: Filter = {
      id: 'avs', enabled: true, filterType: 'custom', preset: avs.name, code: avs.code, order: 0,
      variables: avs.variables, parameters: { quant: '4', aOffset: '', mode: 'strong' },
    };
    const script = renderWin([step]);
    const scope = inScope(script);
    for (const name of called(script)) {
      expect([...scope], name).toContain(name);
    }
    expect(called(script)).toContain('vk_avs_args');
  });

  it('has every helper a bundled filter template calls in the script head', () => {
    const dir = path.join(root, 'include', 'filter_templates');
    for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.vkfilter'))) {
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      for (const name of called(text)) {
        expect([...head], `${file}: ${name}`).toContain(name);
      }
    }
  });
});
