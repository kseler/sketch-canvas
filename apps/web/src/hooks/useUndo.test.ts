// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createStrokeUndo } from '../lib/undo';
import type { Stroke } from '../types';
import { useUndo } from './useUndo';

afterEach(cleanup);

const stroke = (id: string): Stroke => ({ id, color: '#111111', width: 4, points: [0, 0, 1, 1] });
function setup() {
  const arr = new Y.Doc().getArray<Stroke>('strokes');
  return { arr, manager: createStrokeUndo(arr) };
}
const press = (init: KeyboardEventInit) => {
  const event = new KeyboardEvent('keydown', { cancelable: true, ...init });
  window.dispatchEvent(event);
  return event;
};

describe('useUndo', () => {
  it('reports nothing to undo or redo for a null manager', () => {
    const { result } = renderHook(() => useUndo(null, true));
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(false);
    expect(() => act(() => { result.current.undo(); result.current.redo(); })).not.toThrow();
  });

  it('canUndo and canRedo follow the stacks', () => {
    const { arr, manager } = setup();
    const { result } = renderHook(() => useUndo(manager, true));
    expect(result.current.canUndo).toBe(false);
    act(() => arr.push([stroke('a')]));
    expect(result.current.canUndo).toBe(true);
    expect(result.current.canRedo).toBe(false);
    act(() => result.current.undo());
    expect(arr.length).toBe(0);
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(true);
    act(() => result.current.redo());
    expect(arr.length).toBe(1);
    expect(result.current.canUndo).toBe(true);
    expect(result.current.canRedo).toBe(false);
  });

  it('Ctrl+Z undoes and Ctrl+Shift+Z redoes when enabled', () => {
    const { arr, manager } = setup();
    renderHook(() => useUndo(manager, true));
    act(() => arr.push([stroke('a')]));
    let event!: KeyboardEvent;
    act(() => { event = press({ key: 'z', ctrlKey: true }); });
    expect(arr.length).toBe(0);
    expect(event.defaultPrevented).toBe(true);
    act(() => { press({ key: 'z', ctrlKey: true, shiftKey: true }); });
    expect(arr.length).toBe(1);
  });

  it('does nothing on the shortcut when disabled', () => {
    const { arr, manager } = setup();
    renderHook(() => useUndo(manager, false));
    act(() => arr.push([stroke('a')]));
    let event!: KeyboardEvent;
    act(() => { event = press({ key: 'z', ctrlKey: true }); });
    expect(arr.length).toBe(1);
    expect(event.defaultPrevented).toBe(false);
  });

  it('stops listening after unmount', () => {
    const { arr, manager } = setup();
    const { unmount } = renderHook(() => useUndo(manager, true));
    act(() => arr.push([stroke('a')]));
    unmount();
    press({ key: 'z', ctrlKey: true });
    expect(arr.length).toBe(1);
  });
});
