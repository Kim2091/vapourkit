// src/utils/stepTemplateUpdate.ts — bringing a saved step up to its template.
//
// A step keeps its own copy of its template's code, variables and values
// (stepFromTemplate.ts), so a workflow renders the same whatever later
// releases do to the template. The price is that a step saved before a fix
// keeps the bug: Levels with 0-65535 sliders that tinted YUV, mask thresholds
// on a scale their functions never took. This is the way forward when the
// user asks for it.
//
// A setting whose meaning changed was given a new variable name, so an old
// value never binds to new code by accident. Here each such rename says what
// the old value becomes: converted where the conversion is certain, reset to
// the template's default with the reason otherwise. A setting under the same
// name means the same thing and is carried over, held to its new range and
// options; one still at the old template's default follows the new default.

import type { Filter, FilterParameterValue, FilterTemplate, FilterVariable, FilterVariableOption } from '../electron.d';

/** What became of one setting. */
export interface StepUpdateNote {
  /** The variable as the updated template names it, or the old name for one it dropped */
  name: string;
  /** Its label, as the step card shows it */
  label: string;
  kind:
    /** Renamed with its scale; the value was converted */
    | 'converted'
    /** Its old value had no faithful counterpart; it starts from the template's default */
    | 'reset'
    /** Still at the old default, which the template has since changed */
    | 'new-default'
    /** Outside the new range, so held to it */
    | 'clamped'
    /** Not valid for the template any more (type or options) */
    | 'invalid'
    /** A setting the step did not have */
    | 'added'
    /** A setting the template no longer has */
    | 'dropped';
  from?: FilterParameterValue;
  to?: FilterParameterValue;
  reason?: string;
}

export interface StepUpdatePlan {
  /** The step as it is after the update */
  step: Filter;
  notes: StepUpdateNote[];
  /** Settings carried over unchanged */
  kept: number;
}

type Conversion = { value: number } | { reset: string };

interface Rename {
  from: string;
  to: string;
  convert: (value: number) => Conversion;
}

const round = (value: number) => Math.round(value * 10000) / 10000;
const clampTo = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * A raw 16-bit sample value onto the 0-255 scale the templates take now.
 *
 * Filters run on the app's 16-bit pipeline, so the old raw numbers were
 * 16-bit samples. The templates convert 0-255 values as resize converts
 * 8-bit samples, a shift (x256) on limited range, which covers untagged YUV;
 * dividing by 256 therefore gives the old picture exactly there, and is
 * within 1/255 of it on full range (x257). The old sliders moved in steps
 * of 256, so their values land on whole numbers. 65535, the old "white",
 * is held to 255.
 */
const sixteenBit = (value: number): Conversion => ({ value: clampTo(round(value / 256), 0, 255) });

/** An offset added in the 16-bit scale, kept signed. */
const sixteenBitOffset = (value: number): Conversion => ({ value: round(value / 256) });

/**
 * A vsmasktools threshold, which takes 0-1 and was handed the 0-65535
 * number. A value up to 1 was read as the fraction it is, so x255 is exact.
 */
const normalisedLow = (value: number): Conversion => value <= 1
  ? { value: round(value * 255) }
  : { reset: `the old value ${value} was read as ${value} times white, which emptied the mask` };

/** As normalisedLow, for an upper threshold: anything from 1 up meant "no limit", which is 255. */
const normalisedHigh = (value: number): Conversion => ({ value: round(clampTo(value, 0, 1) * 255) });

const binarizeThreshold = (value: number): Conversion => value <= 1
  ? { value: round(value * 255) }
  : { reset: `the old value ${value} was read as ${value} times white, which turned the whole picture black` };

const edgeMask: Rename[] = [
  { from: 'lthr', to: 'low_threshold', convert: normalisedLow },
  { from: 'hthr', to: 'high_threshold', convert: normalisedHigh },
];

/**
 * Settings renamed because their scale changed, by template name. Old steps
 * name their template by its name (Filter.preset), and these renames came in
 * with the change of scale, so the old name alone says the value is on the
 * old scale.
 */
export const RENAMED_SETTINGS: Readonly<Record<string, readonly Rename[]>> = {
  'Levels': [
    { from: 'min_in', to: 'input_black', convert: sixteenBit },
    { from: 'max_in', to: 'input_white', convert: sixteenBit },
    { from: 'min_out', to: 'output_black', convert: sixteenBit },
    { from: 'max_out', to: 'output_white', convert: sixteenBit },
  ],
  'Clamp Values': [
    { from: 'min_value', to: 'lowest', convert: sixteenBit },
    { from: 'max_value', to: 'highest', convert: sixteenBit },
  ],
  'Convolution': [{ from: 'bias', to: 'offset', convert: sixteenBitOffset }],
  'Tweak': [{ from: 'bright', to: 'brightness', convert: sixteenBitOffset }],
  'Binarize Mask': [{ from: 'thr', to: 'threshold', convert: binarizeThreshold }],
  'Difference Mask': [{ from: 'thr', to: 'threshold', convert: binarizeThreshold }],
  'FDoG Edge Mask': edgeMask,
  'Farid Edge Mask': edgeMask,
  'FreyChen Edge Mask': edgeMask,
  'Prewitt Edge Mask': edgeMask,
  'Scharr Edge Mask': edgeMask,
  'Sobel Edge Mask': edgeMask,
  'Ridge Mask': edgeMask,
  'CLAHE': [{
    from: 'limit',
    to: 'contrast_limit',
    convert: () => ({ reset: 'the old limit was applied at the clip\'s 16-bit depth, where it has no equivalent on the 8-bit scale' }),
  }],
};

const normalizeCode = (code: string | undefined) => (code ?? '').replace(/\r\n?/g, '\n').trim();

/** JSON with sorted keys, so a declaration read back from a workflow compares equal. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .filter(key => (value as Record<string, unknown>)[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * How a custom step stands against its template: 'current', 'changed' when
 * the template's settings changed since the step took its copy (the step
 * card has no way to edit those, so the template moved), or 'code-differs'
 * when only the code differs, which an edit of the step's own also explains.
 */
export function templateStatus(step: Filter, template: FilterTemplate | undefined): 'current' | 'changed' | 'code-differs' {
  if (!template || step.filterType !== 'custom' || !step.preset) return 'current';
  if (step.variables && stable(step.variables) !== stable(template.variables ?? {})) return 'changed';
  if (!step.variables && template.variables && Object.keys(step.parameters ?? {}).some(name => !(name in template.variables!))) return 'changed';
  return normalizeCode(step.code) === normalizeCode(template.code) ? 'current' : 'code-differs';
}

const optionValue = (option: FilterVariableOption) => (typeof option === 'object' && option !== null ? option.value : option);

/** A carried value as the new declaration accepts it, or why it does not. */
function fit(value: FilterParameterValue, variable: FilterVariable): { value: FilterParameterValue; clamped?: boolean } | { invalid: string } {
  if (variable.type && typeof value !== variable.type) return { invalid: `it was a ${typeof value}, and the setting now takes a ${variable.type}` };
  if (variable.options?.length) {
    return variable.options.some(option => optionValue(option) === value)
      ? { value }
      : { invalid: `${String(value)} is no longer one of its choices` };
  }
  if (typeof value === 'number') {
    const min = typeof variable.min === 'number' ? variable.min : -Infinity;
    const max = typeof variable.max === 'number' ? variable.max : Infinity;
    const held = clampTo(value, min, max);
    return held === value ? { value } : { value: held, clamped: true };
  }
  return { value };
}

/**
 * The step brought up to its template: the template's code, category,
 * variables and editor, and the step's settings carried over as the notes
 * say. The step keeps its id, name, place, enabled state and everything else.
 */
export function planStepTemplateUpdate(step: Filter, template: FilterTemplate): StepUpdatePlan {
  const oldVariables = step.variables ?? {};
  const oldValue = (name: string): FilterParameterValue | undefined => step.parameters?.[name] ?? oldVariables[name]?.default;
  const newVariables = template.variables ?? {};
  const renames = (RENAMED_SETTINGS[template.name] ?? [])
    .filter(rename => !(rename.from in newVariables) && rename.to in newVariables);

  const parameters: Record<string, FilterParameterValue> = {};
  const notes: StepUpdateNote[] = [];
  const consumed = new Set<string>();
  let kept = 0;

  for (const [name, variable] of Object.entries(newVariables)) {
    const label = variable.label || name;
    const fallback = variable.default;
    const useDefault = (note?: Omit<StepUpdateNote, 'name' | 'label' | 'to'>) => {
      if (fallback !== undefined) parameters[name] = fallback;
      if (note) notes.push({ name, label, to: fallback, ...note });
    };

    const rename = renames.find(candidate => candidate.to === name);
    const renamedFrom = rename ? oldValue(rename.from) : undefined;
    if (rename && renamedFrom !== undefined) {
      consumed.add(rename.from);
      const conversion = typeof renamedFrom === 'number'
        ? rename.convert(renamedFrom)
        : { reset: `the old value ${String(renamedFrom)} is not a number` };
      if ('reset' in conversion) {
        useDefault({ kind: 'reset', from: renamedFrom, reason: conversion.reset });
        continue;
      }
      const fitted = fit(conversion.value, variable);
      if ('invalid' in fitted) {
        useDefault({ kind: 'reset', from: renamedFrom, reason: fitted.invalid });
      } else {
        parameters[name] = fitted.value;
        // 0 is 0 on either scale; nothing to tell.
        if (fitted.value === renamedFrom) kept++;
        else notes.push({ name, label, kind: 'converted', from: renamedFrom, to: fitted.value, reason: `was ${rename.from} on the old scale` });
      }
      continue;
    }

    const previous = name in oldVariables || step.parameters?.[name] !== undefined ? oldValue(name) : undefined;
    consumed.add(name);
    if (previous === undefined) {
      // A step from before steps kept their declarations knows no settings,
      // so to it every one is new; only a step that listed its own says so.
      const added = !(name in oldVariables) && step.variables !== undefined;
      useDefault(added ? { kind: 'added' } : undefined);
      continue;
    }

    const oldDefault = oldVariables[name]?.default;
    if (oldDefault !== undefined && previous === oldDefault && fallback !== undefined && fallback !== oldDefault) {
      useDefault({ kind: 'new-default', from: previous });
      continue;
    }

    const fitted = fit(previous, variable);
    if ('invalid' in fitted) {
      useDefault({ kind: 'invalid', from: previous, reason: fitted.invalid });
    } else if (fitted.clamped) {
      parameters[name] = fitted.value;
      notes.push({ name, label, kind: 'clamped', from: previous, to: fitted.value });
    } else {
      parameters[name] = fitted.value;
      kept++;
    }
  }

  const dropped = new Set([...Object.keys(oldVariables), ...Object.keys(step.parameters ?? {})]);
  for (const name of dropped) {
    if (consumed.has(name) || name in newVariables) continue;
    notes.push({ name, label: oldVariables[name]?.label || name, kind: 'dropped', from: oldValue(name) });
  }

  return {
    step: {
      ...step,
      code: template.code,
      category: template.category,
      variables: template.variables,
      editor: template.editor,
      parameters: Object.keys(parameters).length > 0 ? parameters : undefined,
    },
    notes,
    kept,
  };
}

const show = (value: FilterParameterValue | undefined) => (value === undefined ? 'unset' : typeof value === 'string' ? `"${value}"` : String(value));

/** One line per note, for the confirmation. */
export function describeNote(note: StepUpdateNote): string {
  switch (note.kind) {
    case 'converted': return `${note.label}: ${show(note.from)} → ${show(note.to)} (converted to the new 0-255 scale)`;
    case 'reset': return `${note.label}: reset to ${show(note.to)}; ${note.reason}`;
    case 'new-default': return `${note.label}: ${show(note.from)} → ${show(note.to)} (the template's new default)`;
    case 'clamped': return `${note.label}: ${show(note.from)} → ${show(note.to)} (held to its new range)`;
    case 'invalid': return `${note.label}: reset to ${show(note.to)}; ${note.reason}`;
    case 'added': return `${note.label}: new setting, ${show(note.to)}`;
    case 'dropped': return `${note.label}: no longer a setting (was ${show(note.from)})`;
  }
}
