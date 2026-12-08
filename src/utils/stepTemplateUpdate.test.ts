import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as TOML from '@iarna/toml';
import type { Filter, FilterTemplate, FilterVariables } from '../electron.d';
import { describeNote, planStepTemplateUpdate, RENAMED_SETTINGS, templateStatus } from './stepTemplateUpdate';
import { fromTemplate } from './stepFromTemplate';

// The shipped copies, which are what a release seeds.
const PLUGIN_FILTERS = path.join(__dirname, '..', '..', 'include', 'plugins', 'plugin_filters');

function shipped(name: string): FilterTemplate {
  const file = fs.readdirSync(PLUGIN_FILTERS).find(entry => entry === `${name}.vkfilter`);
  if (!file) throw new Error(`no shipped template ${name}`);
  return TOML.parse(fs.readFileSync(path.join(PLUGIN_FILTERS, file), 'utf-8')) as unknown as FilterTemplate;
}

/** A step as an older release saved it: its own code, declarations and values. */
function oldStep(preset: string, code: string, variables: FilterVariables, parameters?: Filter['parameters']): Filter {
  return { id: 'filter-1', enabled: true, filterType: 'custom', preset, code, order: 3, variables, parameters };
}

const sixteenBit = (label: string, value: number) => ({ type: 'number' as const, default: value, label, min: 0, max: 65535, step: 256 });

// Levels as it shipped before its settings moved to 0-255.
const OLD_LEVELS_CODE = 'clip = core.std.Levels(clip, min_in={{min_in}}, max_in={{max_in}}, min_out={{min_out}}, max_out={{max_out}}, gamma={{gamma}})';
const OLD_LEVELS_VARIABLES: FilterVariables = {
  min_in: sixteenBit('Input Black', 0),
  max_in: sixteenBit('Input White', 65535),
  min_out: sixteenBit('Output Black', 0),
  max_out: sixteenBit('Output White', 65535),
  gamma: { type: 'number', default: 1, label: 'Gamma', min: 0.1, max: 5, step: 0.05 },
};

describe('templateStatus', () => {
  const levels = shipped('Levels');

  it('is current for a step made from the template now', () => {
    const step: Filter = { id: 'a', enabled: true, filterType: 'custom', preset: 'Levels', order: 0, ...fromTemplate(levels) };
    expect(templateStatus(step, levels)).toBe('current');
    // The shipped file may already have CRLF (a Windows checkout), so convert from LF.
    const crlf = step.code.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n') + '\n';
    expect(templateStatus({ ...step, code: crlf }, levels)).toBe('current');
    expect(templateStatus({ ...step, parameters: { input_black: 16 } }, levels)).toBe('current');
  });

  it('is changed when the template declares different settings', () => {
    expect(templateStatus(oldStep('Levels', OLD_LEVELS_CODE, OLD_LEVELS_VARIABLES), levels)).toBe('changed');
  });

  it('is code-differs when only the code differs, as an edit of the step would', () => {
    const step: Filter = { id: 'a', enabled: true, filterType: 'custom', preset: 'Levels', order: 0, ...fromTemplate(levels) };
    expect(templateStatus({ ...step, code: `${step.code}\nclip = clip` }, levels)).toBe('code-differs');
  });

  it('has nothing to say about a step with no template, or an AI model', () => {
    const step = oldStep('Levels', OLD_LEVELS_CODE, OLD_LEVELS_VARIABLES);
    expect(templateStatus(step, undefined)).toBe('current');
    expect(templateStatus({ ...step, filterType: 'aiModel' }, levels)).toBe('current');
    expect(templateStatus({ ...step, preset: '' }, levels)).toBe('current');
  });
});

describe('planStepTemplateUpdate', () => {
  it('takes the template\'s code and declarations and keeps the step\'s own fields', () => {
    const levels = shipped('Levels');
    const step = { ...oldStep('Levels', OLD_LEVELS_CODE, OLD_LEVELS_VARIABLES), enabled: false, chain: 'side-1' };
    const { step: updated } = planStepTemplateUpdate(step, levels);
    expect(updated.code).toBe(levels.code);
    expect(updated.variables).toEqual(levels.variables);
    expect(updated.category).toEqual(levels.category);
    expect([updated.id, updated.enabled, updated.order, updated.chain, updated.preset]).toEqual(['filter-1', false, 3, 'side-1', 'Levels']);
  });

  it('converts old 16-bit Levels values to 0-255 as the 16-bit pipeline read them', () => {
    const plan = planStepTemplateUpdate(
      oldStep('Levels', OLD_LEVELS_CODE, OLD_LEVELS_VARIABLES, { min_in: 4096, max_in: 60160, min_out: 0, max_out: 65535, gamma: 1.2 }),
      shipped('Levels'),
    );
    // x256 is how the template brings 0-255 to a limited-range 16-bit clip,
    // so these reproduce the old black and white points exactly.
    expect(plan.step.parameters).toEqual({ input_black: 16, input_white: 235, output_black: 0, output_white: 255, gamma: 1.2, chroma: 'keep' });
    expect(plan.notes.filter(note => note.kind === 'converted').map(note => [note.name, note.from, note.to])).toEqual([
      ['input_black', 4096, 16], ['input_white', 60160, 235], ['output_white', 65535, 255],
    ]);
    expect(plan.notes.find(note => note.name === 'chroma')?.kind).toBe('added');
    // gamma, and output_black, which is 0 on either scale
    expect(plan.kept).toBe(2);
  });

  it('turns old Levels defaults into the new ones, which leave the picture alone', () => {
    const levels = shipped('Levels');
    const plan = planStepTemplateUpdate(oldStep('Levels', OLD_LEVELS_CODE, OLD_LEVELS_VARIABLES), levels);
    expect(plan.step.parameters).toEqual(fromTemplate(levels).parameters);
  });

  it('converts a mask threshold the old code read as a fraction, and resets one that blacked out the picture', () => {
    const variables: FilterVariables = { thr: sixteenBit('Threshold', 32768) };
    const old = planStepTemplateUpdate(oldStep('Binarize Mask', 'x', variables), shipped('Binarize Mask'));
    expect(old.step.parameters).toEqual({ threshold: 128 });
    expect(old.notes).toEqual([expect.objectContaining({ name: 'threshold', kind: 'reset', from: 32768, to: 128 })]);
    expect(describeNote(old.notes[0])).toMatch(/reset to 128; .*black/);

    const fraction = planStepTemplateUpdate(oldStep('Binarize Mask', 'x', variables, { thr: 0.5 }), shipped('Binarize Mask'));
    expect(fraction.step.parameters).toEqual({ threshold: 127.5 });
  });

  it('carries edge-mask thresholds where the old picture had a 0-255 counterpart', () => {
    const variables: FilterVariables = {
      lthr: sixteenBit('Low Threshold', 0),
      hthr: sixteenBit('High Threshold', 65535),
      multi: { type: 'number', default: 1, min: 0.1, max: 10 },
    };
    const defaults = planStepTemplateUpdate(oldStep('Sobel Edge Mask', 'x', variables), shipped('Sobel Edge Mask'));
    expect(defaults.step.parameters).toEqual({ low_threshold: 0, high_threshold: 255, multi: 1 });

    const empty = planStepTemplateUpdate(oldStep('Sobel Edge Mask', 'x', variables, { lthr: 2048, hthr: 0.5, multi: 2 }), shipped('Sobel Edge Mask'));
    expect(empty.step.parameters).toEqual({ low_threshold: 0, high_threshold: 127.5, multi: 2 });
    expect(empty.notes.find(note => note.name === 'low_threshold')).toMatchObject({ kind: 'reset', from: 2048 });
  });

  it('resets the old CLAHE limit, which has no 8-bit equivalent', () => {
    const variables: FilterVariables = {
      limit: { type: 'number', default: 3000, min: 0, max: 10000 },
      tiles: { type: 'number', default: 10, min: 1, max: 32 },
    };
    const plan = planStepTemplateUpdate(oldStep('CLAHE', 'x', variables, { limit: 3000, tiles: 6 }), shipped('CLAHE'));
    expect(plan.step.parameters).toEqual({ contrast_limit: 7, tiles: 6 });
    expect(plan.notes).toEqual([expect.objectContaining({ name: 'contrast_limit', kind: 'reset', from: 3000, to: 7 })]);
  });

  it('moves a setting still at the old default to the new default, and keeps one the user set', () => {
    const guided = shipped('Guided Filter');
    const variables: FilterVariables = {
      radius: { type: 'number', default: 4, min: 1, max: 32 },
      thr: { type: 'number', default: 0.01, min: 0.001, max: 0.5 },
    };
    const untouched = planStepTemplateUpdate(oldStep('Guided Filter', 'x', variables), guided);
    expect(untouched.step.parameters).toEqual({ radius: 4, thr: guided.variables!.thr.default });
    expect(untouched.notes).toEqual([expect.objectContaining({ name: 'thr', kind: 'new-default', from: 0.01 })]);

    const chosen = planStepTemplateUpdate(oldStep('Guided Filter', 'x', variables, { thr: 0.2, radius: 8 }), guided);
    expect(chosen.step.parameters).toEqual({ radius: 8, thr: 0.2 });
    expect(chosen.notes).toEqual([]);
    expect(chosen.kept).toBe(2);
  });

  it('holds a carried value to the new range and options', () => {
    const variables: FilterVariables = {
      radius: { type: 'number', default: 4, min: 1, max: 64 },
      thr: { type: 'number', default: 0.01 },
    };
    const plan = planStepTemplateUpdate(oldStep('Guided Filter', 'x', variables, { radius: 50, thr: 0.0001 }), shipped('Guided Filter'));
    expect(plan.step.parameters).toEqual({ radius: 32, thr: 0.01 });
    expect(plan.notes.map(note => note.kind)).toEqual(['clamped', 'clamped']);

    const edge = shipped('Edge Mask');
    const mode = planStepTemplateUpdate(
      oldStep('Edge Mask', 'x', { mode: { type: 'number', default: 1, options: [0, 1, 2] } }, { mode: 2 }),
      edge,
    );
    expect(mode.step.parameters?.mode).toBe(edge.variables!.mode.default);
    expect(mode.notes.find(note => note.name === 'mode')).toMatchObject({ kind: 'invalid', from: 2 });
  });

  it('says which settings were added or dropped, and keeps hidden ones', () => {
    const template: FilterTemplate = {
      name: 'Mine',
      code: 'clip = clip',
      variables: {
        source_id: { type: 'string', default: '', hidden: true },
        strength: { type: 'number', default: 2 },
      },
    };
    const step = oldStep('Mine', 'old', {
      source_id: { type: 'string', default: '', hidden: true },
      gone: { type: 'number', default: 1, label: 'Gone' },
    }, { source_id: 'filter-9', gone: 5 });
    const plan = planStepTemplateUpdate(step, template);
    expect(plan.step.parameters).toEqual({ source_id: 'filter-9', strength: 2 });
    expect(plan.notes.map(describeNote)).toEqual(['strength: new setting, 2', 'Gone: no longer a setting (was 5)']);
  });

  it('updates a step from before steps kept their declarations', () => {
    const blank = shipped('Blank Clip');
    const plan = planStepTemplateUpdate(
      { id: 'b', enabled: true, filterType: 'custom', preset: 'Blank Clip', order: 0, code: 'old', parameters: { width: 1280 } },
      blank,
    );
    expect(plan.step.parameters).toEqual({ width: 1280, height: 1080, length: 240, colour: '#000000' });
    expect(plan.notes).toEqual([]);
  });
});

describe('RENAMED_SETTINGS', () => {
  it.each(Object.entries(RENAMED_SETTINGS))('%s renames to settings the shipped template has', (name, renames) => {
    const variables = shipped(name).variables ?? {};
    for (const rename of renames) {
      expect(variables, `${name}: ${rename.to}`).toHaveProperty(rename.to);
      expect(variables, `${name}: ${rename.from}`).not.toHaveProperty(rename.from);
    }
  });
});
