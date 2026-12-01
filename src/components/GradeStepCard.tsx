// src/components/GradeStepCard.tsx — a Color Grade step, as its card in Filters.
//
// The card used to be a button and then all 23 of the grade's numbers in a
// grid, lift_r to brightness. Nobody grades by typing gamma_b, and the grid
// pushed every step below it off the screen. What the card has to answer is
// smaller: does this step match colours, and to what; what has the grade
// changed; and how do I get in. The numbers are still one click away, because
// a .vkfilter is meant to stay hand-editable.

import { memo } from 'react';
import { Palette, SlidersHorizontal } from 'lucide-react';
import type { ColorGradeFilterEditor, Filter } from '../electron.d';
import { gradeFromParameters, gradeSummary } from '../utils/colorGrade';
import { StageSourceCard } from './StageSourceCard';

/** The template variables the grade's colour match reads (Color Grade.vkfilter). */
export const MATCH_VARIABLES = {
  enabled: 'match_colours',
  source: 'match_source_id',
  detail: 'match_detail',
} as const;

interface GradeStepCardProps {
  filter: Filter;
  editor: ColorGradeFilterEditor;
  /** The step's declared variables, its own or its template's. */
  variables: Filter['variables'];
  /** The whole chain, for choosing what to match against. */
  steps: Filter[];
  disabled: boolean;
  /** The step's grade is open in the dock. */
  isOpen: boolean;
  canOpen: boolean;
  showValues: boolean;
  onOpen: () => void;
  onToggleValues: () => void;
  onSetParameter: (name: string, value: string | number | boolean) => void;
}

export const GradeStepCard = memo<GradeStepCardProps>(({
  filter, editor, variables, steps, disabled, isOpen, canOpen, showValues, onOpen, onToggleValues, onSetParameter,
}) => {
  // A step made from a template older than matching has no such variable,
  // and the card does not offer what the step's code cannot do.
  const canMatch = MATCH_VARIABLES.enabled in (variables ?? {});
  const matching = filter.parameters?.[MATCH_VARIABLES.enabled] === true;
  const detail = filter.parameters?.[MATCH_VARIABLES.detail];
  const changes = gradeSummary(gradeFromParameters(editor, filter.parameters));

  return (
    <div className="flex flex-col gap-2">
      {canMatch && (
        <div className="flex flex-col gap-1.5">
          <label className="flex items-center gap-2 text-[11.5px] text-ink-300 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={matching}
              disabled={disabled}
              onChange={event => onSetParameter(MATCH_VARIABLES.enabled, event.target.checked)}
              className="accent-accent-500"
            />
            Match colours before grading
          </label>
          {matching && (
            <>
              <StageSourceCard
                filter={filter}
                filters={steps}
                variable={MATCH_VARIABLES.source}
                label="Match colours to"
                disabled={disabled}
                onChoose={source => onSetParameter(MATCH_VARIABLES.source, source)}
              />
              <label
                className="flex items-center gap-2 text-[11px] text-ink-400"
                title="Wavelets. Higher matches the overall colour, lower matches more locally."
              >
                <span className="w-12 flex-shrink-0">Detail</span>
                <input
                  type="range"
                  min={1}
                  max={10}
                  step={1}
                  value={typeof detail === 'number' ? detail : 4}
                  disabled={disabled}
                  onChange={event => onSetParameter(MATCH_VARIABLES.detail, Number(event.target.value))}
                  className="flex-1 accent-accent-500"
                />
                <span className="w-5 text-right tabular-nums text-ink-300">{typeof detail === 'number' ? detail : 4}</span>
              </label>
            </>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-1" aria-label="What this grade changes">
        {changes.length === 0 ? (
          <span className="text-[11px] text-ink-500">No adjustments yet</span>
        ) : changes.map(change => (
          <span key={change} className="rounded bg-ink-800 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-ink-300">
            {change}
          </span>
        ))}
      </div>

      <div className="flex gap-1.5">
        {canOpen && (
          <button
            type="button"
            onClick={onOpen}
            disabled={disabled}
            className={`flex-1 h-7 px-2 rounded inline-flex items-center justify-center gap-1.5 text-[11.5px] font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 ${
              isOpen
                ? 'bg-accent-500 text-accent-ink border border-accent-500'
                : 'bg-accent-500/10 border border-accent-500/40 text-accent-300 hover:bg-accent-500/20 hover:border-accent-500/60'
            }`}
          >
            <Palette className="w-3.5 h-3.5" />
            {isOpen ? 'Grading' : 'Open grade'}
          </button>
        )}
        <button
          type="button"
          onClick={onToggleValues}
          aria-pressed={showValues}
          title="Show the grade's numbers, description and code"
          className={`h-7 px-2.5 rounded inline-flex items-center gap-1.5 text-[11.5px] border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 ${
            showValues
              ? 'border-ink-600 bg-ink-800 text-ink-200'
              : 'border-ink-750 bg-ink-850 text-ink-400 hover:text-ink-200'
          }`}
        >
          <SlidersHorizontal className="w-3.5 h-3.5" />
          Edit values
        </button>
      </div>
    </div>
  );
});

GradeStepCard.displayName = 'GradeStepCard';
