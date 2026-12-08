// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Room } from '../sync/room';
import type { RoomClosed } from '../sync/closeReason';
import { RoomClosedNotice } from './RoomClosedNotice';

afterEach(cleanup);

// Only the two members the notice reads.
function fakeRoom() {
  let closed: RoomClosed | null = null;
  const listeners = new Set<() => void>();
  const room = {
    closed: () => closed,
    subscribeClosed: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as Room; // cast: a fake with only what the notice uses
  const close = (reason: RoomClosed) => {
    closed = reason;
    listeners.forEach((l) => l());
  };
  return { room, close };
}

describe('RoomClosedNotice', () => {
  it('shows nothing while the room is open, then the reason and a new-room button once closed', () => {
    const f = fakeRoom();
    render(<RoomClosedNotice room={f.room} />);
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => f.close({ message: 'This room is full: 5 people at most.', newRoomHelps: true }));
    expect(screen.getByRole('alert').textContent).toContain('This room is full');
    expect(screen.getByRole('button', { name: 'Start a new room' })).toBeTruthy();
  });

  it('offers no new room when one would not help', () => {
    const f = fakeRoom();
    render(<RoomClosedNotice room={f.room} />);
    act(() => f.close({ message: 'The server is full right now. Try again later.', newRoomHelps: false }));
    expect(screen.queryByRole('button')).toBeNull();
  });
});
