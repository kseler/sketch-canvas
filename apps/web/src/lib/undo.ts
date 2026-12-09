import * as Y from 'yjs';
import type { Stroke } from '../types';

// Undo and redo for your own drawing. Yjs's UndoManager tracks only the changes this tab made
// (transactions with no origin; changes from other people arrive with the connection as origin),
// so Undo never removes someone else's stroke. Clear is a change you made too, so Undo brings the
// whole drawing back.
// captureTimeout 0: every stroke is its own step. (The default merges changes made within half a
// second, so two quick strokes would undo together.)
export function createStrokeUndo(strokes: Y.Array<Stroke>): Y.UndoManager {
  return new Y.UndoManager(strokes, { captureTimeout: 0 });
}

// Which shortcut a key press is: Ctrl/Cmd+Z undoes, Ctrl/Cmd+Shift+Z or Ctrl+Y redoes. Null for
// anything else, and while typing in a field (there the browser's own text undo applies).
export function undoKey(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'target'>): 'undo' | 'redo' | null {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || isTyping(event.target)) return null;
  const key = event.key.toLowerCase();
  if (key === 'z') return event.shiftKey ? 'redo' : 'undo';
  if (key === 'y' && event.ctrlKey && !event.shiftKey) return 'redo';
  return null;
}

// Fields where Ctrl+Z means "undo my typing". Not other inputs: the color picker keeps focus after
// a pick, and Ctrl+Z there must still undo the stroke drawn with it.
const TEXT_INPUTS = new Set(['', 'text', 'search', 'email', 'url', 'password', 'number', 'tel']);

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement) return TEXT_INPUTS.has(target.getAttribute('type') ?? '');
  return target.isContentEditable || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT';
}

// Undoing a Clear sends the whole drawing back in one write. The server accepts at most 1 MiB of
// drawing per connection every 10 seconds and disconnects a tab that sends more (apps/server/src/
// sync.ts), so a big drawing's Clear stays final. A quarter of that leaves room for undoing and
// redoing the Clear a few times in a row. Measured as the room's whole document, which over-counts
// a little (pictures' records, the job) and so errs on the safe side.
export const UNDOABLE_CLEAR_BYTES = 256 * 1024;
export function canUndoClear(strokes: Y.Array<Stroke>): boolean {
  return !strokes.doc || Y.encodeStateAsUpdate(strokes.doc).length <= UNDOABLE_CLEAR_BYTES;
}
