import { useEffect, useState } from 'react';
import { isValidRoomId, newRoomId } from '../lib/roomId';

// The room lives in the URL hash (#abc123), so sharing the URL shares the room. With no room in the
// URL (or an id that can't be one) it is null and the app shows the landing page: a room is only made
// by a click (goToNewRoom), never just by opening the address, so a visit or a link preview doesn't
// leave an empty room on the server.
// Follows hash changes (New room, Back/Forward, editing the URL) so the app can switch rooms.
export function useRoomName(): string | null {
  const [roomName, setRoomName] = useState(readRoomFromHash);

  useEffect(() => {
    const onHashChange = () => setRoomName(readRoomFromHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  return roomName;
}

export function goToNewRoom(): void {
  location.hash = newRoomId(); // fires hashchange; Back returns to the previous room
}

// Also used as a useState initializer, where side effects are normally avoided. Fixing the URL here
// is safe: running it twice (React StrictMode does) reads the already-fixed hash the second time.
function readRoomFromHash(): string | null {
  const raw = location.hash.slice(1);
  if (raw === '') return null;
  const room = raw.toLowerCase();
  // Fix the URL without adding a Back step: an id in lowercase, an unusable one removed. The address
  // minus its hash, whole: a path like //host/x on its own would be read as another site (and throw).
  if (!isValidRoomId(room)) {
    history.replaceState(null, '', location.href.split('#')[0]);
    return null;
  }
  if (room !== raw) history.replaceState(null, '', `#${room}`);
  return room;
}
