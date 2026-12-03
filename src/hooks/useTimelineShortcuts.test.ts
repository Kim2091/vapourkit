import { describe, expect, it } from 'vitest';
import { timelineKeyAction } from './useTimelineShortcuts';

const press = (code: string, mods: { ctrl?: boolean; shift?: boolean; alt?: boolean; meta?: boolean } = {}) =>
  timelineKeyAction({
    key: '',
    code,
    ctrlKey: Boolean(mods.ctrl),
    metaKey: Boolean(mods.meta),
    altKey: Boolean(mods.alt),
    shiftKey: Boolean(mods.shift),
  });

describe('timelineKeyAction (DaVinci Resolve defaults)', () => {
  it('splits on Ctrl+B and Ctrl+\\, and Cmd on a Mac', () => {
    expect(press('KeyB', { ctrl: true })).toBe('split');
    expect(press('Backslash', { ctrl: true })).toBe('split');
    expect(press('KeyB', { meta: true })).toBe('split');
    expect(press('KeyB')).toBeNull();
  });

  it('lifts on Backspace and ripple-deletes on Delete or Shift+Backspace', () => {
    expect(press('Backspace')).toBe('lift');
    expect(press('Backspace', { shift: true })).toBe('ripple-delete');
    expect(press('Delete')).toBe('ripple-delete');
    expect(press('Delete', { shift: true })).toBe('ripple-delete');
  });

  it('trims to the playhead on Shift+[ and Shift+]', () => {
    expect(press('BracketLeft', { shift: true })).toBe('trim-in');
    expect(press('BracketRight', { shift: true })).toBe('trim-out');
    expect(press('BracketLeft')).toBeNull();
  });

  it('leaves I and O free, and the old S split gone', () => {
    expect(press('KeyI')).toBeNull();
    expect(press('KeyO')).toBeNull();
    expect(press('KeyS')).toBeNull();
    expect(press('KeyK', { ctrl: true })).toBeNull();
  });

  it('plays and stops on J, K, L and moves between cuts on Up and Down', () => {
    expect(press('KeyJ')).toBe('back');
    expect(press('KeyK')).toBe('pause');
    expect(press('KeyL')).toBe('play');
    expect(press('ArrowUp')).toBe('previous-cut');
    expect(press('ArrowDown')).toBe('next-cut');
  });

  it('fits on Shift+Z, snaps on N, deselects on Ctrl+Shift+A', () => {
    expect(press('KeyZ', { shift: true })).toBe('zoom-fit');
    expect(press('KeyN')).toBe('snap');
    expect(press('KeyA', { ctrl: true, shift: true })).toBe('deselect');
  });

  it('leaves Ctrl+Z, Ctrl+Shift+Z and anything with Alt alone', () => {
    expect(press('KeyZ', { ctrl: true })).toBeNull();
    expect(press('KeyZ', { ctrl: true, shift: true })).toBeNull();
    expect(press('KeyB', { ctrl: true, alt: true })).toBeNull();
  });
});
