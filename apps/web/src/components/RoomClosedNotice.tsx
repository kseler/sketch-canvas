import { Download } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useNewRoom } from '../hooks/useNewRoom';
import { latestImage, pictureFileName, type ImageRecord } from '../lib/images';
import type { Room } from '../sync/room';
import { Button } from './ui/Button';
import styles from './RoomClosedNotice.module.css';

// Covers the canvas when the server closed the room for good (sync/closeReason.ts): says why and,
// where it helps, offers a new room. Nothing while the room is open.
// If the room had a picture, it can still be downloaded from here: everything behind the notice is
// off (App.tsx), and an expired room's pictures are deleted on the server, so the copy comes from
// this tab's browser cache (pictures are cached for good once shown; savePicture).
export function RoomClosedNotice({ room }: { room: Room }) {
  const closed = useSyncExternalStore(room.subscribeClosed, room.closed);
  const [gone, setGone] = useState(false);
  const newRoom = useNewRoom();
  const card = useRef<HTMLDivElement>(null);

  // Keyboard focus into the notice: whatever had it (a toolbar button, the result panel, the menu)
  // is now off or inert, and focus would otherwise drop to the start of the page.
  useEffect(() => {
    if (!closed) return;
    (card.current?.querySelector('button') ?? card.current)?.focus();
  }, [closed]);

  if (!closed) return null;
  const picture = latestImage(room.images);

  const download = async () => {
    if (picture && !(await savePicture(picture))) setGone(true);
  };

  return (
    <div className={styles.cover} role="alert">
      <div ref={card} className={styles.card} tabIndex={-1}>
        <p className={styles.message}>{closed.message}</p>
        {picture && !gone && (
          <Button onClick={() => void download()}>
            <Download size={18} aria-hidden="true" />
            Download the last picture
          </Button>
        )}
        {gone && <p className={styles.message}>That picture is no longer available.</p>}
        {closed.newRoomHelps && (
          <Button variant="primary" onClick={newRoom.start} disabled={newRoom.starting}>
            {newRoom.starting ? 'Starting...' : 'Start a new room'}
          </Button>
        )}
        {newRoom.failed && <p className={styles.message}>Could not start a room. Try again.</p>}
      </div>
    </div>
  );
}

// Saves the picture as a file. force-cache: the copy this browser already has, even after the
// server deleted it; only a picture this tab never loaded goes to the server (and is then gone).
// False when there is no copy to save.
export async function savePicture(picture: ImageRecord): Promise<boolean> {
  try {
    const res = await fetch(picture.url, { cache: 'force-cache' });
    // Only what the server sends as a picture is saved as one.
    if (!res.ok || res.headers.get('Content-Type') !== 'image/png') return false;
    const url = URL.createObjectURL(await res.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = pictureFileName(picture);
    // In the page while clicked (older Firefox ignores a click on a detached link).
    document.body.append(link);
    link.click();
    link.remove();
    // Some browsers read the file after the click returns: release it only well after.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return true;
  } catch {
    return false; // offline, or the request failed: nothing to save
  }
}
