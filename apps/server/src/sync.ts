import type { IncomingMessage, Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { docs, setupWSConnection } from 'y-websocket/bin/utils';
import * as Y from 'yjs';
import { ROOM_ID } from './roomId';
import { NO_TELEMETRY, type Telemetry } from './telemetry';

// A broken frame from a client (bad bits, invalid UTF-8, too large) makes the ws library emit
// 'error' on that socket. An 'error' event with no listener throws, and an uncaught throw stops
// the whole Node process: every room goes down because of one client. Neither y-websocket nor ws
// adds a listener, so we do. ws has already started closing the socket; terminate makes sure it
// is gone. Not logged on purpose: a client could send these in a loop and flood the log.
function dropOnError(ws: WebSocket): void {
  ws.on('error', () => ws.terminate());
}

export function roomNameFromUrl(url: string | undefined): string {
  return (url ?? '').slice(1).split('?')[0] ?? '';
}

// Whether anyone is in the room right now (an open WebSocket). Generate only spends money for a
// room someone is looking at; otherwise any made-up room id could buy pictures nobody sees.
export function isRoomOpen(roomId: string): boolean {
  return (docs.get(roomId)?.conns.size ?? 0) > 0;
}

// Limits on the shared rooms, so one person or script can't fill the server's memory or flood the
// people in a room. Generous for real drawing: a tab sends about 20 presence updates a second (a
// cursor, or a live stroke of at most 2,000 coordinates, about 15 KB) and one document update per
// finished stroke (a few KB, at most about 200 KB).
export const SYNC_LIMITS = {
  // One message. The ws default is 100 MiB. Above the room limit: a tab reconnecting to a fresh
  // server sends the whole room in one message, and refusing it would make it retry forever.
  maxPayloadBytes: 6 * 1024 * 1024,
  // People in one room (open connections: one person with two tabs counts twice).
  perRoom: 5,
  // Open connections from one IP address, over all rooms.
  perIp: 10,
  // Connection attempts from one address per minute (refused ones too), so a script can't open
  // and drop sockets in a tight loop.
  attemptsPerIpPerMinute: 60,
  // Rooms in memory. A new room is refused beyond this; existing rooms keep working. An empty room
  // is small. Full ones (5 MiB each, maxRoomDocBytes) measured Dec 8: 100 took 560 MB of heap and
  // 813 MB of memory in all, too close to the 1 GB machine (fly.toml); 60 take about 340 / 560 MB.
  maxRooms: 60,
  // New rooms one address may create per hour, so one script can't fill the room limit.
  newRoomsPerIpPerHour: 20,
  // Rooms one address created that are still in memory. Rooms expire (roomExpiry.ts), but one tiny
  // change an hour keeps a room for up to a day: without this, 20 an hour would let one address
  // hold every room. 3: a person rarely needs more rooms at once, and filling the server's 60 then
  // takes 20 addresses, each passing a bot check per room.
  liveRoomsPerIp: 3,
  // Per connection, per window: messages, bytes of drawing (document updates) and bytes of presence.
  windowMs: 10_000,
  maxMessagesPerWindow: 600,
  // A connection's first write (a reconnecting tab's whole drawing) doesn't count.
  maxDocBytesPerWindow: 1024 * 1024,
  maxAwarenessBytesPerWindow: 4 * 1024 * 1024,
  // Every other kind of message (y-websocket sends none we use), in bytes per window.
  maxOtherBytesPerWindow: 64 * 1024,
  // One presence message (a real one is under 20 KB). The server keeps each person's latest one.
  maxAwarenessMessageBytes: 64 * 1024,
  // The room's drawing, measured as its current size (deleted strokes don't count once gone). A
  // write that makes a room over this bigger closes the writer; reads, deletes and the others stay.
  maxRoomDocBytes: 5 * 1024 * 1024,
  // A room over its limit is measured again at most this often, or once this many bytes were added
  // since: measuring a 5 MiB room takes tens of milliseconds.
  measureEveryMs: 1000,
  measureAfterBytes: 16 * 1024,
  // "What do you have?" requests per connection and window: each one makes the server encode and
  // send the whole room. A tab sends one when it connects.
  maxSyncRequestsPerWindow: 3,
  // Replies the server has queued for a connection that isn't reading them.
  maxBufferedBytes: 8 * 1024 * 1024,
  // Presence ids one connection may control. A tab has one; thousands of fake ones would show
  // everyone thousands of fake people.
  maxAwarenessIdsPerConn: 4,
  // Messages y-websocket could not read, per connection. Our app never sends one.
  maxBadMessages: 5,
};
export type SyncLimits = typeof SYNC_LIMITS;

// Why the server closed a connection. 4000-4099 are ours: the web app stops reconnecting on them
// and says why (apps/web/src/sync/room.ts, which repeats the numbers).
export const CLOSE = {
  roomFull: { code: 4001, reason: 'room full' },
  tooManyFromIp: { code: 4002, reason: 'too many connections' },
  tooMuch: { code: 4003, reason: 'too much data' },
  serverFull: { code: 4004, reason: 'server full' },
  tooManyNewRooms: { code: 4005, reason: 'too many new rooms' },
  expired: { code: 4006, reason: 'room expired' },
  tooOld: { code: 4007, reason: 'room too old' },
  notVerified: { code: 4008, reason: 'room not open' },
} as const;

// Closes with one of our codes, so the tab can say why instead of reconnecting. Nothing more it
// sends is applied, and the socket is cut off if the other side doesn't finish closing in a second.
export function closeWith(ws: WebSocket, why: { code: number; reason: string }): void {
  ws.removeAllListeners('message');
  ws.close(why.code, why.reason);
  setTimeout(() => ws.terminate(), 1000).unref();
}

// The close code for a room that expired: after an idle hour (4006) or at its maximum age (4007).
export function closeForExpiry(why: 'idle' | 'age'): { code: number; reason: string } {
  return why === 'age' ? CLOSE.tooOld : CLOSE.expired;
}

export type SyncOptions = {
  // Pages allowed to open a room connection (the same list as the API's). Without it, any.
  allowedOrigins?: readonly string[];
  // The client's address (clientIp.ts). Default: the socket's.
  clientIp?: (req: IncomingMessage) => string;
  // Why a room expired (roomExpiry.ts), or null: an expired room is refused, so an old tab can't
  // bring the drawing back, and told why.
  expiryReason?: (roomId: string) => 'idle' | 'age' | null;
  // Whether this connection may create the room (it isn't in memory yet): with bot checks on, only
  // with a valid room pass (botCheck.ts). Without it, anyone may, within the other limits.
  newRoomAllowed?: (roomId: string, req: IncomingMessage) => boolean;
  // Counts rooms, connections and refusals for /metrics (telemetry.ts).
  telemetry?: Telemetry;
  limits?: Partial<SyncLimits>;
};

// A close reason as a metrics label: "room full" → "room-full".
const labelOf = (why: { reason: string }): string => why.reason.replaceAll(' ', '-');

// y-websocket's first byte of a message: 0 = document sync, 1 = presence (awareness).
const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
// A sync message's second byte: 0 = "what do you have?" (writes nothing), 1 and 2 = a write.
const SYNC_STEP_1 = 0;
const SYNC_UPDATE = 2;
// The message types y-websocket knows (2 = auth and 3 = query presence aren't used by our app but
// are harmless). lib0 reads the type as a variable-length number, so a first byte of 0x80 or more
// could spell 0 or 1 in a way our byte checks would miss: refused, like any other type.
const KNOWN_TYPES = new Set([0, 1, 2, 3]);
// A write at most this big may land in a room that is at or over its size limit (deletes, the empty
// reply a joiner sends); a bigger one that would push the room past the limit is refused first.
const SMALL_WRITE_BYTES = 4 * 1024;


// A room's drawing size, kept cheap. `size` is the last real measurement (Y.encodeStateAsUpdate);
// `added` is the bytes of updates since then, so size + added is an upper bound. The room is
// measured again only when that bound is over the limit and a write made it grow, and then at most
// once a second (or after measureAfterBytes more): measuring a 5 MiB room takes tens of
// milliseconds. `over`: the last measurement was over the limit.
type RoomSize = { size: number; added: number; measuredAt: number; over: boolean };
const roomSizes = new WeakMap<Y.Doc, RoomSize>();
function trackRoomSize(doc: Y.Doc): RoomSize {
  let tracked = roomSizes.get(doc);
  if (!tracked) {
    const created: RoomSize = { size: Y.encodeStateAsUpdate(doc).length, added: 0, measuredAt: performance.now(), over: false };
    doc.on('update', (update: Uint8Array) => {
      created.added += update.length;
    });
    roomSizes.set(doc, created);
    tracked = created;
  }
  return tracked;
}
type SizeLimits = Pick<SyncLimits, 'maxRoomDocBytes' | 'measureEveryMs' | 'measureAfterBytes'>;

// Measures the room for real, if its upper bound (plus `incoming` bytes about to be written) says
// it may be over the limit and the throttle allows. Returns the size measured before, or null if it
// didn't measure.
function remeasure(room: RoomSize, doc: Y.Doc, limits: SizeLimits, incoming = 0): number | null {
  if (room.size + room.added + incoming <= limits.maxRoomDocBytes) return null;
  const now = performance.now();
  if (now - room.measuredAt < limits.measureEveryMs && room.added < limits.measureAfterBytes) return null;
  const before = room.size;
  room.size = Y.encodeStateAsUpdate(doc).length;
  room.added = 0;
  room.measuredAt = now;
  room.over = room.size > limits.maxRoomDocBytes;
  return before;
}

// After a write that changed the room: whether it made a room that is over the limit bigger.
function grewPastLimit(room: RoomSize, doc: Y.Doc, limits: SizeLimits): boolean {
  const before = remeasure(room, doc, limits);
  return before !== null && room.size > limits.maxRoomDocBytes && room.size > before;
}

// Before a write of `length` bytes: whether it may push the room past the limit. The upper bound
// counts deleted strokes too, so when it says "over", the room is measured first (throttled).
function mayOverflow(room: RoomSize, doc: Y.Doc, limits: SizeLimits, length: number): boolean {
  if (room.size + room.added + length <= limits.maxRoomDocBytes) return false;
  remeasure(room, doc, limits, length);
  return room.size + room.added + length > limits.maxRoomDocBytes;
}

// Updates that depend on changes the server has never seen: Yjs holds them aside (no update event,
// so no size count) until the missing part arrives. Our app never sends them; a hostile client
// could use them to fill memory. They are dropped and the room is measured again.
function dropPending(room: RoomSize, doc: Y.Doc, limit: number): boolean {
  if (!doc.store.pendingStructs && !doc.store.pendingDs) return false;
  doc.store.pendingStructs = null;
  doc.store.pendingDs = null;
  room.size = Y.encodeStateAsUpdate(doc).length;
  room.added = 0;
  room.measuredAt = performance.now();
  room.over = room.size > limit;
  return true;
}

// In a room measured over its limit, only tiny writes still land (deleting strokes, a joiner's
// empty reply); a bigger one first re-measures the room (stillOver) and lands if it has shrunk.
const OVER_LIMIT_WRITE_BYTES = 256;
// Whether the room is still over its limit: measured again first (throttled), so a room that shrank
// after deletes takes normal strokes again.
function stillOver(room: RoomSize, doc: Y.Doc, limits: SizeLimits): boolean {
  if (!room.over) return false;
  if (performance.now() - room.measuredAt >= limits.measureEveryMs) {
    room.size = Y.encodeStateAsUpdate(doc).length;
    room.added = 0;
    room.measuredAt = performance.now();
    room.over = room.size > limits.maxRoomDocBytes;
  }
  return room.over;
}

// A message as one byte array (ws hands over a Buffer, an ArrayBuffer or a list of Buffers).
const asBytes = (data: Buffer | ArrayBuffer | Buffer[]): Uint8Array =>
  Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data;

// lib0's variable-length number: 7 bits per byte, high bit set = more follows. Returns the number
// and where the next field starts, or null for a broken one.
function readVarUint(bytes: Uint8Array, at: number): { value: number; next: number } | null {
  let value = 0;
  for (let shift = 0, i = at; i < bytes.length && shift < 35; shift += 7, i += 1) {
    const byte = bytes[i]!;
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return { value, next: i + 1 };
  }
  return null;
}
// How many people a presence message speaks for: [1, length, count, ...]. Null if unreadable.
function awarenessCount(bytes: Uint8Array): number | null {
  const length = readVarUint(bytes, 1);
  return length ? (readVarUint(bytes, length.next)?.value ?? null) : null;
}

// Yjs sync: one room per URL path, e.g. ws://localhost:1234/abc123
// `openRoom` runs for every new connection, before the tab's first update can arrive: it guards
// the parts of the room only the server may write (pictures, the job) and puts back what the
// server had before a restart.
export function attachYjsSync(server: Server, openRoom: (roomId: string) => void, options: SyncOptions = {}): WebSocketServer {
  const limits = { ...SYNC_LIMITS, ...options.limits };
  const clientIp = options.clientIp ?? ((req: IncomingMessage) => req.socket.remoteAddress ?? 'unknown');
  const telemetry = options.telemetry ?? NO_TELEMETRY;
  const perIp = new Map<string, number>();
  // Recent times per address: rooms it created (an hour) and connection attempts (a minute).
  const newRooms = new Map<string, number[]>();
  const attempts = new Map<string, number[]>();
  // Rooms each address created, still in memory (expired ones are dropped as it goes).
  const createdBy = new Map<string, Set<string>>();
  function liveRoomsOf(ip: string): Set<string> {
    const prune = (key: string, ids: Set<string>) => {
      for (const id of ids) if (!docs.has(id)) ids.delete(id);
      if (ids.size === 0) createdBy.delete(key);
    };
    // Addresses that never came back: at most maxRooms sets hold live rooms, so this empties out.
    if (createdBy.size > 10_000) for (const [key, ids] of createdBy) prune(key, ids);
    const ids = createdBy.get(ip) ?? new Set<string>();
    prune(ip, ids);
    createdBy.set(ip, ids);
    return ids;
  }
  const HOUR = 60 * 60 * 1000;
  const MINUTE = 60 * 1000;
  let lastSweep = 0;
  // Keeps the times within `windowMs` and says whether there is room for one more (without adding
  // it). Addresses that never came back are swept out at most once a minute.
  function underLimit(map: Map<string, number[]>, ip: string, now: number, windowMs: number, max: number): boolean {
    if (now - lastSweep > MINUTE && map.size > 10_000) {
      lastSweep = now;
      for (const [key, times] of map) if (times.every((t) => now - t >= windowMs)) map.delete(key);
    }
    const recent = (map.get(ip) ?? []).filter((t) => now - t < windowMs);
    map.set(ip, recent);
    return recent.length < max;
  }
  const wss = new WebSocketServer({ noServer: true, maxPayload: limits.maxPayloadBytes });

  // Puts our checks in front of y-websocket's own message handler: a message over a limit is
  // refused before it is applied to the room or sent on to the others.
  function checkMessages(ws: WebSocket, doc: NonNullable<ReturnType<typeof docs.get>>, roomId: string): void {
    const cut = () => {
      closeWith(ws, CLOSE.tooMuch);
      telemetry.event('connection_cut', labelOf(CLOSE.tooMuch), roomId);
    };
    const handlers = ws.listeners('message') as Array<(data: unknown, isBinary: boolean) => void>;
    ws.removeAllListeners('message');
    const room = trackRoomSize(doc);
    // performance.now: a clock that never goes backwards, so a window always ends.
    let windowStart = performance.now();
    let messages = 0;
    const bytes = { doc: 0, awareness: 0, other: 0 };
    let syncRequests = 0;
    let firstWrite = true;
    let badMessages = 0;
    ws.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      const at = performance.now();
      if (at - windowStart >= limits.windowMs) {
        windowStart = at;
        messages = 0;
        syncRequests = 0;
        bytes.doc = bytes.awareness = bytes.other = 0;
      }
      const message = asBytes(data);
      const type = message[0];
      const step = message[1];
      // Unknown types, and sync messages that aren't step 1, step 2 or an update, are refused.
      if (type === undefined || !KNOWN_TYPES.has(type) || (type === MESSAGE_SYNC && (step === undefined || step > SYNC_UPDATE))) {
        return cut();
      }
      const writes = type === MESSAGE_SYNC && step !== SYNC_STEP_1;
      messages += 1;
      if (type === MESSAGE_SYNC && step === SYNC_STEP_1) syncRequests += 1;
      if (type === MESSAGE_AWARENESS) bytes.awareness += message.length;
      else if (type !== MESSAGE_SYNC) bytes.other += message.length;
      else if (!(writes && firstWrite)) bytes.doc += message.length; // a reconnect's first write is free
      if (writes) firstWrite = false;
      const count = type === MESSAGE_AWARENESS ? awarenessCount(message) : 0;
      const refused =
        messages > limits.maxMessagesPerWindow ||
        syncRequests > limits.maxSyncRequestsPerWindow ||
        bytes.doc > limits.maxDocBytesPerWindow ||
        bytes.awareness > limits.maxAwarenessBytesPerWindow ||
        bytes.other > limits.maxOtherBytesPerWindow ||
        (type === MESSAGE_AWARENESS && (message.length > limits.maxAwarenessMessageBytes || count === null || count > limits.maxAwarenessIdsPerConn)) ||
        // A big write that would take the room past its limit never lands. (Its exact effect is
        // only known after applying it; the message's length is an upper bound for it.)
        ws.bufferedAmount > limits.maxBufferedBytes ||
        (writes && message.length > OVER_LIMIT_WRITE_BYTES && stillOver(room, doc, limits)) ||
        (writes && message.length > SMALL_WRITE_BYTES && mayOverflow(room, doc, limits, message.length));
      if (refused) return cut();

      const addedBefore = room.added;
      // y-websocket catches a message it can't read and prints the whole error with console.error,
      // with no limit: a script could fill the log. Its handler runs synchronously, so for exactly
      // this call its print (one Error object) is caught here instead: counted, logged at most 20 a
      // minute (telemetry.ts), and a connection sending several is cut. Anything else printed
      // meanwhile (our own observers log text) still goes to the log.
      const print = console.error;
      let unreadable = false;
      console.error = (...args: unknown[]) => {
        if (args.length === 1 && args[0] instanceof Error) unreadable = true;
        else print(...args);
      };
      try {
        for (const handler of handlers) handler.call(ws, data, isBinary);
      } finally {
        console.error = print;
      }
      if (unreadable) {
        telemetry.event('bad_message', undefined, roomId);
        badMessages += 1;
        if (badMessages >= limits.maxBadMessages) return cut();
      }
      // Only a write that changed the room can grow it. Over time a connection may also come to
      // control more presence ids than one message claimed.
      const pending = writes && dropPending(room, doc, limits.maxRoomDocBytes);
      const grew = room.added > addedBefore && grewPastLimit(room, doc, limits);
      if (pending || grew || (doc.conns.get(ws)?.size ?? 0) > limits.maxAwarenessIdsPerConn) cut();
    });
  }

  wss.on('connection', (ws, req) => {
    dropOnError(ws); // first, before anything else can emit
    // This runs inside the 'upgrade' event, so a throw here would also stop the process. Drop just
    // this connection instead. (No global uncaughtException handler: after an unknown error the
    // process may be broken, and crashing so a supervisor restarts it is safer.)
    // Refuses with one of our close codes, counted by reason. `room` only once it is a valid id.
    let room: string | undefined;
    const refuse = (why: { code: number; reason: string }) => {
      closeWith(ws, why);
      telemetry.event('connection_refused', labelOf(why), room);
    };
    try {
      // The same room name setupWSConnection uses: the URL path without the leading slash or query.
      // Only room names the web app makes (and /api/generate accepts). Anything else would still
      // get its own document in memory: refuse it before one is made.
      // Every attempt counts, refused ones included, before anything else is looked at.
      const ip = clientIp(req);
      const now = Date.now();
      const attemptAllowed = underLimit(attempts, ip, now, MINUTE, limits.attemptsPerIpPerMinute);
      attempts.get(ip)?.push(now);
      if (!attemptAllowed) return refuse(CLOSE.tooManyFromIp);
      const roomId = roomNameFromUrl(req.url);
      if (!ROOM_ID.test(roomId)) {
        telemetry.event('connection_refused', 'bad-room-id');
        ws.terminate();
        return;
      }
      room = roomId;
      const expiredWhy = options.expiryReason?.(roomId);
      if (expiredWhy) return refuse(closeForExpiry(expiredWhy));
      const isNew = !docs.has(roomId);
      if (isNew && options.newRoomAllowed && !options.newRoomAllowed(roomId, req)) return refuse(CLOSE.notVerified);
      if (isNew && docs.size >= limits.maxRooms) return refuse(CLOSE.serverFull);
      if ((docs.get(roomId)?.conns.size ?? 0) >= limits.perRoom) return refuse(CLOSE.roomFull);
      const fromIp = perIp.get(ip) ?? 0;
      if (fromIp >= limits.perIp) return refuse(CLOSE.tooManyFromIp);
      if (isNew && !underLimit(newRooms, ip, now, HOUR, limits.newRoomsPerIpPerHour)) return refuse(CLOSE.tooManyNewRooms);
      if (isNew) {
        const created = liveRoomsOf(ip);
        if (created.size >= limits.liveRoomsPerIp) return refuse(CLOSE.tooManyNewRooms);
        newRooms.get(ip)?.push(now);
        created.add(roomId);
        telemetry.event('room_created');
      }
      telemetry.event('connection_opened');
      perIp.set(ip, fromIp + 1);
      ws.on('close', (code: number) => {
        const left = (perIp.get(ip) ?? 1) - 1;
        if (left > 0) perIp.set(ip, left);
        else perIp.delete(ip);
        // 1006: the socket broke without a closing handshake (network gone, tab killed, an error).
        if (code === 1006) telemetry.event('connection_dropped');
      });

      openRoom(roomId);
      setupWSConnection(ws, req);
      const doc = docs.get(roomId);
      if (!doc) {
        ws.terminate(); // can't happen; if it does, never leave a socket without the limits
        return;
      }
      checkMessages(ws, doc, roomId);
    } catch {
      ws.terminate();
      telemetry.event('connection_refused', 'error', room);
    }
  });

  server.on('upgrade', (req, socket, head) => {
    // Only our own pages may open a room connection. Browsers always send Origin on a WebSocket
    // and a page can't fake it; a script can, which is what the other limits are for.
    const origin = req.headers.origin;
    if (options.allowedOrigins && (origin === undefined || !options.allowedOrigins.includes(origin))) {
      telemetry.event('connection_refused', 'origin');
      socket.on('error', () => {}); // a reset while we answer must not throw
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  return wss;
}
