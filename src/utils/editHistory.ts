// src/utils/editHistory.ts - Undo and redo for a value that is replaced whole on every edit.

/** A value (present) with the states before it (past, oldest first) and after it (future, nearest first). */
export interface EditHistory<T> {
  past: T[];
  present: T;
  future: T[];
}

/** How many states undo can go back. */
export const MAX_EDIT_HISTORY = 100;

/** present, with nothing to undo or redo. */
export function startEdits<T>(present: T): EditHistory<T> {
  return { past: [], present, future: [] };
}

/**
 * next as a new undoable step. Operations return the value they were given
 * when they change nothing, so the same value records nothing.
 */
export function recordEdit<T>(history: EditHistory<T>, next: T): EditHistory<T> {
  if (next === history.present) return history;
  const past = [...history.past, history.present];
  return {
    past: past.length > MAX_EDIT_HISTORY ? past.slice(past.length - MAX_EDIT_HISTORY) : past,
    present: next,
    future: [],
  };
}

/** One step back, or history itself when there is none. */
export function undoEdit<T>(history: EditHistory<T>): EditHistory<T> {
  if (history.past.length === 0) return history;
  return {
    past: history.past.slice(0, -1),
    present: history.past[history.past.length - 1],
    future: [history.present, ...history.future],
  };
}

/** One step forward again, or history itself when there is none. */
export function redoEdit<T>(history: EditHistory<T>): EditHistory<T> {
  if (history.future.length === 0) return history;
  return {
    past: [...history.past, history.present],
    present: history.future[0],
    future: history.future.slice(1),
  };
}
