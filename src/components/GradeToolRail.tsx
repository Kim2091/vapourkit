// src/components/GradeToolRail.tsx — the grading tools: the pickers, their
// keys, and the options bar under the picture.
//
// The pickers had a rail of their own beside the picture, four 14px glyphs
// that only the hint bar explained. They are labelled buttons in the grade
// dock now (Black, Grey, White), beside Auto balance and the colour match,
// because balancing is one job and those are its tools. What stays here is
// what every surface shares: the list of tools, their keys (K, W, N, and V to
// put one away), and the hint bar, which says what an armed picker wants.
//
// A *modal tool* changes what a click on the picture does: it is exclusive and
// it is armed. Compare is the picture's default, the split divider's drag,
// and it is what is armed when no picker is.

import { memo, useEffect } from 'react';
import { MousePointer2, Pipette, Contrast } from 'lucide-react';
import type { PickMode } from './ColorGradeOverlay';

export interface ToolRailControls {
  pickMode: PickMode;
  onPickModeChange: (mode: PickMode) => void;
  /** False when the picture on screen is not the one entering this grade. */
  canPick: boolean;
}

interface ToolSpec {
  /** null is the compare tool: no picker armed, the divider takes the drag. */
  mode: PickMode;
  key: string;
  label: string;
  /** What the hint bar says while this one is armed. */
  hint: string;
  Icon: typeof Pipette;
}

/* B is taken — it is held for Before — so the pickers get K, W and N. Giving
   the black picker the obvious B would have shadowed the compare shortcut that
   every grade uses far more often. */
export const GRADE_TOOLS: ToolSpec[] = [
  {
    mode: null,
    key: 'v',
    label: 'Compare',
    hint: 'Drag the divider to move the split. Press K, W or N to sample from the picture.',
    Icon: MousePointer2,
  },
  {
    mode: 'black',
    key: 'k',
    label: 'Black point',
    hint: 'Click something that should be black. Lift solves per channel — level and colour cast together.',
    Icon: Pipette,
  },
  {
    mode: 'white',
    key: 'w',
    label: 'White point',
    hint: 'Click something that should be white. Gain solves per channel; temperature and tint stay as you set them.',
    Icon: Pipette,
  },
  {
    mode: 'neutral',
    key: 'n',
    label: 'Neutral',
    hint: 'Click something that should be grey. Temperature and tint solve to take the cast out.',
    Icon: Contrast,
  },
];

const UNAVAILABLE = 'Step to the picture entering this grade to sample from it.';

/**
 * Keyboard for the rail, bound to the window.
 *
 * The picture has focus while a grade is being worked, and reaching for a tool
 * should not need a click first — same reasoning as the step rail's number
 * keys, and the same guard against stealing a keystroke from a text field.
 */
export function useToolShortcuts(tools: ToolRailControls | null): void {
  const { pickMode, onPickModeChange, canPick } = tools ?? {};
  useEffect(() => {
    if (!onPickModeChange) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (
        target.isContentEditable ||
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
      )) return;

      if (event.key === 'Escape' && pickMode !== null) {
        event.preventDefault();
        onPickModeChange(null);
        return;
      }

      const tool = GRADE_TOOLS.find(item => item.key === event.key.toLowerCase());
      if (!tool) return;
      if (tool.mode !== null && !canPick) return;
      event.preventDefault();
      onPickModeChange(tool.mode);
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pickMode, onPickModeChange, canPick]);
}

/**
 * Floating eyedropper HUD pill at the bottom of the preview stage.
 *
 * Appears ONLY while a picker is armed (K, W, N) so idle grading reclaims 100%
 * of the vertical height for the video frame with zero layout shift.
 */
export const GradeToolHint = memo<{ tools: ToolRailControls }>(({ tools }) => {
  if (tools.pickMode === null) return null;
  const tool = GRADE_TOOLS.find(item => item.mode === tools.pickMode) ?? GRADE_TOOLS[0];
  const blocked = !tools.canPick;
  const Icon = tool.Icon;

  return (
    <div
      role="status"
      className="absolute bottom-3 left-1/2 -translate-x-1/2 z-30 max-w-[calc(100%-24px)] px-3 py-1.5 rounded-full border border-accent-500/60 bg-ink-950/92 backdrop-blur-sm shadow-xl flex items-center gap-2 text-[11px] text-ink-200"
    >
      <Icon className="w-3.5 h-3.5 flex-shrink-0 text-accent-300" />
      <span className="truncate">
        <b className="font-semibold text-accent-300">{tool.label}</b>
        {' — '}
        {blocked ? UNAVAILABLE : tool.hint}
      </span>
      <button
        type="button"
        onClick={() => tools.onPickModeChange(null)}
        className="ml-1 flex-shrink-0 px-2 py-0.5 rounded-full bg-ink-850 hover:bg-ink-800 border border-ink-750 font-mono text-[10px] text-ink-300 hover:text-ink-100 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent-500"
      >
        Esc · Done
      </button>
    </div>
  );
});
