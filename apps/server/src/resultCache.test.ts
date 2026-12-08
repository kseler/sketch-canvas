import { describe, expect, it } from 'vitest';
import { dropCached, PROMPT_VERSION, resultKey, type ResultCache } from './resultCache';

const SKETCH = new Uint8Array([1, 2, 3]);
const base = { roomId: 'room-1', sketch: SKETCH, mode: 'generate', tier: 'low' } as const;

describe('resultKey', () => {
  it('is a SHA-256 hex string, the same for the same inputs', () => {
    expect(resultKey(base)).toMatch(/^[0-9a-f]{64}$/);
    expect(resultKey({ ...base, sketch: new Uint8Array([1, 2, 3]) })).toBe(resultKey(base));
  });

  it.each([
    ['room', { roomId: 'room-2' }],
    ['sketch', { sketch: new Uint8Array([1, 2, 4]) }],
    ['tier', { tier: 'medium' as const }],
  ])('changes with the %s', (_label, change) => {
    expect(resultKey({ ...base, ...change })).not.toBe(resultKey(base));
  });
});

describe('PROMPT_VERSION', () => {
  it('is a SHA-256 hex string', () => {
    expect(PROMPT_VERSION).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('dropCached', () => {
  const entry = (id: string) => ({ brief: {} as never, picture: { id, url: `/api/images/${id}.png` } });

  it('drops the entries whose picture id is listed and keeps the others', () => {
    const cache: ResultCache = new Map([
      ['a', entry('p1')],
      ['b', entry('p2')],
      ['c', entry('p1')],
      ['d', entry('p3')],
    ]);
    dropCached(cache, ['p1', 'p3']);
    expect([...cache.keys()]).toEqual(['b']);
  });

  it('does nothing for no ids, or ids nothing uses', () => {
    const cache: ResultCache = new Map([['a', entry('p1')]]);
    dropCached(cache, []);
    dropCached(cache, ['nope']);
    expect([...cache.keys()]).toEqual(['a']);
  });
});
