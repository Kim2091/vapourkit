// src/components/ClipWorkflowSwitch.tsx — scope pill & sub-banner welded directly
// onto the Filters section so selection -> scope is unmistakable.

import { memo } from 'react';

export interface WorkflowScopeInfo {
  /** The selected clip's 1-based number, or null when editing Default. */
  clipNumber: number | null;
  /** The selected clip has a custom workflow overriding Default. */
  custom: boolean;
  /** Total video clips currently on the timeline. */
  totalClips: number;
  /** How many clips have their own custom workflow. */
  customClips: number;
  disabled: boolean;
  /** Deselect clip, returning to the Default workflow. */
  onEditWhole: () => void;
  /** Drop the selected clip's custom workflow so it inherits Default again. */
  onReset: () => void;
}

const LINK = 'text-[11px] text-ink-400 hover:text-ink-100 underline underline-offset-2 decoration-ink-600 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500 rounded whitespace-nowrap';

/** Compact scope badge rendered inside the FILTERS section header. */
export const WorkflowScopePill = memo<{ scope: WorkflowScopeInfo }>(({ scope }) => {
  const { clipNumber, custom, totalClips, customClips } = scope;
  const defaultClips = Math.max(0, totalClips - customClips);

  if (clipNumber !== null && custom) {
    return (
      <span className="px-1.5 py-[1px] rounded bg-accent-500 text-accent-ink text-[10px] font-bold leading-tight whitespace-nowrap">
        Custom
      </span>
    );
  }
  if (clipNumber !== null) {
    return (
      <span className="px-1.5 py-[1px] rounded bg-ink-850 border border-dashed border-accent-500/80 text-accent-300 text-[10px] font-medium leading-tight whitespace-nowrap">
        Using Default
      </span>
    );
  }
  const label = totalClips > 1 ? `Default · ${defaultClips}/${totalClips}` : 'Default';
  return (
    <span className="px-1.5 py-[1px] rounded bg-ink-800 border border-ink-700 text-ink-300 text-[10px] font-medium leading-tight whitespace-nowrap">
      {label}
    </span>
  );
});

WorkflowScopePill.displayName = 'WorkflowScopePill';

/** Contextual scope note + Reset / Edit Default actions, welded directly under the FILTERS header. */
export const ClipWorkflowSwitch = memo<WorkflowScopeInfo>(({
  clipNumber, custom, totalClips, customClips, disabled, onEditWhole, onReset,
}) => {
  const isClip = clipNumber !== null;
  const defaultClips = Math.max(0, totalClips - customClips);

  let note: string;
  if (!isClip) {
    if (totalClips <= 1) {
      note = 'Applies to whole video · Split on timeline for per-clip chains.';
    } else if (defaultClips === 0) {
      note = 'Unused — every clip has a custom chain. Click a clip to edit it.';
    } else if (customClips > 0) {
      note = `Applies to ${defaultClips} of ${totalClips} clips (${customClips} custom). Click a clip to edit it alone.`;
    } else {
      note = `Applies to all ${totalClips} clips. Click a clip on the timeline to customize it alone.`;
    }
  } else if (custom) {
    note = `Overrides Default for Clip ${clipNumber} only.`;
  } else {
    note = `First change makes a Custom chain for Clip ${clipNumber}.`;
  }

  const barTone = isClip && custom
    ? 'bg-accent-500/[0.06] border-accent-500/25 text-accent-300'
    : isClip
      ? 'bg-accent-500/[0.07] border-ink-800 text-ink-300'
      : 'bg-ink-900/70 border-ink-800 text-ink-500';

  return (
    <div className={`flex items-center justify-between gap-2 px-3 py-1.5 border-b text-[11px] leading-snug ${barTone}`}>
      <span className="min-w-0">{note}</span>
      {isClip && (
        <span className="flex items-center gap-2.5 flex-shrink-0">
          {custom && (
            <button
              type="button"
              className={`${LINK} !text-ink-300 hover:!text-ink-100`}
              disabled={disabled}
              onClick={onReset}
              title={`Drop Clip ${clipNumber}'s custom steps so it uses the Default workflow again`}
            >
              Reset
            </button>
          )}
          <button
            type="button"
            className={LINK}
            disabled={disabled}
            onClick={onEditWhole}
            title="Deselect the clip and edit the Default workflow"
          >
            {custom ? 'Default' : 'Edit Default'}
          </button>
        </span>
      )}
    </div>
  );
});

ClipWorkflowSwitch.displayName = 'ClipWorkflowSwitch';
