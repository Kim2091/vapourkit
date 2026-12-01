// src/components/ClipWorkflowSwitch.tsx — which workflow the Filters column is editing.
//
// With the track editor open and a clip selected, the column can mean two
// things: the workflow every clip uses, or the selected clip's own. This bar
// says which, and switches. Making a clip's own starts from a copy of the
// whole video's, because the usual change is one step more or one setting
// different, not a chain from nothing.

import { memo } from 'react';

interface ClipWorkflowSwitchProps {
  clipNumber: number;
  custom: boolean;
  disabled: boolean;
  onUseWhole: () => void;
  onMakeCustom: () => void;
}

const OPTION = 'flex-1 h-6 px-2 rounded text-[11.5px] font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500';

export const ClipWorkflowSwitch = memo<ClipWorkflowSwitchProps>(({ clipNumber, custom, disabled, onUseWhole, onMakeCustom }) => (
  <div className="flex flex-col gap-1.5 px-3 py-2 border-b border-ink-800 bg-ink-900">
    <div className="flex items-baseline gap-2">
      <span className="font-display text-[10px] font-semibold uppercase tracking-[0.12em] text-ink-500">Workflow for</span>
      <span className="text-[11.5px] text-accent-300">Clip {clipNumber}</span>
    </div>
    <div className="flex gap-1 p-0.5 rounded-md border border-ink-750 bg-ink-950" role="radiogroup" aria-label={`Workflow for clip ${clipNumber}`}>
      <button
        type="button"
        role="radio"
        aria-checked={!custom}
        disabled={disabled}
        onClick={() => { if (custom) onUseWhole(); }}
        className={`${OPTION} ${!custom ? 'bg-ink-800 text-ink-100' : 'text-ink-400 hover:text-ink-200'}`}
        title="This clip runs the workflow every clip uses"
      >
        Same as whole video
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={custom}
        disabled={disabled}
        onClick={() => { if (!custom) onMakeCustom(); }}
        className={`${OPTION} ${custom ? 'bg-accent-500/20 text-accent-200' : 'text-ink-400 hover:text-ink-200'}`}
        title="Give this clip its own workflow, starting from a copy of the whole video's"
      >
        Custom for this clip
      </button>
    </div>
  </div>
));

ClipWorkflowSwitch.displayName = 'ClipWorkflowSwitch';
