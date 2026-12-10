import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, type WebSocketServer } from 'ws';
import { docs } from 'y-websocket/bin/utils';
import * as Y from 'yjs';
import { attachYjsSync, CLOSE, type SyncOptions } from './sync';

// FIN + RSV1 text frame, masked, length 0. RSV1 is invalid without negotiated compression.
const BAD_FRAME = Buffer.from([0xc1, 0x80, 1, 2, 3, 4]);

let server: Server;
let wss: WebSocketServer;
let port: number;
let clients: WebSocket[] = [];
let raws: Socket[] = [];

beforeEach(async () => {
  server = createServer();
  wss = attachYjsSync(server, () => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  clients.forEach((c) => c.terminate());
  raws.forEach((s) => s.destroy());
  clients = [];
  raws = [];
  wss.clients.forEach((c) => c.terminate());
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
});

function openClient(room: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/${room}`);
  clients.push(ws);
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

// Upgrades over raw TCP, sends the bad frame, resolves when the server has closed the socket.
async function sendBadFrame(room: string): Promise<void> {
  const socket = connect(port, '127.0.0.1');
  raws.push(socket);
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.on('data', (chunk) => {
      if (chunk.toString().startsWith('HTTP/1.1 101')) {
        socket.removeAllListeners('data');
        socket.write(BAD_FRAME);
        resolve();
      }
    });
    socket.write(
      `GET /${room} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\n` +
        'Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
        'Sec-WebSocket-Version: 13\r\n\r\n',
    );
  });
  socket.on('data', () => {}); // keep draining the close frame so the socket can end
  await closed;
}

describe('attachYjsSync', () => {
  // Direct check of the fix. Without it the crash tests still catch the bug, but only through
  // Vitest's "uncaught exception" report, while the tests themselves show as passed.
  it('opens the room named in the URL path for every connection, ignoring the query', async () => {
    const opened: string[] = [];
    const local = createServer();
    const localWss = attachYjsSync(local, (roomId) => opened.push(roomId));
    await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', resolve));
    const localPort = (local.address() as AddressInfo).port;
    const ws = new WebSocket(`ws://127.0.0.1:${localPort}/room-9?x=1`);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    expect(opened).toEqual(['room-9']);
    ws.terminate();
    localWss.clients.forEach((c) => c.terminate());
    await new Promise<void>((resolve) => localWss.close(() => resolve()));
    await new Promise<void>((resolve) => local.close(() => resolve()));
  });

  it.each([
    ['an uppercase name', 'Room-1'],
    ['a name over 64 characters', 'a'.repeat(65)],
    ['an empty name', ''],
    ['a nested path', 'a/b'],
    ['an encoded name', 'room%2D1'],
  ])('closes a connection to %s before any document is made for it', async (_label, name) => {
    const opened: string[] = [];
    const local = createServer();
    const localWss = attachYjsSync(local, (roomId) => opened.push(roomId));
    await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', resolve));
    const ws = new WebSocket(`ws://127.0.0.1:${(local.address() as AddressInfo).port}/${name}`);
    ws.on('error', () => {});
    await new Promise<void>((resolve) => ws.once('close', () => resolve()));
    expect(opened).toEqual([]);
    expect(docs.has(name)).toBe(false);
    localWss.clients.forEach((c) => c.terminate());
    await new Promise<void>((resolve) => localWss.close(() => resolve()));
    await new Promise<void>((resolve) => local.close(() => resolve()));
  });

  it('drops only the connection when opening the room throws, and the server keeps going', async () => {
    const local = createServer();
    let fail = true;
    const localWss = attachYjsSync(local, () => {
      if (fail) throw new Error('boom');
    });
    await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', resolve));
    const url = `ws://127.0.0.1:${(local.address() as AddressInfo).port}/room-1`;
    const first = new WebSocket(url);
    await new Promise<void>((resolve) => first.once('close', () => resolve()));
    fail = false;
    const second = new WebSocket(url);
    await new Promise((resolve, reject) => {
      second.once('open', resolve);
      second.once('error', reject);
    });
    expect(second.readyState).toBe(WebSocket.OPEN);
    second.terminate();
    localWss.clients.forEach((c) => c.terminate());
    await new Promise<void>((resolve) => localWss.close(() => resolve()));
    await new Promise<void>((resolve) => local.close(() => resolve()));
  });

  it('gives every server-side socket an error listener', async () => {
    await openClient('testroom01');
    expect(wss.clients.size).toBe(1);
    wss.clients.forEach((socket) => expect(socket.listenerCount('error')).toBeGreaterThan(0));
  });

  it('closes a socket that sends a malformed frame and keeps accepting connections', async () => {
    await sendBadFrame('testroom01');

    const sameRoom = await openClient('testroom01');
    const otherRoom = await openClient('testroom02');
    expect(sameRoom.readyState).toBe(WebSocket.OPEN);
    expect(otherRoom.readyState).toBe(WebSocket.OPEN);
  });

  it('leaves a well-behaved client in the same room connected', async () => {
    const good = await openClient('testroom01');

    await sendBadFrame('testroom01');

    expect(good.readyState).toBe(WebSocket.OPEN);
  });
});

describe('limits', () => {
  // A server of its own per test, with the limits under test. Rooms get unique names: y-websocket
  // keeps every room in one module-wide map for the whole test run.
  let n = 0;
  const room = () => `limits-${Date.now()}-${++n}`;
  const servers: Array<{ http: Server; wss: WebSocketServer }> = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) {
      s.wss.clients.forEach((c) => c.terminate());
      await new Promise<void>((resolve) => s.wss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        s.http.close(() => resolve());
        s.http.closeAllConnections();
      });
    }
  });

  async function start(options: SyncOptions): Promise<number> {
    const http = createServer();
    const local = attachYjsSync(http, () => {}, options);
    servers.push({ http, wss: local });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    return (http.address() as AddressInfo).port;
  }
  // Whether the server really took each connection: it sends its first sync message only then. A
  // refused one is open for a moment and then closed, with no message. Listened for from the start,
  // so a message arriving with the open isn't missed.
  const acceptedBy = new Map<WebSocket, Promise<boolean>>();
  const accepted = (ws: WebSocket) => acceptedBy.get(ws)!; // set in open() for every socket
  function open(p: number, name: string, headers: Record<string, string> = {}): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${p}/${name}`, { headers });
    clients.push(ws);
    acceptedBy.set(
      ws,
      new Promise<boolean>((resolve) => {
        ws.once('message', () => resolve(true));
        ws.once('close', () => resolve(false));
        ws.once('error', () => resolve(false));
      }),
    );
    return new Promise((resolve, reject) => {
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });
  }
  const closeCode = (ws: WebSocket) => new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));


  // y-websocket messages, built by hand: [type, ...]. Sync step 1 with an empty state vector.
  const SYNC_STEP_1 = Buffer.from([0, 0, 1, 0]);
  function updateMessage(): Buffer {
    const doc = new Y.Doc();
    doc.getArray('strokes').push([{ kind: 'stroke', id: 'x' }]);
    const update = Y.encodeStateAsUpdate(doc);
    return Buffer.from([0, 2, update.length, ...update]); // sync, update, length (< 128), bytes
  }
  // An awareness update claiming `count` client ids (each: id, clock 1, state "{}").
  function awarenessMessage(count: number): Buffer {
    const update = [count, ...Array.from({ length: count }, (_, i) => [i + 1, 1, 2, 0x7b, 0x7d]).flat()];
    return Buffer.from([1, update.length, ...update]);
  }

  it('refuses a page from another origin, or none, with 403 before any room is made', async () => {
    const p = await start({ allowedOrigins: ['http://ok.test'] });
    const name = room();
    await expect(open(p, name, { Origin: 'http://evil.test' })).rejects.toThrow(/403/);
    await expect(open(p, name)).rejects.toThrow(/403/);
    expect(docs.has(name)).toBe(false);
    expect(await accepted(await open(p, name, { Origin: 'http://ok.test' }))).toBe(true);
  });

  it('closes a connection to an expired room saying why, makes no document for it, and still serves other rooms', async () => {
    const idle = room();
    const old = room();
    const p = await start({ expiryReason: (id) => (id === idle ? 'idle' : id === old ? 'age' : null) });
    expect(await closeCode(await open(p, idle))).toBe(CLOSE.expired.code);
    expect(await closeCode(await open(p, old))).toBe(CLOSE.tooOld.code);
    expect(docs.has(idle)).toBe(false);
    expect(docs.has(old)).toBe(false);
    expect(await accepted(await open(p, room()))).toBe(true);
  });

  it('creates a new room only for a connection with a pass, and lets anyone join it once it exists', async () => {
    const name = room();
    // As index.ts does: the pass comes in the URL's query.
    const p = await start({ newRoomAllowed: (_id, req) => new URL(req.url ?? '/', 'http://room').searchParams.get('pass') === 'ok' });
    expect(await closeCode(await open(p, name))).toBe(CLOSE.notVerified.code);
    expect(docs.has(name)).toBe(false);
    expect(await accepted(await open(p, `${name}?pass=ok`))).toBe(true);
    expect(await accepted(await open(p, name))).toBe(true); // joining an open room needs no pass
  });

  it('closes a connection past the people limit with "room full", and lets one in when someone leaves', async () => {
    const p = await start({ limits: { perRoom: 2 } });
    const name = room();
    const first = await open(p, name);
    await open(p, name);
    const third = await open(p, name);
    expect(await closeCode(third)).toBe(CLOSE.roomFull.code);
    first.close();
    await closeCode(first);
    await vi.waitFor(() => expect(docs.get(name)?.conns.size).toBe(1));
    expect(await accepted(await open(p, name))).toBe(true);
  });

  it('closes a connection past the per-address limit, over all rooms', async () => {
    const p = await start({ limits: { perIp: 2 }, clientIp: () => '1.2.3.4' });
    await open(p, room());
    await open(p, room());
    expect(await closeCode(await open(p, room()))).toBe(CLOSE.tooManyFromIp.code);
  });

  it('refuses a new room when the server holds the most rooms, but not an existing one', async () => {
    const existing = room();
    const p = await start({ limits: { maxRooms: docs.size + 1 } });
    await open(p, existing);
    expect(await closeCode(await open(p, room()))).toBe(CLOSE.serverFull.code);
    expect(await accepted(await open(p, existing))).toBe(true);
  });

  it('closes a connection that sends more messages than drawing needs', async () => {
    const p = await start({ limits: { maxMessagesPerWindow: 3 } });
    const ws = await open(p, room());
    const closed = closeCode(ws);
    for (let i = 0; i < 4; i += 1) ws.send(SYNC_STEP_1);
    expect(await closed).toBe(CLOSE.tooMuch.code);
  });

  it('closes a connection that writes too much drawing in the window', async () => {
    const p = await start({ limits: { maxDocBytesPerWindow: updateMessage().length } });
    const ws = await open(p, room());
    const closed = closeCode(ws);
    ws.send(updateMessage()); // the first write is free (a reconnecting tab's whole drawing)
    ws.send(updateMessage());
    ws.send(updateMessage());
    expect(await closed).toBe(CLOSE.tooMuch.code);
  });

  it("closes only the connection that writes past the room's size limit; the others stay", async () => {
    const p = await start({ limits: { maxRoomDocBytes: 10, measureEveryMs: 0 } });
    const name = room();
    const innocent = await open(p, name);
    const writer = await open(p, name);
    const closed = closeCode(writer);
    writer.send(updateMessage());
    expect(await closed).toBe(CLOSE.tooMuch.code);
    innocent.send(awarenessMessage(1)); // presence still works for the others
    innocent.send(SYNC_STEP_1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(innocent.readyState).toBe(WebSocket.OPEN);
  });

  it('keeps a joiner and a deleter connected in a room that is already over its size limit', async () => {
    // One stroke's update is about 40 bytes: one fits, two don't.
    const p = await start({ limits: { maxRoomDocBytes: 60, measureEveryMs: 0 } });
    const name = room();
    // A writes one stroke (fits), then a second (over the limit): A is closed.
    const a = await open(p, name);
    const closedA = closeCode(a);
    a.send(updateMessage());
    a.send(updateMessage());
    expect(await closedA).toBe(CLOSE.tooMuch.code);
    const server = docs.get(name)!;
    expect(server.getArray('strokes').length).toBe(2);

    // B joins: asks what the room has and sends an empty diff back, like y-websocket does.
    const b = await open(p, name);
    const empty = Y.encodeStateAsUpdate(new Y.Doc());
    b.send(SYNC_STEP_1);
    b.send(Buffer.from([0, 1, empty.length, ...empty]));
    // Then deletes a stroke, which makes the room smaller.
    const local = new Y.Doc();
    Y.applyUpdate(local, Y.encodeStateAsUpdate(server));
    const before = Y.encodeStateVector(local);
    local.getArray('strokes').delete(0, 1);
    const del = Y.encodeStateAsUpdate(local, before);
    b.send(Buffer.from([0, 2, del.length, ...del]));
    await vi.waitFor(() => expect(server.getArray('strokes').length).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(b.readyState).toBe(WebSocket.OPEN);
  });

  it("refuses too many presence ids before applying them: the room's others never see them", async () => {
    const p = await start({});
    const name = room();
    const peer = await open(p, name);
    await accepted(peer);
    const seen: number[] = [];
    peer.on('message', (data: Buffer) => seen.push(data[0]!));
    const bad = await open(p, name);
    const closed = closeCode(bad);
    bad.send(awarenessMessage(5));
    expect(await closed).toBe(CLOSE.tooMuch.code);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(seen.filter((type) => type === 1)).toEqual([]);
  });

  it("lets a connection's first write through whatever its size (a reconnecting tab's whole drawing)", async () => {
    const p = await start({ limits: { maxDocBytesPerWindow: 10 } });
    const ws = await open(p, room());
    ws.send(updateMessage());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it('closes a connection that sends too many bytes of the other known types', async () => {
    const p = await start({ limits: { maxOtherBytesPerWindow: 100 } });
    const ws = await open(p, room());
    const closed = closeCode(ws);
    for (let i = 0; i < 3; i += 1) ws.send(Buffer.concat([Buffer.from([2]), Buffer.alloc(50)]));
    expect(await closed).toBe(CLOSE.tooMuch.code);
  });

  it('refuses a big write that would take the room past its limit before it lands', async () => {
    const p = await start({ limits: { maxRoomDocBytes: 6 * 1024 } });
    const name = room();
    const peer = await open(p, name);
    await accepted(peer);
    const seen: number[] = [];
    peer.on('message', (data: Buffer) => seen.push(data[0]!));
    const big = new Y.Doc();
    big.getArray('strokes').push(['x'.repeat(8 * 1024)]);
    const update = Y.encodeStateAsUpdate(big);
    // lib0 length prefix for a number up to 16383: two bytes.
    const message = Buffer.from([0, 2, (update.length & 0x7f) | 0x80, update.length >> 7, ...update]);
    const writer = await open(p, name);
    const closed = closeCode(writer);
    writer.send(message);
    expect(await closed).toBe(CLOSE.tooMuch.code);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(docs.get(name)!.getArray('strokes').length).toBe(0);
    expect(seen).toEqual([]); // nothing was passed on to the peer
  });

  it('measures a room that is over its limit at most once per interval', async () => {
    const p = await start({ limits: { maxRoomDocBytes: 60, measureEveryMs: 60_000, measureAfterBytes: 1_000_000 } });
    const name = room();
    const a = await open(p, name);
    a.send(updateMessage());
    a.send(updateMessage()); // now over the limit, but not measured again yet: no close
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(docs.get(name)!.getArray('strokes').length).toBe(2);
    expect(a.readyState).toBe(WebSocket.OPEN);
  });

  it('refuses a message of an unknown type, or a type byte lib0 would read as more than one byte', async () => {
    const p = await start({});
    for (const bad of [Buffer.from([7, 0]), Buffer.from([0x81, 0x00, 3, 1, 1, 1]), Buffer.from([0, 9, 0])]) {
      const ws = await open(p, room());
      const closed = closeCode(ws);
      ws.send(bad);
      expect(await closed).toBe(CLOSE.tooMuch.code);
    }
  });

  // A sync update message for any update size (lib0 variable-length length prefix).
  function syncUpdate(update: Uint8Array): Buffer {
    const length: number[] = [];
    let n = update.length;
    while (n > 0x7f) {
      length.push((n & 0x7f) | 0x80);
      n = Math.floor(n / 128);
    }
    length.push(n);
    return Buffer.from([0, 2, ...length, ...update]);
  }

  it('refuses an update that depends on changes the server never saw, and keeps none of it', async () => {
    const p = await start({});
    const name = room();
    const ws = await open(p, name);
    await accepted(ws);
    const local = new Y.Doc();
    local.getArray('strokes').push(['first']);
    const after = Y.encodeStateVector(local);
    local.getArray('strokes').push(['second '.repeat(100)]);
    const gap = Y.encodeStateAsUpdate(local, after); // the second change only
    const closed = closeCode(ws);
    ws.send(syncUpdate(gap));
    expect(await closed).toBe(CLOSE.tooMuch.code);
    const server = docs.get(name)!;
    expect(server.store.pendingStructs).toBeNull();
    expect(Y.encodeStateAsUpdate(server).length).toBeLessThan(10);
  });

  it("lets an honest long stroke in when the room's estimate is high only because of deleted strokes", async () => {
    const p = await start({ limits: { maxRoomDocBytes: 20_000, measureEveryMs: 0 } });
    const name = room();
    const ws = await open(p, name);
    await accepted(ws);
    const local = new Y.Doc();
    const strokes = local.getArray<string>('strokes');
    const send = (change: () => void) => {
      const before = Y.encodeStateVector(local);
      change();
      ws.send(syncUpdate(Y.encodeStateAsUpdate(local, before)));
    };
    send(() => strokes.push(['a'.repeat(15_000)]));
    send(() => strokes.delete(0, 1));
    send(() => strokes.push(['b'.repeat(15_000)]));
    await vi.waitFor(() => expect(docs.get(name)!.getArray('strokes').toArray()).toEqual(['b'.repeat(15_000)]));
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it('closes a connection that keeps asking for the whole room', async () => {
    const p = await start({ limits: { maxSyncRequestsPerWindow: 3 } });
    const ws = await open(p, room());
    const closed = closeCode(ws);
    for (let i = 0; i < 5; i += 1) ws.send(SYNC_STEP_1);
    expect(await closed).toBe(CLOSE.tooMuch.code);
  });

  it('refuses all but tiny writes in a room measured over its limit', async () => {
    const p = await start({ limits: { maxRoomDocBytes: 60, measureEveryMs: 0 } });
    const name = room();
    const a = await open(p, name);
    const closedA = closeCode(a);
    a.send(updateMessage());
    a.send(updateMessage()); // over the limit now: A is closed, the room is marked over
    expect(await closedA).toBe(CLOSE.tooMuch.code);
    const b = await open(p, name);
    const closedB = closeCode(b);
    const local = new Y.Doc();
    local.getArray('strokes').push(['y'.repeat(300)]);
    b.send(syncUpdate(Y.encodeStateAsUpdate(local)));
    expect(await closedB).toBe(CLOSE.tooMuch.code);
    expect(docs.get(name)!.getArray('strokes').length).toBe(2);
  });

  it('takes normal strokes again once deletes bring an over-limit room back under', async () => {
    // Measured after 100 bytes of writes or 200 ms: a small delete within 200 ms isn't measured, so
    // the room still counts as over; the next big write re-measures it first (stillOver) and lands.
    const p = await start({ limits: { maxRoomDocBytes: 1000, measureEveryMs: 200, measureAfterBytes: 100 } });
    const name = room();
    const server = () => docs.get(name)!;
    const stroke = (text: string) => {
      const d = new Y.Doc();
      d.getArray('strokes').push([text]);
      return syncUpdate(Y.encodeStateAsUpdate(d));
    };
    // A draws two 600-byte strokes: over the limit, A is closed and the room is marked over.
    const a = await open(p, name);
    const closedA = closeCode(a);
    a.send(stroke('x'.repeat(600)));
    a.send(stroke('y'.repeat(600)));
    expect(await closedA).toBe(CLOSE.tooMuch.code);
    // B deletes both, then draws a 400-byte stroke (over the 256 bytes an over-limit room takes).
    const b = await open(p, name);
    const local = new Y.Doc();
    Y.applyUpdate(local, Y.encodeStateAsUpdate(server()));
    let before = Y.encodeStateVector(local);
    local.getArray('strokes').delete(0, 2);
    b.send(syncUpdate(Y.encodeStateAsUpdate(local, before)));
    await vi.waitFor(() => expect(server().getArray('strokes').length).toBe(0));
    await new Promise((resolve) => setTimeout(resolve, 250));
    before = Y.encodeStateVector(local);
    local.getArray('strokes').push(['z'.repeat(400)]);
    b.send(syncUpdate(Y.encodeStateAsUpdate(local, before)));
    await vi.waitFor(() => expect(server().getArray('strokes').length).toBe(1));
    expect(b.readyState).toBe(WebSocket.OPEN);
  });

  it("refuses a connection's messages while too many of the server's replies to it are unread", async () => {
    // A limit below zero: as if the queue were always too full.
    const p = await start({ limits: { maxBufferedBytes: -1 } });
    const ws = await open(p, room());
    const closed = closeCode(ws);
    ws.send(SYNC_STEP_1);
    expect(await closed).toBe(CLOSE.tooMuch.code);
  });

  it('closes an address that keeps opening connections', async () => {
    const p = await start({ limits: { attemptsPerIpPerMinute: 2 }, clientIp: () => '1.2.3.4' });
    (await open(p, room())).close();
    (await open(p, room())).close();
    expect(await closeCode(await open(p, room()))).toBe(CLOSE.tooManyFromIp.code);
  });

  it('closes a connection that sends one oversized presence message, or too many presence bytes', async () => {
    const p = await start({ limits: { maxAwarenessMessageBytes: 30, maxAwarenessBytesPerWindow: 1_000_000 } });
    const big = await open(p, room());
    const closedBig = closeCode(big);
    // A valid presence update for one id whose state is just too long.
    const json = Buffer.from(`{"a":"${'x'.repeat(60)}"}`);
    const update = [1, 1, 1, json.length, ...json];
    big.send(Buffer.from([1, update.length, ...update]));
    expect(await closedBig).toBe(CLOSE.tooMuch.code);

    const q = await start({ limits: { maxAwarenessBytesPerWindow: 100 } });
    const chatty = await open(q, room());
    const closedChatty = closeCode(chatty);
    for (let i = 0; i < 20; i += 1) chatty.send(awarenessMessage(1));
    expect(await closedChatty).toBe(CLOSE.tooMuch.code);
  });

  it('refuses an address that creates too many new rooms, but lets it join existing ones', async () => {
    const p = await start({ limits: { newRoomsPerIpPerHour: 2 }, clientIp: () => '1.2.3.4' });
    const first = room();
    await open(p, first);
    await open(p, room());
    expect(await closeCode(await open(p, room()))).toBe(CLOSE.tooManyNewRooms.code);
    expect(await accepted(await open(p, first))).toBe(true);
  });

  it('refuses an address a new room while it has created too many live ones, and lets it again once one expires', async () => {
    let ip = '1.2.3.4';
    const p = await start({ limits: { liveRoomsPerIp: 2 }, clientIp: () => ip });
    const first = room();
    await open(p, first);
    await open(p, room());
    expect(await closeCode(await open(p, room()))).toBe(CLOSE.tooManyNewRooms.code);
    expect(await accepted(await open(p, first))).toBe(true); // joining is fine
    ip = '5.6.7.8';
    expect(await accepted(await open(p, room()))).toBe(true); // other addresses are not affected
    ip = '1.2.3.4';
    docs.delete(first); // as room expiry does
    expect(await accepted(await open(p, room()))).toBe(true);
  });

  it('closes a connection that claims more presence ids than one tab has', async () => {
    const p = await start({ limits: { maxAwarenessIdsPerConn: 4 } });
    const ok = await open(p, room());
    ok.send(awarenessMessage(4));
    const bad = await open(p, room());
    const closed = closeCode(bad);
    bad.send(awarenessMessage(5));
    expect(await closed).toBe(CLOSE.tooMuch.code);
    expect(ok.readyState).toBe(WebSocket.OPEN);
  });
});

describe('telemetry', () => {
  let n = 0;
  const room = () => `telemetry-${Date.now()}-${++n}`;
  const servers: Array<{ http: Server; wss: WebSocketServer }> = [];
  const sockets: WebSocket[] = [];
  afterEach(async () => {
    sockets.splice(0).forEach((c) => c.terminate());
    for (const s of servers.splice(0)) {
      s.wss.clients.forEach((c) => c.terminate());
      await new Promise<void>((resolve) => s.wss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        s.http.close(() => resolve());
        s.http.closeAllConnections();
      });
    }
  });

  // Records every event the server counts, as [name, label, room].
  function recorder() {
    const events: Array<[string, string | undefined, string | undefined]> = [];
    const event = vi.fn((name: string, label?: string, roomId?: string) => void events.push([name, label, roomId]));
    return { events, telemetry: { event, render: () => '' } as unknown as NonNullable<SyncOptions['telemetry']> };
  }
  async function start(options: SyncOptions, openRoom: (roomId: string) => void = () => {}): Promise<number> {
    const http = createServer();
    servers.push({ http, wss: attachYjsSync(http, openRoom, options) });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    return (http.address() as AddressInfo).port;
  }
  // Opens a connection and waits until it is closed (refused) or has had a moment to be accepted.
  function connect_(p: number, name: string, headers: Record<string, string> = {}): WebSocket {
    const ws = new WebSocket(`ws://127.0.0.1:${p}/${name}`, { headers });
    ws.on('error', () => {});
    sockets.push(ws);
    return ws;
  }
  const opened = (ws: WebSocket) => new Promise<void>((resolve) => ws.once('message', () => resolve())); // the first sync message: the server took us
  const closed = (ws: WebSocket) => new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));

  it('counts a new room and its first connection, and for a second person only the connection', async () => {
    const { events, telemetry } = recorder();
    const p = await start({ telemetry });
    const name = room();
    const first = connect_(p, name);
    await opened(first);
    const second = connect_(p, name);
    await opened(second);
    expect(events).toEqual([
      ['room_created', undefined, undefined],
      ['connection_opened', undefined, undefined],
      ['connection_opened', undefined, undefined],
    ]);
  });

  it.each([
    ['room full', { limits: { perRoom: 1 } }, CLOSE.roomFull.code, 'room-full'],
    ['too many from one address', { limits: { perIp: 1 }, clientIp: () => '9.9.9.9' }, CLOSE.tooManyFromIp.code, 'too-many-connections'],
  ] satisfies Array<[string, SyncOptions, number, string]>)('counts a connection refused for "%s" under the close reason with dashes, with the room', async (_label, options, code, reason) => {
    const { events, telemetry } = recorder();
    const p = await start({ ...options, telemetry });
    const name = room();
    await opened(connect_(p, name));
    expect(await closed(connect_(p, name))).toBe(code);
    expect(events).toContainEqual(['connection_refused', reason, name]);
  });

  it('counts an address that opens too many connections a minute, without a room (it is refused before the room is read)', async () => {
    const { events, telemetry } = recorder();
    const p = await start({ limits: { attemptsPerIpPerMinute: 1 }, clientIp: () => '9.9.9.8', telemetry });
    await opened(connect_(p, room()));
    expect(await closed(connect_(p, room()))).toBe(CLOSE.tooManyFromIp.code);
    expect(events).toContainEqual(['connection_refused', 'too-many-connections', undefined]);
  });

  it('does not count a refused connection as opened', async () => {
    const { events, telemetry } = recorder();
    const p = await start({ limits: { perRoom: 1 }, telemetry });
    const name = room();
    await opened(connect_(p, name));
    await closed(connect_(p, name));
    expect(events.filter(([e]) => e === 'connection_opened')).toHaveLength(1);
    expect(events.filter(([e]) => e === 'room_created')).toHaveLength(1);
  });

  it('counts a connection to an expired room with the reason, so idle and age differ', async () => {
    const { events, telemetry } = recorder();
    let why: 'idle' | 'age' = 'idle';
    const p = await start({ expiryReason: () => why, telemetry });
    const idle = room();
    await closed(connect_(p, idle));
    why = 'age';
    const old = room();
    await closed(connect_(p, old));
    expect(events).toEqual([
      ['connection_refused', 'room-expired', idle],
      ['connection_refused', 'room-too-old', old],
    ]);
  });

  it('counts a new room without a pass as "room-not-open", and does not count a room created', async () => {
    const { events, telemetry } = recorder();
    const p = await start({ newRoomAllowed: () => false, telemetry });
    const name = room();
    await closed(connect_(p, name));
    expect(events).toEqual([['connection_refused', 'room-not-open', name]]);
  });

  it('counts a new room when the server holds the most rooms as "server-full"', async () => {
    const { events, telemetry } = recorder();
    const p = await start({ limits: { maxRooms: 0 }, telemetry });
    const name = room();
    await closed(connect_(p, name));
    expect(events).toEqual([['connection_refused', 'server-full', name]]);
  });

  it('counts a refused new room (too many new rooms) without counting room_created', async () => {
    const { events, telemetry } = recorder();
    const p = await start({ limits: { newRoomsPerIpPerHour: 1 }, clientIp: () => '9.9.9.7', telemetry });
    await opened(connect_(p, room()));
    const name = room();
    await closed(connect_(p, name));
    expect(events).toContainEqual(['connection_refused', 'too-many-new-rooms', name]);
    expect(events.filter(([e]) => e === 'room_created')).toHaveLength(1);
  });

  it('counts a page from another origin as "origin"', async () => {
    const { events, telemetry } = recorder();
    const p = await start({ allowedOrigins: ['http://ok.test'], telemetry });
    await new Promise<void>((resolve) => connect_(p, room(), { Origin: 'http://evil.test' }).once('close', () => resolve()));
    expect(events).toEqual([['connection_refused', 'origin', undefined]]);
  });

  it('counts a room id the web app would never make as "bad-room-id", with no room in the event', async () => {
    const { events, telemetry } = recorder();
    const p = await start({ telemetry });
    await closed(connect_(p, 'Not-A-Valid-Room'));
    expect(events).toEqual([['connection_refused', 'bad-room-id', undefined]]);
  });

  it('counts a connection dropped when opening its room throws as "error", with the room', async () => {
    const { events, telemetry } = recorder();
    const p = await start({ telemetry }, () => {
      throw new Error('boom');
    });
    const name = room();
    await closed(connect_(p, name));
    expect(events).toContainEqual(['connection_refused', 'error', name]);
  });

  it('keeps y-websocket from printing unreadable messages, counts them, and cuts the connection after maxBadMessages', async () => {
    const print = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { events, telemetry } = recorder();
    const p = await start({ telemetry, limits: { maxBadMessages: 3 } });
    const name = room();
    const ws = connect_(p, name);
    await opened(ws);
    const done = closed(ws);
    // A presence message that says 5 bytes follow but has 1: it passes our checks (it claims one
    // person), and y-websocket can't read it.
    for (let i = 0; i < 3; i += 1) ws.send(Buffer.from([1, 5, 1]));
    expect(await done).toBe(CLOSE.tooMuch.code);
    expect(events.filter(([e]) => e === 'bad_message')).toEqual([
      ['bad_message', undefined, name],
      ['bad_message', undefined, name],
      ['bad_message', undefined, name],
    ]);
    expect(events).toContainEqual(['connection_cut', 'too-much-data', name]);
    expect(print).not.toHaveBeenCalled();
    print.mockRestore();
  });

  it("still logs our own text printed during y-websocket's handler, and does not count it as unreadable", async () => {
    const print = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { events, telemetry } = recorder();
    const p = await start({ telemetry });
    const name = room();
    const ws = connect_(p, name);
    await opened(ws);
    // A server-side observer that logs while y-websocket applies a write.
    docs.get(name)?.on('update', () => console.error('observer says hi'));
    const local = new Y.Doc();
    local.getArray('strokes').push([{ kind: 'stroke', id: 'x' }]);
    const update = Y.encodeStateAsUpdate(local);
    ws.send(Buffer.from([0, 2, update.length, ...update]));
    await vi.waitFor(() => expect(print).toHaveBeenCalledWith('observer says hi'));
    expect(events.filter(([e]) => e === 'bad_message')).toEqual([]);
    print.mockRestore();
    ws.close();
  });

  it('counts a connection cut for sending too much as "too-much-data", with the room', async () => {
    const { events, telemetry } = recorder();
    const p = await start({ limits: { maxBufferedBytes: -1 }, telemetry });
    const name = room();
    const ws = connect_(p, name);
    await opened(ws);
    const done = closed(ws);
    ws.send(Buffer.from([0, 0, 1, 0]));
    expect(await done).toBe(CLOSE.tooMuch.code);
    expect(events).toContainEqual(['connection_cut', 'too-much-data', name]);
  });

  it('counts a socket that broke without closing as dropped, and a normal close as nothing', async () => {
    const { events, telemetry } = recorder();
    const p = await start({ telemetry });
    // 1000 (done) and 1001 (going away: what a browser sends when the tab closes) are normal.
    for (const code of [1000, 1001]) {
      const polite = connect_(p, room());
      await opened(polite);
      polite.close(code);
      await closed(polite);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events.filter(([e]) => e === 'connection_dropped')).toHaveLength(0);

    const broken = connect_(p, room());
    await opened(broken);
    broken.terminate(); // no closing handshake: the server sees code 1006
    await vi.waitFor(() => expect(events.filter(([e]) => e === 'connection_dropped')).toHaveLength(1));
  });

  it('works without a telemetry option', async () => {
    const p = await start({});
    await opened(connect_(p, room()));
  });
});
