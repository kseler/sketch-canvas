import { describe, expect, it } from 'vitest';
import { PROMPT_VERSION, resultKey } from './resultCache';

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
