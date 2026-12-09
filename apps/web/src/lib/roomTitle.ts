import type * as Y from 'yjs';
import { cleanName, hasVisibleText } from './identity';

// A room's name, shown in the top bar. Until someone renames it, the name comes from the room id
// (the same id always gives the same name), so every tab shows the same one without anyone writing
// it. A rename is stored in the room's document, so everyone sees it.
// Anyone in the room can write anything there: a stored name is checked and cleaned like a
// person's name before it is shown, and an unusable one falls back to the default.

export const ROOM_META_MAP = 'room';
export const ROOM_NAME_KEY = 'name';

const ADJECTIVES = ['Sunny', 'Quiet', 'Misty', 'Golden', 'Windy', 'Bright', 'Hidden', 'Cozy'];
const PLACES = ['Harbor', 'Meadow', 'Canyon', 'Grove', 'Island', 'Valley', 'Summit', 'Garden'];

export function defaultRoomTitle(roomId: string): string {
  // FNV-1a: a small, stable hash of the id.
  let hash = 0x811c9dc5;
  for (let i = 0; i < roomId.length; i += 1) hash = Math.imul(hash ^ roomId.charCodeAt(i), 0x01000193) >>> 0;
  return `${ADJECTIVES[hash % ADJECTIVES.length]!} ${PLACES[Math.floor(hash / ADJECTIVES.length) % PLACES.length]!}`;
}

export function readRoomTitle(meta: Y.Map<unknown> | null, roomId: string): string {
  const stored = meta?.get(ROOM_NAME_KEY);
  if (typeof stored === 'string') {
    const name = cleanName(stored);
    if (hasVisibleText(name)) return name;
  }
  return defaultRoomTitle(roomId);
}

// Saves a new name for everyone. An empty or invisible one is ignored (the editor won't send it).
export function renameRoom(meta: Y.Map<unknown>, name: string): void {
  const clean = cleanName(name);
  if (hasVisibleText(clean)) meta.set(ROOM_NAME_KEY, clean);
}
