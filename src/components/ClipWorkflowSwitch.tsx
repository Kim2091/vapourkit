// src/components/ClipWorkflowSwitch.tsx — what the Filters column is editing.
//
// With the track editor open, the selection is the scope. A selected clip's
// steps are edited as that clip's: until it has a workflow of its own it
// shows the whole video's, and the first change is made on its own copy, so
// the other clips never see it. With nothing selected, the column edits the
// whole video's workflow, which every clip without its own runs. This bar
// says which, and gets back to the whole video.

import { memo } from 'react';

interface ClipWorkflowSwitchProps {
  /** The selected clip's number, or null when nothing is selected. */
  clipNumber: number | null;
  /** The selected clip has a workflow of its own. */
  custom: boolean;
  /** How many clips have their own workflow. */
  customClips: number;
  disabled: boolean;
  /** Deselect, so the column edits the whole video's workflow. */
  onEditWhole: () => void;
  /** Drop the selected clip's own workflow; it runs the whole video's again. */
  onReset: () => void;
}

const LINK = 'text-[11px] text-ink-400 hover:text-ink-100 underline underline-offset-2 decoration-ink-600 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 rounded';

export const ClipWorkflowSwitch = memo<ClipWorkflowSwitchProps>(({ clipNumber, custom, customClips, disabled, onEditWhole, onReset }) => {
  const clip = clipNumber !== null;
  const note = !clip
    ? (customClips > 0
      ? `Every clip except the ${customClips === 1 ? 'one' : customClips} with ${customClips === 1 ? 'its' : 'their'} own steps. Select a clip to change it alone.`
      : 'Every clip. Select a clip on the timeline to change it alone.')
    : custom
      ? 'Its own steps. Changes here affect only this clip.'
      : 'Running the whole video\'s steps. Your first change here gives it its own copy.';
  return (
    <div className="flex flex-col gap-1 px-3 py-2 border-b border-ink-800 bg-ink-900">
      <div className="flex items-baseline gap-2">
        <span className="font-display text-[10px] font-semibold uppercase tracking-[0.12em] text-ink-500">Editing</span>
        <span className={`text-[11.5px] ${clip ? 'text-accent-300' : 'text-ink-200'}`}>
          {clip ? `Clip ${clipNumber}` : 'Whole video'}
        </span>
        {clip && custom && (
          <span className="text-[9.5px] text-[#e0a458]">own workflow</span>
        )}
        <span className="flex-1" />
        {clip && custom && (
          <button
            type="button"
            className={LINK}
            disabled={disabled}
            onClick={onReset}
            title={`Drop Clip ${clipNumber}'s own steps; it runs the whole video's again`}
          >
            Reset
          </button>
        )}
        {clip && (
          <button
            type="button"
            className={LINK}
            disabled={disabled}
            onClick={onEditWhole}
            title="Deselect the clip and edit the steps every clip shares"
          >
            Whole video
          </button>
        )}
      </div>
      <p className="text-[11px] leading-snug text-ink-500">{note}</p>
    </div>
  );
});

ClipWorkflowSwitch.displayName = 'ClipWorkflowSwitch';
