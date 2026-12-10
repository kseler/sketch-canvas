import { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';
import { JOB_MAP } from '../lib/jobs';
import { ROOM_META_MAP } from '../lib/roomTitle';
import { createStrokeUndo } from '../lib/undo';
import type { Stroke } from '../types';
import { reportProblem } from '../lib/report';
import { roomPassFor } from '../lib/roomPass';
import { closeReason, type RoomClosed } from './closeReason';
import { syncServerUrl } from './serverUrl';

// Awareness: short-lived per-person state (name, cursor, stroke in progress). Unlike the document,
// it has no history and disappears when the person leaves.
export type Awareness = WebsocketProvider['awareness'];

// The connection, as the top bar shows it: 'connecting' until the room has synced once, 'online'
// while connected and synced, 'reconnecting' after that until it is back and synced again.
export type Connection = 'connecting' | 'online' | 'reconnecting';

export type Room = {
  name: string;
  doc: Y.Doc;
  strokes: Y.Array<Stroke>;
  // Generated pictures, written by the server. Unknown until checked (see lib/images.ts).
  images: Y.Array<unknown>;
  // The room's generation job, written by the server. Unknown until checked (see lib/jobs.ts).
  job: Y.Map<unknown>;
  awareness: Awareness;
  // Room details anyone in the room may change: its name (lib/roomTitle.ts).
  meta: Y.Map<unknown>;
  // Undo and redo of this tab's own drawing (lib/undo.ts).
  undo: Y.UndoManager;
  // Set when the server closed the room for good (full, expired, too much data...): the tab stops
  // reconnecting. `subscribeClosed` is for useSyncExternalStore.
  closed: () => RoomClosed | null;
  subscribeClosed: (listener: () => void) => () => void;
  // How the connection is (see Connection). `subscribeClosed` also tells about its changes.
  connection: () => Connection;
  destroy: () => void;
};

const WS_URL = syncServerUrl(import.meta.env.VITE_WS_URL, import.meta.env.DEV, window.location);
// Reported to the server (lib/report.ts): no connection this long after joining, or this many
// failed tries in a row to get a lost connection back (each new connection starts the count over).
export const UNREACHABLE_AFTER_MS = 15_000;
export const DROPS_BEFORE_REPORT = 5;

// Join (or create) a room. Everyone in the same room shares one Yjs document.
export function joinRoom(name: string): Room {
  const doc = new Y.Doc();
  // The room pass, if this tab started the room with bot checks on: lets the server create it.
  const pass = roomPassFor(name);
  const provider = new WebsocketProvider(WS_URL, name, doc, pass ? { params: { pass } } : {});
  const strokes = doc.getArray<Stroke>('strokes');
  const images = doc.getArray<unknown>('images');
  const job = doc.getMap<unknown>(JOB_MAP);
  const meta = doc.getMap<unknown>(ROOM_META_MAP);
  const undo = createStrokeUndo(strokes);

  // The server closed us with one of its own codes: stop reconnecting (it would refuse again) and
  // tell the screen why.
  let closed: RoomClosed | null = null;
  const listeners = new Set<() => void>();
  let connection: Connection = 'connecting';
  const refreshConnection = () => {
    const next: Connection = provider.wsconnected && provider.synced ? 'online' : connection === 'connecting' ? 'connecting' : 'reconnecting';
    if (next === connection) return;
    connection = next;
    listeners.forEach((listener) => listener());
  };
  provider.on('sync', refreshConnection);

  // Connection problems the server can't see: never reached, or lost again and again.
  let connected = false;
  let drops = 0;
  provider.on('status', ({ status }) => {
    refreshConnection();
    if (status !== 'connected') return;
    connected = true;
    drops = 0;
  });
  const unreachable = setTimeout(() => {
    if (!connected && !closed) reportProblem('ws-unreachable');
  }, UNREACHABLE_AFTER_MS);

  provider.on('connection-close', (event) => {
    const reason = closeReason(event?.code);
    if (!reason && connected && !closed) {
      drops += 1;
      if (drops === DROPS_BEFORE_REPORT) reportProblem('reconnect-loop');
    }
    if (!reason || closed) return;
    closed = reason;
    provider.shouldConnect = false;
    // Also stops syncing with this browser's other tabs (y-websocket's BroadcastChannel). After this
    // close has finished.
    queueMicrotask(() => provider.disconnect());
    listeners.forEach((listener) => listener());
  });

  // No leave handler: when the page closes, the server removes our presence as soon as the socket
  // closes. (Closing one of several tabs of the room in one browser can leave that tab visible
  // until the 30s awareness timeout; accepted.)
  return {
    name,
    doc,
    strokes,
    images,
    job,
    awareness: provider.awareness,
    meta,
    undo,
    closed: () => closed,
    connection: () => connection,
    subscribeClosed: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy: () => {
      clearTimeout(unreachable);
      undo.destroy();
      provider.destroy();
      doc.destroy();
    },
  };
}
