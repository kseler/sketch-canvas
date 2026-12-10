import type * as Y from 'yjs';
import type { ImageStore } from './imageStore';
import { dropCached, type ResultCache } from './resultCache';
import type { RoomImages } from './roomImages';

// Rooms expire. Without this the server keeps every room's drawing in memory and every picture on
// disk for good. A room expires after ROOM_IDLE_MS without a change to its document: no stroke
// drawn or erased, no Generate (a job writes into the room). Cursors don't count, and an open tab
// doesn't keep a room alive. A room also expires MAX_AGE_MS after it opened, however busy: otherwise
// one tiny change an hour would keep a room (and its memory) for good. A room nothing was ever
// written to goes sooner, once nobody has been in it for EMPTY_ROOM_MS: someone clicked Start
// drawing and left, and its slot (rooms are limited, sync.ts maxRooms) is free again.
//
// When a room expires:
// 1. its connections are closed with "room expired" (the tabs say so and offer a new room);
// 2. its document is dropped from memory;
// 3. its pictures, their lines in the picture log and their cache entries are deleted (cleanUp);
// 4. its id is refused for a day (or until a restart), so an old tab can't upload the drawing
//    again. Room ids are random, so a reused id after that is only a fresh room.
// After a restart, rooms that have pictures on disk but that no tab reopens get the same hour.
// The cost log keeps its lines: the daily caps need them.

export const ROOM_IDLE_MS = 60 * 60 * 1000;
export const MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const EMPTY_ROOM_MS = 10 * 60 * 1000;
// How often idle rooms are looked for: a room goes at most this long after its hour.
export const SWEEP_EVERY_MS = 60 * 1000;
// How long an expired id stays refused.
export const EXPIRED_KEPT_MS = 24 * 60 * 60 * 1000;

// Why a room expired: an hour without a change, or MAX_AGE_MS old. Its tabs are told which.
export type ExpiryReason = 'idle' | 'age';

// y-websocket's room documents, each with its open connections.
type RoomDoc = Y.Doc & { conns: Map<unknown, unknown> };

export type RoomExpiry = {
  isExpired(roomId: string): boolean;
  // Why the room expired, or null if it hasn't: what a tab coming back is told.
  expiryReason(roomId: string): ExpiryReason | null;
  // Expires the rooms idle for ROOM_IDLE_MS or older than MAX_AGE_MS. Runs every SWEEP_EVERY_MS (index.ts). Never throws.
  sweep(): void;
};

export function createRoomExpiry({
  docs,
  close,
  cleanUp,
  knownRooms = () => [],
  onExpired = () => {},
  idleMs = ROOM_IDLE_MS,
  maxAgeMs = MAX_AGE_MS,
  emptyMs = EMPTY_ROOM_MS,
  now = Date.now,
}: {
  docs: Map<string, RoomDoc>;
  // Closes one connection, saying why the room expired.
  close: (conn: unknown, why: ExpiryReason) => void;
  // Deletes what the room left on disk and in the cache. A failure is logged, never thrown.
  cleanUp: (roomId: string) => Promise<void>;
  // Rooms with pictures on disk (roomImages.rooms), including ones without a document.
  knownRooms?: () => Iterable<string>;
  // Told about each room that expired (counted for /metrics). Never thrown out of a sweep.
  onExpired?: (why: ExpiryReason) => void;
  idleMs?: number;
  maxAgeMs?: number;
  emptyMs?: number;
  now?: () => number;
}): RoomExpiry {
  // When each room's document was first seen and last changed. A room is first seen by a sweep (at
  // most a minute after it opened), which starts both clocks.
  // `written`: anything was ever written to the document (a stroke, a name, a picture).
  // `emptySince`: when a sweep first found nobody in the room since someone last was (null while
  // someone is), so a short disconnect doesn't close a room someone has been sitting in.
  const clocks = new WeakMap<Y.Doc, { opened: number; changed: number; written: boolean; emptySince: number | null }>();
  // Rooms with pictures on disk but no document (after a restart, rooms no tab has reopened yet):
  // when a sweep first saw them so. They get the same hour to come back.
  const unopened = new Map<string, number>();
  // Expired room ids and when they expired, kept for EXPIRED_KEPT_MS: long enough to refuse a tab
  // that was offline (a laptop asleep). After that the id could only start an empty room again, as
  // everything the room had is deleted. Dropping them keeps the list from growing for good.
  const expired = new Map<string, { at: number; why: ExpiryReason }>();

  function cleanUpLater(roomId: string): void {
    cleanUp(roomId).catch((error: unknown) => logFailure('cleanup', error));
  }

  function expire(roomId: string, doc: RoomDoc, at: number, why: ExpiryReason): void {
    expired.set(roomId, { at, why });
    docs.delete(roomId);
    try {
      for (const conn of doc.conns.keys()) close(conn, why);
    } finally {
      // Also stops the room's presence timer (y-protocols' Awareness listens for this).
      doc.destroy();
      cleanUpLater(roomId);
    }
    onExpired(why); // last: a throw here can't stop the room from closing
  }

  return {
    isExpired: (roomId) => expired.has(roomId),
    expiryReason: (roomId) => expired.get(roomId)?.why ?? null,
    sweep() {
      const at = now();
      for (const [roomId, { at: when }] of expired) if (at - when >= EXPIRED_KEPT_MS) expired.delete(roomId);
      for (const [roomId, doc] of [...docs]) {
        // One room going wrong must not stop the others, or throw out of the timer and stop the
        // server.
        try {
          const clock = clocks.get(doc);
          if (clock === undefined) {
            // Written before this first sweep saw it: the store already has a writer.
            const started = { opened: at, changed: at, written: doc.store.clients.size > 0, emptySince: doc.conns.size === 0 ? at : null };
            clocks.set(doc, started);
            doc.on('update', () => {
              started.changed = now();
              started.written = true;
            });
          } else if (at - clock.opened >= maxAgeMs) {
            expire(roomId, doc, at, 'age');
          } else if (at - clock.changed >= idleMs) {
            expire(roomId, doc, at, 'idle');
          } else {
            clock.emptySince = doc.conns.size > 0 ? null : (clock.emptySince ?? at);
            if (!clock.written && clock.emptySince !== null && at - clock.emptySince >= emptyMs) expire(roomId, doc, at, 'idle');
          }
        } catch (error) {
          logFailure('sweep', error);
        }
      }
      for (const roomId of knownRooms()) {
        if (docs.has(roomId) || expired.has(roomId)) {
          unopened.delete(roomId);
          continue;
        }
        const since = unopened.get(roomId);
        if (since === undefined) unopened.set(roomId, at);
        else if (at - since >= idleMs) {
          unopened.delete(roomId);
          expired.set(roomId, { at, why: 'idle' });
          cleanUpLater(roomId);
        }
      }
    },
  };
}

// The error's name only: messages can hold paths.
function logFailure(what: string, error: unknown): void {
  console.error(`room expiry: ${what} failed (${error instanceof Error ? error.name : 'unknown error'})`);
}

// What an expired room leaves behind: its lines in the picture log, its pictures' files and its
// result-cache entries. The log goes first, so no line ever points at a deleted file. A file that
// can't be deleted is logged by id, for deleting by hand: no line points at it any more.
export function createRoomCleanUp({
  roomImages,
  images,
  cache,
}: {
  roomImages: RoomImages;
  images: ImageStore;
  cache: ResultCache;
}): (roomId: string) => Promise<void> {
  return async (roomId) => {
    const ids = await roomImages.forget(roomId);
    dropCached(cache, ids);
    const results = await Promise.allSettled(ids.map((id) => images.remove(id)));
    const failed = ids.filter((_, i) => results[i]?.status === 'rejected');
    if (failed.length > 0) console.error(`room expiry: could not delete picture file(s) ${failed.join(', ')}`);
  };
}
