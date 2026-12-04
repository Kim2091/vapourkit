import * as fs from 'node:fs';
import * as path from 'node:path';
import TOML from '@iarna/toml';
import { describe, expect, it } from 'vitest';
import { validateFilterTemplate, variablesWithParameters } from './filterValidation';
import { filterFailureHint } from './filterDiagnostics';

describe('imported filters', () => {
  const template = { name: 'Sharpen', code: 'clip = sharpen(clip, amount={{amount}})', variables: { amount: { type: 'number', default: 1 } } };
  it('accepts every shipped template so stricter imports do not break built-in filters', () => {
    let count = 0;
    for (const dir of ['include/filter_templates', 'include/plugins/plugin_filters']) {
      for (const name of fs.readdirSync(path.resolve(__dirname, '..', dir)).filter(file => file.endsWith('.vkfilter'))) {
        const data = TOML.parse(fs.readFileSync(path.resolve(__dirname, '..', dir, name), 'utf8'));
        expect(() => validateFilterTemplate(data), name).not.toThrow(); count++;
      }
    }
    expect(count).toBeGreaterThan(150);
  });
  it('rejects malformed code and variable declarations with a repair instruction', () => {
    expect(() => validateFilterTemplate({ name: 'Broken', code: 3 })).toThrow('Python code');
    expect(() => validateFilterTemplate({ ...template, variables: { amount: { type: 'number', default: 'wrong' } } })).toThrow('must match');
    expect(() => validateFilterTemplate({ ...template, editor: { type: 'crop', variables: { left: 'missing' } } })).toThrow('undeclared variable "missing"');
    expect(() => validateFilterTemplate({ ...template, parameters: { amount: 'wrong' } })).toThrow('match its type');
  });
  it('accepts compatible templates and preserves configured values without mutating defaults', () => {
    expect(() => validateFilterTemplate(template)).not.toThrow();
    const variables = variablesWithParameters(template.variables, { amount: 2 });
    expect(variables?.amount.default).toBe(2);
    expect(template.variables.amount.default).toBe(1);
  });
  it('validates slider and dropdown metadata on variables', () => {
    expect(() => validateFilterTemplate({
      ...template,
      variables: {
        amount: { type: 'number', default: 1, label: 'Amount', min: 0, max: 5, step: 0.1 },
        mode: { type: 'string', default: 'fast', label: 'Mode', options: ['fast', { value: 'hq', label: 'High Quality' }] },
        preset: { type: 'number', default: 2, options: [1, 2, { value: 3, label: 'Ultra' }] },
      },
    })).not.toThrow();

    expect(() => validateFilterTemplate({ ...template, variables: { amount: { type: 'number', default: 1, label: 42 } } })).toThrow('label');
    expect(() => validateFilterTemplate({ ...template, variables: { amount: { type: 'number', default: 1, min: '0' } } })).toThrow('min');
    expect(() => validateFilterTemplate({ ...template, variables: { amount: { type: 'number', default: 1, max: Number.POSITIVE_INFINITY } } })).toThrow('max');
    expect(() => validateFilterTemplate({ ...template, variables: { amount: { type: 'number', default: 1, step: 0 } } })).toThrow('step');
    expect(() => validateFilterTemplate({ ...template, variables: { amount: { type: 'number', default: 1, step: -0.5 } } })).toThrow('step');
    expect(() => validateFilterTemplate({ ...template, variables: { amount: { type: 'number', default: 1, min: 10, max: 5 } } })).toThrow('min must not exceed max');
    expect(() => validateFilterTemplate({ ...template, variables: { mode: { type: 'string', default: 'a', options: [] } } })).toThrow('options');
    expect(() => validateFilterTemplate({ ...template, variables: { mode: { type: 'string', default: 'a', options: ['a', true] } } })).toThrow('options');
    expect(() => validateFilterTemplate({ ...template, variables: { mode: { type: 'string', default: 'a', options: [{ value: 'a', label: 123 }] } } })).toThrow('options');
  });
  it('provides distinct repair guidance for missing modules, native plugins and bad Python', () => {
    expect(filterFailureHint("ModuleNotFoundError: No module named 'vs_undistort'")).toContain('Partial reinstall');
    expect(filterFailureHint("ModuleNotFoundError: No module named 'outside_tool'")).toContain('private Python environment');
    expect(filterFailureHint('No attribute with the name mv exists')).toContain('VS Plugins');
    expect(filterFailureHint('ImportError: DLL load failed')).toContain('operating system');
    expect(filterFailureHint('SyntaxError: invalid syntax')).toContain('Edit the filter');
    expect(filterFailureHint('vapoursynth.Error: AviSynth plugin DLL not found: C:\\vk\\avs-plugins\\DeSpot.dll. Import DeSpot.dll')).toContain('Make templates');
    expect(filterFailureHint('vapoursynth.Error: AviSynth plugin support (core.avs) is only available on Windows with avscompat')).toContain('only run on Windows');
    expect(filterFailureHint('vapoursynth.Error: AviSynth DeSpot failed in every format tried (YUV420P10, YUV420P8).')).toContain('pixel format');
    expect(filterFailureHint('Unrelated warning')).toBeNull();
  });

  it('ignores unrelated plugin autoload warnings before Script evaluation failed', () => {
    const output = [
      'Critical: Failed to load /path/libbm3dcpu.so: cannot open shared object file: No such file or directory',
      'Script evaluation failed:',
      'Python exception: This TensorRT engine accepts 240x240 to 1920x1088, but this stage sends 3440x1440.',
    ].join('\n');
    expect(filterFailureHint(output)).toBeNull();
  });
});
