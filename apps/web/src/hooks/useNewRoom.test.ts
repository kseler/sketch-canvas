// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useNewRoom } from './useNewRoom';
import { goToNewRoom } from './useRoomName';

vi.mock('./useRoomName', () => ({ goToNewRoom: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.mocked(goToNewRoom).mockReset();
});

describe('useNewRoom', () => {
  it('is starting while the room is being made, and ignores a second click meanwhile', async () => {
    let finish: (ok: boolean) => void = () => {};
    vi.mocked(goToNewRoom).mockReturnValue(new Promise((r) => (finish = r)));
    const { result } = renderHook(() => useNewRoom());
    act(() => result.current.start());
    expect(result.current.starting).toBe(true);
    act(() => result.current.start());
    expect(goToNewRoom).toHaveBeenCalledTimes(1);
    await act(async () => finish(true));
    expect(result.current).toMatchObject({ starting: false, failed: false });
  });

  it('says it failed when the room could not be started, and can try again', async () => {
    vi.mocked(goToNewRoom).mockResolvedValue(false);
    const { result } = renderHook(() => useNewRoom());
    await act(async () => result.current.start());
    expect(result.current).toMatchObject({ starting: false, failed: true });
    vi.mocked(goToNewRoom).mockResolvedValue(true);
    await act(async () => result.current.start());
    expect(result.current.failed).toBe(false);
    expect(goToNewRoom).toHaveBeenCalledTimes(2);
  });
});
