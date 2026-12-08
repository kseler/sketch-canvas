import { useSyncExternalStore } from 'react';
import { goToNewRoom } from '../hooks/useRoomName';
import type { Room } from '../sync/room';
import { Button } from './ui/Button';
import styles from './RoomClosedNotice.module.css';

// Covers the canvas when the server closed the room for good (sync/closeReason.ts): says why and,
// where it helps, offers a new room. Nothing while the room is open.
export function RoomClosedNotice({ room }: { room: Room }) {
  const closed = useSyncExternalStore(room.subscribeClosed, room.closed);
  if (!closed) return null;
  return (
    <div className={styles.cover} role="alert">
      <div className={styles.card}>
        <p className={styles.message}>{closed.message}</p>
        {closed.newRoomHelps && (
          <Button variant="primary" onClick={goToNewRoom}>
            Start a new room
          </Button>
        )}
      </div>
    </div>
  );
}
