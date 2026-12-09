// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { defaultRoomTitle, ROOM_META_MAP, ROOM_NAME_KEY } from '../lib/roomTitle';
import { useRoomTitle } from './useRoomTitle';

afterEach(cleanup);

describe('useRoomTitle', () => {
  it('shows the default name before the room is joined', () => {
    const { result } = renderHook(() => useRoomTitle(null, 'abc123'));
    expect(result.current).toBe(defaultRoomTitle('abc123'));
  });

  it('follows a rename by someone else in the room', () => {
    const mine = new Y.Doc();
    const theirs = new Y.Doc();
    const meta = mine.getMap<unknown>(ROOM_META_MAP);
    const { result } = renderHook(() => useRoomTitle(meta, 'abc123'));
    act(() => {
      theirs.getMap(ROOM_META_MAP).set(ROOM_NAME_KEY, 'Dragon sketches');
      Y.applyUpdate(mine, Y.encodeStateAsUpdate(theirs), 'remote');
    });
    expect(result.current).toBe('Dragon sketches');
  });

  it('stops listening once unmounted', () => {
    const meta = new Y.Doc().getMap<unknown>(ROOM_META_MAP);
    const { unmount } = renderHook(() => useRoomTitle(meta, 'abc123'));
    unmount();
    // Yjs keeps observers in an internal handler list; none may be left behind.
    expect((meta as unknown as { _eH: { l: unknown[] } })._eH.l).toHaveLength(0);
  });
});
