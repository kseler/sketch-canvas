import { useCallback, useState } from 'react';
import { goToNewRoom } from './useRoomName';

export type NewRoom = { start: () => void; starting: boolean; failed: boolean };

// A "new room" button's state: starting (the bot check and the server's answer can take a moment,
// and a second click must not start a second room) and failed (the button's place says so).
export function useNewRoom(): NewRoom {
  const [state, setState] = useState<'idle' | 'starting' | 'failed'>('idle');
  const start = useCallback(() => {
    if (state === 'starting') return;
    setState('starting');
    void goToNewRoom().then((ok) => setState(ok ? 'idle' : 'failed'));
  }, [state]);
  return { start, starting: state === 'starting', failed: state === 'failed' };
}
