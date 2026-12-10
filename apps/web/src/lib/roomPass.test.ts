// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rememberRoomPass, roomPassFor } from './roomPass';

afterEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('room passes in this tab', () => {
  it('keeps a pass per room', () => {
    rememberRoomPass('room-a', '123.sig');
    expect(roomPassFor('room-a')).toBe('123.sig');
    expect(roomPassFor('room-b')).toBeNull();
  });

  it('ignores a stored value too long to be a pass (edited by hand)', () => {
    sessionStorage.setItem('sketch-canvas:room-pass:room-a', 'x'.repeat(101));
    expect(roomPassFor('room-a')).toBeNull();
  });

  it('carries on when storage is blocked (private mode)', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => rememberRoomPass('room-a', 'p')).not.toThrow();
    expect(roomPassFor('room-a')).toBeNull();
  });
});
