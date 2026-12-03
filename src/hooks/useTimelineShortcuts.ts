// src/hooks/useTimelineShortcuts.ts - The editing keys, while the window is showing a timeline.

import { useEffect, useRef } from 'react';

export type TimelineKeyAction =
  | 'split'
  | 'lift'
  | 'ripple-delete'
  | 'trim-in'
  | 'trim-out'
  | 'play'
  | 'pause'
  | 'back'
  | 'previous-cut'
  | 'next-cut'
  | 'deselect'
  | 'zoom-fit'
  | 'snap';

/**
 * Which edit a key press asks for, or null. Kept apart from the listener so
 * the bindings can be read, and tested, in one place. They are DaVinci
 * Resolve's defaults (Edit page, Windows and Linux), so hands that know
 * Resolve already know these:
 *
 *   Ctrl+B, Ctrl+\        split at the playhead (Razor, Split Clip)
 *   Backspace             remove the selected clip, leaving a gap (Delete Selected)
 *   Delete, Shift+Backspace  remove it and close the gap (Ripple Delete)
 *   Shift+[, Shift+]      trim the clip under the playhead to start, or end, here
 *   J, K, L               back a second, stop, play (Resolve's J plays in
 *                         reverse; the preview only plays forward)
 *   Up, Down              the previous and the next cut
 *   Shift+Z               fit the whole edit in view
 *   N                     snapping on or off
 *   Ctrl+Shift+A          deselect
 *
 * Space, the arrows (Shift for a second), Home and End are the scrubber's,
 * and work the same on a timeline. Undo and redo go through
 * useUndoRedoShortcuts. I and O are left free: Resolve marks in and out with
 * them, and an edit here has no in and out to mark.
 */
export function timelineKeyAction(event: {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): TimelineKeyAction | null {
  if (event.altKey) return null;
  const command = event.ctrlKey || event.metaKey;
  const shift = event.shiftKey;
  if (command) {
    if (!shift && (event.code === 'KeyB' || event.code === 'Backslash')) return 'split';
    if (shift && event.code === 'KeyA') return 'deselect';
    return null;
  }

  if (event.code === 'Backspace') return shift ? 'ripple-delete' : 'lift';
  if (event.code === 'Delete') return 'ripple-delete';
  if (shift) {
    switch (event.code) {
      case 'BracketLeft': return 'trim-in';
      case 'BracketRight': return 'trim-out';
      case 'KeyZ': return 'zoom-fit';
      default: return null;
    }
  }
  switch (event.code) {
    case 'KeyJ': return 'back';
    case 'KeyK': return 'pause';
    case 'KeyL': return 'play';
    case 'KeyN': return 'snap';
    case 'ArrowUp': return 'previous-cut';
    case 'ArrowDown': return 'next-cut';
    default: return null;
  }
}

/**
 * Listens for the editing keys while `active`, all of them or `only` some. Like the scrubber's, the
 * listener leaves alone a key a control has already taken (defaultPrevented)
 * and anything typed into a field.
 */
export function useTimelineShortcuts(
  active: boolean,
  onAction: (action: TimelineKeyAction) => void,
  /** The actions this listener answers; the rest are left to another. */
  only?: readonly TimelineKeyAction[],
): void {
  const handler = useRef(onAction);
  handler.current = onAction;
  const answers = useRef(only);
  answers.current = only;

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (target?.isContentEditable || target?.closest?.('.cm-editor')) return;
      // A dialog is in front: its keys are its own.
      if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;

      const action = timelineKeyAction(event);
      if (!action || (answers.current && !answers.current.includes(action))) return;
      event.preventDefault();
      handler.current(action);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active]);
}
