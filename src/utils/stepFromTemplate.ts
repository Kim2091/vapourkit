// src/utils/stepFromTemplate.ts — what a step takes from its .vkfilter template.
//
// Shared by the filter panel (adding a step from the picker) and the Grade
// button (adding a Color Grade without the picker), so both make the same step.

import type { Filter, FilterTemplate } from '../electron.d';

/** Every declared variable's default, or undefined when there are none. */
export function defaultsForVariables(template: FilterTemplate | undefined): NonNullable<Filter['parameters']> | undefined {
  if (!template?.variables) return undefined;

  const parameters = Object.entries(template.variables).reduce<NonNullable<Filter['parameters']>>((values, [name, variable]) => {
    if (variable.default !== undefined) values[name] = variable.default;
    return values;
  }, {});

  return Object.keys(parameters).length > 0 ? parameters : undefined;
}

/** What a step takes from its template: the code, category, variable defaults, variables and editor. */
export function fromTemplate(template: FilterTemplate | undefined): Pick<Filter, 'code' | 'category' | 'parameters' | 'variables' | 'editor'> {
  return {
    code: template?.code || '',
    category: template?.category,
    parameters: defaultsForVariables(template),
    variables: template?.variables,
    editor: template?.editor,
  };
}

/**
 * A step ready for its visual editor. Older saved steps did not keep their
 * template's editor metadata, so it is filled in on open, and the values
 * edited from then on survive workflows and the queue.
 */
export function prepareForEditor(filter: Filter, template: FilterTemplate | undefined): Filter | null {
  const editor = filter.editor ?? template?.editor;
  if (!editor) return null;
  const parameters = { ...defaultsForVariables(template), ...filter.parameters };
  return {
    ...filter,
    editor,
    variables: filter.variables ?? template?.variables,
    parameters: Object.keys(parameters).length > 0 ? parameters : undefined,
  };
}
