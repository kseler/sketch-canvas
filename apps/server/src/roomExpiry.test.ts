import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import * as Y from 'yjs';
import type { ImageStore } from './imageStore';
import type { ResultCache } from './resultCache';
import { createRoomCleanUp, createRoomExpiry, EXPIRED_KEPT_MS } from './roomExpiry';
import type { RoomImages } from './roomImages';

const IDLE = 1000;
const MAX_AGE = 10 * IDLE;

afterEach(() => {
  vi.restoreAllMocks();
});

// A room document like y-websocket's: a Y.Doc with a `conns` Map.
function roomDoc(connections: unknown[] = []) {
  const doc = new Y.Doc() as Y.Doc & { conns: Map<unknown, unknown> };
  doc.conns = new Map(connections.map((c) => [c, new Set()]));
  return doc;
}

function setup(rooms: Record<string, ReturnType<typeof roomDoc>> = {}, known: string[] = []) {
  const docs = new Map(Object.entries(rooms));
  let time = 0;
  const close = vi.fn();
  const cleanUp = vi.fn(async (_roomId: string) => {});
  const knownRooms = vi.fn(() => known);
  const expiry = createRoomExpiry({ docs, close, cleanUp, knownRooms, idleMs: IDLE, maxAgeMs: MAX_AGE, now: () => time });
  return { docs, close, cleanUp, knownRooms, expiry, at: (t: number) => (time = t) };
}

// Two sweeps an idle period apart: the first starts the rooms' clocks, the second expires them.
function sweepIdle(s: ReturnType<typeof setup>, from = 0): void {
  s.at(from);
  s.expiry.sweep();
  s.at(from + IDLE);
  s.expiry.sweep();
}

describe('createRoomExpiry sweep', () => {
  it('only starts the clock for a room it sees for the first time, however late that is', () => {
    const s = setup({ a: roomDoc() });
    s.at(10 * IDLE);
    s.expiry.sweep();
    expect(s.docs.has('a')).toBe(true);
    expect(s.expiry.isExpired('a')).toBe(false);
  });

  it('expires a room idle for exactly idleMs, but not one millisecond earlier', () => {
    const s = setup({ a: roomDoc() });
    s.at(0);
    s.expiry.sweep();
    s.at(IDLE - 1);
    s.expiry.sweep();
    expect(s.expiry.isExpired('a')).toBe(false);
    s.at(IDLE);
    s.expiry.sweep();
    expect(s.expiry.isExpired('a')).toBe(true);
  });

  it('counts the idle time from the last document update', () => {
    const doc = roomDoc();
    const s = setup({ a: doc });
    s.at(0);
    s.expiry.sweep();
    s.at(IDLE - 1);
    doc.getArray('strokes').push([{ id: 's' }]);
    s.at(IDLE);
    s.expiry.sweep();
    expect(s.expiry.isExpired('a')).toBe(false);
    s.at(IDLE - 1 + IDLE - 1);
    s.expiry.sweep();
    expect(s.expiry.isExpired('a')).toBe(false);
    s.at(IDLE - 1 + IDLE);
    s.expiry.sweep();
    expect(s.expiry.isExpired('a')).toBe(true);
  });

  it('is not kept alive by open connections or by anything but document updates', () => {
    const doc = roomDoc(['tab']);
    const s = setup({ a: doc });
    s.expiry.sweep();
    s.at(IDLE);
    s.expiry.sweep();
    expect(s.expiry.isExpired('a')).toBe(true);
  });

  it('on expiry: drops the doc, closes each connection once, destroys the doc and cleans up the room', () => {
    const doc = roomDoc(['tab1', 'tab2', 'tab3']);
    const destroyed = vi.fn();
    doc.on('destroy', destroyed);
    const s = setup({ a: doc });
    s.expiry.sweep();
    s.at(IDLE);
    s.expiry.sweep();

    expect(s.docs.has('a')).toBe(false);
    expect(s.close).toHaveBeenCalledTimes(3);
    expect(s.close.mock.calls.map((c) => c[0]).sort()).toEqual(['tab1', 'tab2', 'tab3']);
    expect(destroyed).toHaveBeenCalledTimes(1);
    expect(s.cleanUp).toHaveBeenCalledExactlyOnceWith('a');
    expect(s.expiry.isExpired('a')).toBe(true);
    expect(s.expiry.isExpired('b')).toBe(false);
  });

  it('closes every connection even when closing one of them removes it from the doc', () => {
    const doc = roomDoc(['tab1', 'tab2']);
    const s = setup({ a: doc });
    s.close.mockImplementation((conn) => doc.conns.delete(conn));
    s.expiry.sweep();
    s.at(IDLE);
    s.expiry.sweep();
    expect(s.close).toHaveBeenCalledTimes(2);
  });

  it('leaves other rooms untouched', () => {
    const idle = roomDoc(['x']);
    const busy = roomDoc(['y']);
    const s = setup({ idle, busy });
    s.expiry.sweep();
    s.at(IDLE - 1);
    busy.getArray('strokes').push([1]);
    s.at(IDLE);
    s.expiry.sweep();

    expect(s.expiry.isExpired('idle')).toBe(true);
    expect(s.expiry.isExpired('busy')).toBe(false);
    expect(s.docs.get('busy')).toBe(busy);
    expect(s.close).toHaveBeenCalledExactlyOnceWith('x', 'idle');
    expect(s.cleanUp).toHaveBeenCalledExactlyOnceWith('idle');
  });

  it('does not expire a room twice or touch it after it is gone', () => {
    const s = setup({ a: roomDoc(['t']) });
    s.expiry.sweep();
    s.at(IDLE);
    s.expiry.sweep();
    s.at(5 * IDLE);
    s.expiry.sweep();
    expect(s.close).toHaveBeenCalledTimes(1);
    expect(s.cleanUp).toHaveBeenCalledTimes(1);
  });

  it('logs a failing cleanup with console.error and does not throw out of sweep', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = setup({ a: roomDoc() });
    s.cleanUp.mockRejectedValue(new Error('disk full'));
    s.expiry.sweep();
    s.at(IDLE);
    expect(() => s.expiry.sweep()).not.toThrow();
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(s.expiry.isExpired('a')).toBe(true);
  });
});

describe('createRoomExpiry maximum age', () => {
  it('expires a busy room once it is maxAgeMs old, not one millisecond earlier', () => {
    const doc = roomDoc();
    const s = setup({ a: doc });
    s.at(0);
    s.expiry.sweep();
    // A change every half idle period: never idle.
    for (let t = IDLE / 2; t < MAX_AGE; t += IDLE / 2) {
      s.at(t);
      doc.getMap('m').set('k', t);
      s.expiry.sweep();
    }
    s.at(MAX_AGE - 1);
    s.expiry.sweep();
    expect(s.expiry.isExpired('a')).toBe(false);
    s.at(MAX_AGE);
    s.expiry.sweep();
    expect(s.expiry.isExpired('a')).toBe(true);
    expect(s.expiry.expiryReason('a')).toBe('age');
  });

  it('tells the tabs why: age for a busy room at its maximum age, idle for an idle one', () => {
    const busy = roomDoc(['busy-tab']);
    const s = setup({ busy, quiet: roomDoc(['quiet-tab']) });
    s.at(0);
    s.expiry.sweep();
    for (let t = IDLE / 2; t < MAX_AGE; t += IDLE / 2) {
      s.at(t);
      busy.getMap('m').set('k', t);
      s.expiry.sweep();
    }
    s.at(MAX_AGE);
    s.expiry.sweep();
    expect(s.close).toHaveBeenCalledWith('quiet-tab', 'idle');
    expect(s.close).toHaveBeenCalledWith('busy-tab', 'age');
    expect(s.expiry.expiryReason('quiet')).toBe('idle');
    expect(s.expiry.expiryReason('busy')).toBe('age');
    expect(s.expiry.expiryReason('never-there')).toBeNull();
  });
});

describe('createRoomExpiry when something fails', () => {
  it('still destroys and cleans up a room whose connection throws on close, and expires the other rooms', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = roomDoc(['c1']);
    const s = setup({ bad, good: roomDoc(['c2']) });
    s.close.mockImplementation((conn) => {
      if (conn === 'c1') throw new Error('odd socket');
    });
    expect(() => sweepIdle(s)).not.toThrow();
    expect(bad.isDestroyed).toBe(true);
    expect(s.cleanUp.mock.calls.map(([id]) => id).sort()).toEqual(['bad', 'good']);
    expect(s.expiry.isExpired('good')).toBe(true);
    expect(console.error).toHaveBeenCalledWith('room expiry: sweep failed (Error)');
  });
});

describe('createRoomExpiry expired ids', () => {
  it('refuses an expired id for a day, then lets it go', () => {
    const s = setup({ a: roomDoc() });
    sweepIdle(s);
    s.at(IDLE + EXPIRED_KEPT_MS - 1);
    s.expiry.sweep();
    expect(s.expiry.isExpired('a')).toBe(true);
    s.at(IDLE + EXPIRED_KEPT_MS);
    s.expiry.sweep();
    expect(s.expiry.isExpired('a')).toBe(false);
  });
});

describe('createRoomExpiry rooms with pictures but no document (after a restart)', () => {
  it('cleans up a room nobody reopens within the hour, once, and refuses its id', () => {
    const s = setup({}, ['old']);
    sweepIdle(s);
    expect(s.cleanUp).toHaveBeenCalledExactlyOnceWith('old');
    expect(s.expiry.isExpired('old')).toBe(true);
    // Still listed (as if forgetting it had failed): never cleaned up twice.
    for (const t of [2 * IDLE, 3 * IDLE, 4 * IDLE]) {
      s.at(t);
      s.expiry.sweep();
    }
    expect(s.cleanUp).toHaveBeenCalledTimes(1);
  });

  it('leaves it alone when a tab reopens it, and starts its normal clock instead', () => {
    const s = setup({}, ['old']);
    s.at(0);
    s.expiry.sweep();
    s.docs.set('old', roomDoc(['c1']));
    s.at(IDLE);
    s.expiry.sweep();
    expect(s.cleanUp).not.toHaveBeenCalled();
    s.at(2 * IDLE);
    s.expiry.sweep();
    expect(s.cleanUp).toHaveBeenCalledExactlyOnceWith('old');
  });

  it('does not wait a full hour again for a room that went away and came back', () => {
    const s = setup({}, ['old']);
    s.at(0);
    s.expiry.sweep();
    s.docs.set('old', roomDoc());
    s.at(IDLE / 2);
    s.expiry.sweep(); // opened: its waiting time is dropped
    s.docs.delete('old');
    s.at(IDLE);
    s.expiry.sweep(); // seen without a document again: a new hour starts
    expect(s.cleanUp).not.toHaveBeenCalled();
    s.at(2 * IDLE);
    s.expiry.sweep();
    expect(s.cleanUp).toHaveBeenCalledExactlyOnceWith('old');
  });
});

describe('createRoomExpiry onExpired', () => {
  function withCallback(rooms: Record<string, ReturnType<typeof roomDoc>>, onExpired: (why: 'idle' | 'age') => void) {
    const docs = new Map(Object.entries(rooms));
    let time = 0;
    const close = vi.fn();
    const cleanUp = vi.fn(async (_roomId: string) => {});
    const expiry = createRoomExpiry({ docs, close, cleanUp, idleMs: IDLE, maxAgeMs: MAX_AGE, now: () => time, onExpired });
    return { docs, close, cleanUp, expiry, at: (t: number) => (time = t) };
  }

  it('is told "idle" once for a room that went idle, and nothing for rooms that are still in use', () => {
    const onExpired = vi.fn();
    const s = withCallback({ idle: roomDoc(), busy: roomDoc() }, onExpired);
    s.expiry.sweep();
    s.at(IDLE - 1);
    s.docs.get('busy')?.getArray('strokes').push([1]);
    s.at(IDLE);
    s.expiry.sweep();
    s.at(IDLE + 1);
    s.expiry.sweep();
    expect(onExpired.mock.calls).toEqual([['idle']]);
  });

  it('is told "age" for a room that reached its maximum age, even though it is busy', () => {
    const onExpired = vi.fn();
    const doc = roomDoc(['tab']);
    const s = withCallback({ a: doc }, onExpired);
    s.expiry.sweep();
    for (let t = IDLE / 2; t < MAX_AGE; t += IDLE / 2) {
      s.at(t);
      doc.getArray('strokes').push([t]);
    }
    s.at(MAX_AGE);
    s.expiry.sweep();
    expect(onExpired.mock.calls).toEqual([['age']]);
  });

  it('is told after the room is closed, destroyed and cleaned up', () => {
    const order: string[] = [];
    const doc = roomDoc(['tab']);
    doc.on('destroy', () => order.push('destroyed'));
    const s = withCallback({ a: doc }, () => order.push(`told, closed ${s.close.mock.calls.length}x, cleaned ${s.cleanUp.mock.calls.length}x`));
    s.close.mockImplementation(() => order.push('closed'));
    s.expiry.sweep();
    s.at(IDLE);
    s.expiry.sweep();
    expect(order).toEqual(['closed', 'destroyed', 'told, closed 1x, cleaned 1x']);
  });

  it('still closes, destroys and cleans up the room, and goes on with the other rooms, when the callback throws', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const a = roomDoc(['tabA']);
    const b = roomDoc(['tabB']);
    const destroyed = vi.fn();
    a.on('destroy', destroyed);
    const onExpired = vi.fn(() => {
      throw new Error('SECRET counter broke');
    });
    const s = withCallback({ a, b }, onExpired);
    s.expiry.sweep();
    s.at(IDLE);
    s.expiry.sweep();
    expect(s.close).toHaveBeenCalledWith('tabA', 'idle');
    expect(destroyed).toHaveBeenCalledTimes(1);
    expect(s.cleanUp).toHaveBeenCalledWith('a');
    expect(s.expiry.isExpired('a')).toBe(true);
    expect(s.expiry.isExpired('b')).toBe(true); // the next room was not skipped
    expect(onExpired).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('SECRET');
  });
});

describe('createRoomCleanUp', () => {
  const pic = (id: string) => ({ brief: {} as never, picture: { id, url: `/api/images/${id}.png` } });

  function parts(forgotten: string[]) {
    const roomImages = { forget: vi.fn(async (_roomId: string) => forgotten) } as unknown as RoomImages & {
      forget: Mock<(roomId: string) => Promise<string[]>>;
    };
    const images = { remove: vi.fn(async (_id: string) => {}) } as unknown as ImageStore & {
      remove: Mock<(id: string) => Promise<void>>;
    };
    const cache: ResultCache = new Map([
      ['k1', pic('p1')],
      ['k2', pic('p2')],
      ['k3', pic('other')],
    ]);
    return { roomImages, images, cache };
  }

  it("forgets the room, drops the cache entries of its pictures and removes each file", async () => {
    const p = parts(['p1', 'p2']);
    await createRoomCleanUp(p)('room-1');
    expect(p.roomImages.forget).toHaveBeenCalledExactlyOnceWith('room-1');
    expect([...p.cache.keys()]).toEqual(['k3']);
    expect(p.images.remove.mock.calls.map((c) => c[0]).sort()).toEqual(['p1', 'p2']);
  });

  it('removes nothing and keeps the cache when the room had no pictures', async () => {
    const p = parts([]);
    await createRoomCleanUp(p)('room-1');
    expect(p.images.remove).not.toHaveBeenCalled();
    expect(p.cache.size).toBe(3);
  });

  it('still removes the other files when one fails, and logs the ids it could not delete', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const p = parts(['p1', 'p2']);
    p.images.remove.mockImplementation(async (id) => {
      if (id === 'p1') throw new Error('EACCES');
    });
    await createRoomCleanUp(p)('room-1');
    expect(p.images.remove).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledWith('room expiry: could not delete picture file(s) p1');
  });

  it('forgets the log lines before deleting any file', async () => {
    const p = parts(['p1']);
    const order: string[] = [];
    p.roomImages.forget.mockImplementation(async () => (order.push('forget'), ['p1']));
    p.images.remove.mockImplementation(async () => void order.push('remove'));
    await createRoomCleanUp(p)('room-1');
    expect(order).toEqual(['forget', 'remove']);
  });
});

describe('createRoomExpiry: rooms nothing was ever written to', () => {
  const EMPTY = 100; // shorter than IDLE, like the real 10 minutes vs an hour
  function emptySetup(doc: ReturnType<typeof roomDoc>) {
    const docs = new Map([['a', doc]]);
    let time = 0;
    const onExpired = vi.fn();
    const close = vi.fn();
    const expiry = createRoomExpiry({ docs, close, cleanUp: async () => {}, onExpired, idleMs: IDLE, maxAgeMs: MAX_AGE, emptyMs: EMPTY, now: () => time });
    const sweepAt = (t: number) => {
      time = t;
      expiry.sweep();
    };
    return { docs, expiry, onExpired, close, sweepAt };
  }

  it('expires an empty room with nobody in it after emptyMs (as idle), not a moment earlier', () => {
    const s = emptySetup(roomDoc());
    s.sweepAt(0);
    s.sweepAt(EMPTY - 1);
    expect(s.expiry.expiryReason('a')).toBe(null);
    s.sweepAt(EMPTY);
    expect(s.expiry.expiryReason('a')).toBe('idle');
    expect(s.docs.has('a')).toBe(false);
    expect(s.onExpired).toHaveBeenCalledWith('idle');
  });

  it('keeps an empty room while someone is in it (waiting for a friend), until the idle hour', () => {
    const s = emptySetup(roomDoc(['tab']));
    s.sweepAt(0);
    s.sweepAt(EMPTY * 5);
    expect(s.expiry.expiryReason('a')).toBe(null);
    s.sweepAt(IDLE);
    expect(s.expiry.expiryReason('a')).toBe('idle');
  });

  it('counts the empty time from when everyone left, so a short disconnect does not close a room someone sat in', () => {
    const doc = roomDoc(['tab']);
    const s = emptySetup(doc);
    s.sweepAt(0);
    s.sweepAt(EMPTY * 3); // sitting in it, drawing nothing
    doc.conns.clear(); // the tab's connection drops
    s.sweepAt(EMPTY * 3 + 1);
    expect(s.expiry.expiryReason('a')).toBe(null);
    doc.conns.set('tab', new Set()); // back
    s.sweepAt(EMPTY * 3 + 2);
    doc.conns.clear(); // and gone again
    s.sweepAt(EMPTY * 4);
    s.sweepAt(EMPTY * 5 - 1);
    expect(s.expiry.expiryReason('a')).toBe(null);
    s.sweepAt(EMPTY * 5);
    expect(s.expiry.expiryReason('a')).toBe('idle');
  });

  it('keeps a room drawn in before the first sweep saw it', () => {
    const doc = roomDoc();
    doc.getArray('strokes').push([{ id: 's' }]);
    const s = emptySetup(doc);
    s.sweepAt(0);
    s.sweepAt(EMPTY * 5);
    expect(s.expiry.expiryReason('a')).toBe(null);
  });

  it('keeps a room drawn in after the first sweep, even once everyone left', () => {
    const doc = roomDoc();
    const s = emptySetup(doc);
    s.sweepAt(0);
    doc.getArray('strokes').push([{ id: 's' }]);
    s.sweepAt(EMPTY * 5);
    expect(s.expiry.expiryReason('a')).toBe(null);
  });
});
