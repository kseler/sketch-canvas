// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { Stroke } from '../types';
import { canUndoClear, createStrokeUndo, UNDOABLE_CLEAR_BYTES, undoKey } from './undo';

const stroke = (id: string): Stroke => ({ id, color: '#111111', width: 4, points: [0, 0, 1, 1] });
const ids = (arr: Y.Array<Stroke>) => arr.toArray().map((s) => s.id);

describe('createStrokeUndo', () => {
  it('undoes two strokes drawn back to back as two separate steps', () => {
    const arr = new Y.Doc().getArray<Stroke>('strokes');
    const undo = createStrokeUndo(arr);
    arr.push([stroke('a')]);
    arr.push([stroke('b')]);
    undo.undo();
    expect(ids(arr)).toEqual(['a']);
    undo.undo();
    expect(ids(arr)).toEqual([]);
  });

  it('redo brings back one stroke at a time', () => {
    const arr = new Y.Doc().getArray<Stroke>('strokes');
    const undo = createStrokeUndo(arr);
    arr.push([stroke('a')]);
    arr.push([stroke('b')]);
    undo.undo();
    undo.undo();
    undo.redo();
    expect(ids(arr)).toEqual(['a']);
    undo.redo();
    expect(ids(arr)).toEqual(['a', 'b']);
  });

  it("never undoes another person's stroke", () => {
    const mine = new Y.Doc();
    const theirs = new Y.Doc();
    const arr = mine.getArray<Stroke>('strokes');
    const undo = createStrokeUndo(arr);
    theirs.getArray<Stroke>('strokes').push([stroke('theirs')]);
    Y.applyUpdate(mine, Y.encodeStateAsUpdate(theirs), 'connection');
    expect(undo.undoStack.length).toBe(0);
    arr.push([stroke('mine')]);
    undo.undo();
    expect(ids(arr)).toEqual(['theirs']);
    undo.undo(); // nothing left of mine
    expect(ids(arr)).toEqual(['theirs']);
  });

  it("undoing a Clear brings back every stroke, including another person's", () => {
    const mine = new Y.Doc();
    const theirs = new Y.Doc();
    const arr = mine.getArray<Stroke>('strokes');
    const undo = createStrokeUndo(arr);
    arr.push([stroke('mine')]);
    theirs.getArray<Stroke>('strokes').push([stroke('theirs')]);
    Y.applyUpdate(mine, Y.encodeStateAsUpdate(theirs), 'connection');
    arr.delete(0, arr.length);
    expect(ids(arr)).toEqual([]);
    undo.undo();
    expect(ids(arr).sort()).toEqual(['mine', 'theirs']);
  });
});

function key(over: Partial<Parameters<typeof undoKey>[0]>): Parameters<typeof undoKey>[0] {
  return { key: 'z', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, target: null, ...over };
}

describe('undoKey', () => {
  it.each([
    ['ctrl+z', { ctrlKey: true }, 'undo'],
    ['meta+z', { metaKey: true }, 'undo'],
    ['ctrl+shift+z', { ctrlKey: true, shiftKey: true }, 'redo'],
    ['meta+shift+z', { metaKey: true, shiftKey: true }, 'redo'],
    ['ctrl+shift+Z (uppercase, as browsers report it)', { ctrlKey: true, shiftKey: true, key: 'Z' }, 'redo'],
    ['ctrl+Z without shift', { ctrlKey: true, key: 'Z' }, 'undo'],
    ['ctrl+y', { ctrlKey: true, key: 'y' }, 'redo'],
  ] as const)('%s', (_label, over, expected) => {
    expect(undoKey(key(over))).toBe(expected);
  });

  it.each([
    ['plain z', {}],
    ['plain y', { key: 'y' }],
    ['shift+z without ctrl or meta', { shiftKey: true }],
    ['ctrl+alt+z', { ctrlKey: true, altKey: true }],
    ['meta+alt+z', { metaKey: true, altKey: true }],
    ['ctrl+shift+y', { ctrlKey: true, shiftKey: true, key: 'y' }],
    ['ctrl+another key', { ctrlKey: true, key: 'a' }],
  ])('ignores %s', (_label, over) => {
    expect(undoKey(key(over))).toBeNull();
  });

  it('leaves the shortcut to the browser while typing in a field', () => {
    const input = document.createElement('input');
    const textarea = document.createElement('textarea');
    const editable = document.createElement('div');
    Object.defineProperty(editable, 'isContentEditable', { value: true }); // jsdom does not compute it
    for (const target of [input, textarea, editable]) {
      expect(undoKey(key({ ctrlKey: true, target }))).toBeNull();
    }
  });

  it('still undoes the drawing while the color picker has focus (it keeps it after a pick)', () => {
    const picker = document.createElement('input');
    picker.type = 'color';
    expect(undoKey(key({ ctrlKey: true, target: picker }))).toBe('undo');
    const search = document.createElement('input');
    search.type = 'search';
    expect(undoKey(key({ ctrlKey: true, target: search }))).toBeNull();
  });

  it('still works when the target is a plain element', () => {
    expect(undoKey(key({ ctrlKey: true, target: document.createElement('div') }))).toBe('undo');
  });
});

describe('canUndoClear', () => {
  const stroke = (id: string, coords: number): Stroke => ({ kind: 'stroke', id, color: '#111111', width: 4, points: Array.from({ length: coords }, (_, i) => i + 0.5) });

  it('lets a normal drawing be cleared and brought back', () => {
    const doc = new Y.Doc();
    const strokes = doc.getArray<Stroke>('strokes');
    strokes.push([stroke('a', 2000), stroke('b', 2000)]);
    expect(canUndoClear(strokes)).toBe(true);
  });

  it('makes Clear final for a drawing too big to send back in one write', () => {
    const doc = new Y.Doc();
    const strokes = doc.getArray<Stroke>('strokes');
    while (Y.encodeStateAsUpdate(doc).length <= UNDOABLE_CLEAR_BYTES) strokes.push([stroke(String(strokes.length), 20_000)]);
    expect(canUndoClear(strokes)).toBe(false);
  });
});
