// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { ImageRecord } from '../lib/images';
import type { Room } from '../sync/room';
import type { RoomClosed } from '../sync/closeReason';
import { RoomClosedNotice } from './RoomClosedNotice';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
const picture: ImageRecord = { kind: 'image', id: ID, url: `/api/images/${ID}.png`, x: 0, y: 0, w: 800, h: 600, createdAt: '2026-12-09T12:00:00.000Z' };
const EXPIRED: RoomClosed = { message: 'This room expired.', newRoomHelps: true };

// Only the members the notice reads.
function fakeRoom(pictures: ImageRecord[] = []) {
  let closed: RoomClosed | null = null;
  const listeners = new Set<() => void>();
  const images = new Y.Doc().getArray<unknown>('images');
  images.push(pictures);
  const room = {
    images,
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

describe('RoomClosedNotice: keyboard focus', () => {
  it('moves focus into the notice when the room closes (what had it is now off)', () => {
    const f = fakeRoom([picture]);
    render(<RoomClosedNotice room={f.room} />);
    act(() => f.close(EXPIRED));
    expect(document.activeElement?.textContent).toBe('Download the last picture');
  });

  it('focuses the card itself when it has no button', () => {
    const f = fakeRoom();
    render(<RoomClosedNotice room={f.room} />);
    act(() => f.close({ message: 'The server is full right now. Try again later.', newRoomHelps: false }));
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.textContent).toContain('The server is full');
  });
});

describe('RoomClosedNotice: the last picture', () => {
  it('offers no download when the room had no picture', () => {
    const f = fakeRoom();
    render(<RoomClosedNotice room={f.room} />);
    act(() => f.close(EXPIRED));
    expect(screen.queryByRole('button', { name: /Download/ })).toBeNull();
  });

  it("saves this tab's cached copy (force-cache), named like the panel's download", async () => {
    const fetchMock = vi.fn(async () => new Response(new Blob(['png']), { status: 200, headers: { 'Content-Type': 'image/png' } }));
    vi.stubGlobal('fetch', fetchMock);
    URL.createObjectURL = vi.fn(() => 'blob:picture');
    URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe(`sketch-${ID.slice(0, 8)}.png`);
      expect(this.href).toBe('blob:picture');
    });
    const f = fakeRoom([picture]);
    render(<RoomClosedNotice room={f.room} />);
    act(() => f.close(EXPIRED));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Download the last picture' })));
    expect(fetchMock).toHaveBeenCalledWith(picture.url, { cache: 'force-cache' });
    expect(click).toHaveBeenCalledOnce();
    expect(screen.queryByText('That picture is no longer available.')).toBeNull();
  });

  it('says the picture is gone when there is no copy (the server deleted it, this tab never loaded it)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
    const f = fakeRoom([picture]);
    render(<RoomClosedNotice room={f.room} />);
    act(() => f.close(EXPIRED));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Download the last picture' })));
    expect(screen.getByText('That picture is no longer available.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Download the last picture' })).toBeNull();
  });

  it('saves nothing that the server does not send as a PNG', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { status: 200, headers: { 'Content-Type': 'text/html' } })));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const f = fakeRoom([picture]);
    render(<RoomClosedNotice room={f.room} />);
    act(() => f.close(EXPIRED));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Download the last picture' })));
    expect(click).not.toHaveBeenCalled();
    expect(screen.getByText('That picture is no longer available.')).toBeTruthy();
  });

  it('says the same when the request fails (offline)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('offline'))));
    const f = fakeRoom([picture]);
    render(<RoomClosedNotice room={f.room} />);
    act(() => f.close(EXPIRED));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Download the last picture' })));
    expect(screen.getByText('That picture is no longer available.')).toBeTruthy();
  });
});
