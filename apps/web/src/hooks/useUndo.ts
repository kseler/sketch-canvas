import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type * as Y from 'yjs';
import { undoKey } from '../lib/undo';

export type UndoState = { canUndo: boolean; canRedo: boolean; undo: () => void; redo: () => void };

// Whether there is something to undo or redo in this room, and the keyboard shortcuts for it.
// `enabled`: false while the canvas is covered (the result panel), so the keys don't change a drawing
// nobody can see.
export function useUndo(manager: Y.UndoManager | null, enabled: boolean): UndoState {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!manager) return () => {};
      const events = ['stack-item-added', 'stack-item-popped', 'stack-cleared'] as const;
      events.forEach((name) => manager.on(name, onChange));
      return () => events.forEach((name) => manager.off(name, onChange));
    },
    [manager],
  );
  const canUndo = useSyncExternalStore(subscribe, () => (manager?.undoStack.length ?? 0) > 0);
  const canRedo = useSyncExternalStore(subscribe, () => (manager?.redoStack.length ?? 0) > 0);
  const undo = useCallback(() => void manager?.undo(), [manager]);
  const redo = useCallback(() => void manager?.redo(), [manager]);

  useEffect(() => {
    if (!manager || !enabled) return;
    const onKey = (e: KeyboardEvent) => {
      const action = undoKey(e);
      if (!action) return;
      e.preventDefault();
      if (action === 'undo') manager.undo();
      else manager.redo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [manager, enabled]);

  return { canUndo, canRedo, undo, redo };
}
