import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { MAX_NAME_LENGTH } from './identity';
import { defaultRoomTitle, readRoomTitle, renameRoom, ROOM_NAME_KEY } from './roomTitle';

function meta(): Y.Map<unknown> {
  return new Y.Doc().getMap<unknown>('room');
}

describe('defaultRoomTitle', () => {
  it('gives the same name for the same id every time', () => {
    expect(defaultRoomTitle('abc123')).toBe(defaultRoomTitle('abc123'));
  });

  it('is always an adjective and a place', () => {
    for (const id of ['', 'a', 'abc123', 'x'.repeat(500), '🦊']) {
      expect(defaultRoomTitle(id)).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
    }
  });

  it('gives different names to most different ids', () => {
    const names = new Set(Array.from({ length: 200 }, (_, i) => defaultRoomTitle(`room-${i}`)));
    expect(names.size).toBeGreaterThan(20);
  });
});

describe('readRoomTitle', () => {
  it('returns the stored name', () => {
    const m = meta();
    m.set(ROOM_NAME_KEY, 'Family doodles');
    expect(readRoomTitle(m, 'r1')).toBe('Family doodles');
  });

  it('falls back to the default for a null map or a missing name', () => {
    expect(readRoomTitle(null, 'r1')).toBe(defaultRoomTitle('r1'));
    expect(readRoomTitle(meta(), 'r1')).toBe(defaultRoomTitle('r1'));
  });

  it.each([
    ['a number', 42],
    ['an object', { a: 1 }],
    ['null', null],
    ['an empty string', ''],
    ['only spaces', '   \t '],
    ['only zero-width spaces', '​​​'],
  ])('falls back to the default when the stored name is %s', (_label, value) => {
    const m = meta();
    m.set(ROOM_NAME_KEY, value);
    expect(readRoomTitle(m, 'r1')).toBe(defaultRoomTitle('r1'));
  });

  it('trims the stored name', () => {
    const m = meta();
    m.set(ROOM_NAME_KEY, '  Cozy  ');
    expect(readRoomTitle(m, 'r1')).toBe('Cozy');
  });

  it('caps a long stored name at the name limit', () => {
    const m = meta();
    m.set(ROOM_NAME_KEY, 'a'.repeat(MAX_NAME_LENGTH + 50));
    expect(readRoomTitle(m, 'r1')).toBe('a'.repeat(MAX_NAME_LENGTH));
  });
});

describe('renameRoom', () => {
  it('stores the cleaned name', () => {
    const m = meta();
    renameRoom(m, `  ${'b'.repeat(MAX_NAME_LENGTH + 5)}  `);
    expect(m.get(ROOM_NAME_KEY)).toBe('b'.repeat(MAX_NAME_LENGTH));
  });

  it.each([
    ['empty', ''],
    ['spaces', '   '],
    ['zero-width spaces', '​​'],
  ])('ignores a %s name and keeps the old one', (_label, name) => {
    const m = meta();
    renameRoom(m, 'Old');
    renameRoom(m, name);
    expect(m.get(ROOM_NAME_KEY)).toBe('Old');
  });
});
