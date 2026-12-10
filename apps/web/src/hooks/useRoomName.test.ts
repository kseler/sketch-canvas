// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBotToken } from '../lib/botCheck';
import { roomPassFor } from '../lib/roomPass';
import { isValidRoomId } from '../lib/roomId';
import { goToNewRoom, useRoomName } from './useRoomName';

vi.mock('../lib/botCheck', () => ({ getBotToken: vi.fn() }));

beforeEach(() => {
  history.replaceState(null, '', '#');
});
afterEach(() => {
  // Unmount first: a hook left mounted keeps its hashchange listener and would react to later tests.
  cleanup();
  vi.restoreAllMocks();
  history.replaceState(null, '', '#');
});

function changeHash(hash: string) {
  act(() => {
    location.hash = hash; // jsdom fires hashchange asynchronously
  });
}

const hashChanged = () => new Promise<void>((r) => window.addEventListener('hashchange', () => r(), { once: true }));

describe('useRoomName', () => {
  it('uses a valid hash as the room', () => {
    history.replaceState(null, '', '#my-room-1');
    const { result } = renderHook(() => useRoomName());
    expect(result.current).toBe('my-room-1');
    expect(location.hash).toBe('#my-room-1');
  });

  it('lowercases an uppercase hash and fixes the URL without a new history entry', () => {
    history.replaceState(null, '', '#AbC123');
    const lengthBefore = history.length;
    const pushSpy = vi.spyOn(history, 'pushState');
    const { result } = renderHook(() => useRoomName());
    expect(result.current).toBe('abc123');
    expect(location.hash).toBe('#abc123');
    expect(history.length).toBe(lengthBefore);
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it('fixes the URL with replaceState, not by assigning location.hash', () => {
    history.replaceState(null, '', '#ABC');
    const replace = vi.spyOn(history, 'replaceState');
    renderHook(() => useRoomName());
    expect(replace).toHaveBeenCalledWith(null, '', '#abc');
  });

  it.each([
    ['empty', ''],
    ['a path-like value', '#../etc/passwd'],
    ['a space', '#a%20b'],
    ['a too long id', `#${'a'.repeat(65)}`],
  ])('gives no room (the landing page) for %s hash, and makes none', (_label, hash) => {
    history.replaceState(null, '', hash || '#');
    const { result } = renderHook(() => useRoomName());
    expect(result.current).toBeNull();
    expect(location.hash).toBe('');
  });

  it('keeps the rest of the address when it removes a bad id', () => {
    history.replaceState(null, '', '/?x=1#BAD id!');
    const { result } = renderHook(() => useRoomName());
    expect(result.current).toBeNull();
    expect(location.search).toBe('?x=1');
    expect(location.hash).toBe('');
  });

  it('goes back to no room when the hash is removed (Back from a room to the landing page)', async () => {
    history.replaceState(null, '', '#room-one');
    const { result } = renderHook(() => useRoomName());
    const changed = hashChanged();
    changeHash('');
    await act(async () => {
      await changed;
    });
    expect(result.current).toBeNull();
  });

  it('switches rooms on hashchange', async () => {
    history.replaceState(null, '', '#room-one');
    const { result } = renderHook(() => useRoomName());
    const changed = hashChanged();
    changeHash('#room-two');
    await act(async () => {
      await changed;
    });
    expect(result.current).toBe('room-two');
  });

  it('removes the hashchange listener on unmount', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const { unmount } = renderHook(() => useRoomName());
    const added = add.mock.calls.find(([type]) => type === 'hashchange');
    expect(added).toBeDefined();
    unmount();
    expect(remove).toHaveBeenCalledWith('hashchange', added![1]);
  });
});

describe('goToNewRoom', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  describe('with bot checks off', () => {
    beforeEach(() => {
      vi.mocked(getBotToken).mockResolvedValue(null);
    });

    it('sets a new valid room id as the hash', async () => {
      expect(await goToNewRoom()).toBe(true);
      expect(isValidRoomId(location.hash.slice(1))).toBe(true);
    });

    it('gives a different room each time', async () => {
      await goToNewRoom();
      const first = location.hash;
      await goToNewRoom();
      expect(location.hash).not.toBe(first);
    });

    it('moves a mounted hook to the new room', async () => {
      history.replaceState(null, '', '#old-room');
      const { result } = renderHook(() => useRoomName());
      const changed = hashChanged();
      await act(async () => {
        await goToNewRoom();
        await changed;
      });
      expect(result.current).not.toBe('old-room');
      expect(result.current).toBe(location.hash.slice(1));
    });
  });

  describe('with bot checks on', () => {
    const answer = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

    beforeEach(() => {
      vi.mocked(getBotToken).mockResolvedValue('token-1');
    });

    it("sends the token, opens the server's room and keeps its pass for this tab", async () => {
      const fetchMock = answer(200, { roomId: 'abc123defg', pass: '123.sig' });
      vi.stubGlobal('fetch', fetchMock);
      expect(await goToNewRoom()).toBe(true);
      expect(getBotToken).toHaveBeenCalledWith('room');
      expect(fetchMock).toHaveBeenCalledWith('/api/rooms', expect.objectContaining({ method: 'POST', body: JSON.stringify({ turnstile: 'token-1' }) }));
      expect(location.hash).toBe('#abc123defg');
      expect(roomPassFor('abc123defg')).toBe('123.sig');
    });

    it.each([
      ['the server refuses the token', answer(403, { error: 'no' })],
      ['the reply has no usable room id', answer(200, { roomId: '../x', pass: 'p' })],
      ['the reply has no pass', answer(200, { roomId: 'abc123defg' })],
    ])('stays put and reports failure when %s', async (_label, fetchMock) => {
      vi.stubGlobal('fetch', fetchMock);
      history.replaceState(null, '', '#stay-here');
      expect(await goToNewRoom()).toBe(false);
      expect(location.hash).toBe('#stay-here');
    });

    it('reports failure when the check itself fails', async () => {
      vi.mocked(getBotToken).mockRejectedValue(new Error('failed'));
      history.replaceState(null, '', '#stay-here');
      expect(await goToNewRoom()).toBe(false);
      expect(location.hash).toBe('#stay-here');
    });
  });
});
