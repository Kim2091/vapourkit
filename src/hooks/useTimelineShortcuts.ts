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
  | 'next-cut';

/**
 * Which edit a key press asks for, or null. Kept apart from the listener so
 * the bindings can be read, and tested, in one place:
 *
 *   S, Ctrl+K        split at the playhead
 *   Delete           remove the selected clip, leaving a gap
 *   Shift+Delete     remove it and close the gap (Backspace does the same as Delete)
 *   I, O             trim the clip under the playhead to start, or end, here
 *   J, K, L          back a second, pause, play
 *   Up, Down         the previous and the next cut
 *
 * Space, the arrows, Home and End are the scrubber's, and work the same on a
 * timeline. Undo and redo go through useUndoRedoShortcuts.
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
  if (command) return event.code === 'KeyK' && !event.shiftKey ? 'split' : null;

  if (event.code === 'Delete' || event.code === 'Backspace') return event.shiftKey ? 'ripple-delete' : 'lift';
  if (event.shiftKey) return null;
  switch (event.code) {
    case 'KeyS': return 'split';
    case 'KeyI': return 'trim-in';
    case 'KeyO': return 'trim-out';
    case 'KeyJ': return 'back';
    case 'KeyK': return 'pause';
    case 'KeyL': return 'play';
    case 'ArrowUp': return 'previous-cut';
    case 'ArrowDown': return 'next-cut';
    default: return null;
  }
}

/**
 * Listens for the editing keys while `active`. Like the scrubber's, the
 * listener leaves alone a key a control has already taken (defaultPrevented)
 * and anything typed into a field.
 */
export function useTimelineShortcuts(active: boolean, onAction: (action: TimelineKeyAction) => void): void {
  const handler = useRef(onAction);
  handler.current = onAction;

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
      if (!action) return;
      event.preventDefault();
      handler.current(action);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active]);
}
