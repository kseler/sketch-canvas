// Why the server closed this tab's room connection for good. The server's codes are in
// apps/server/src/sync.ts (CLOSE), which the web app can't import; the numbers below match it.
// 4000-4099 are ours: the tab stops reconnecting and says why. Any other close (network, restart)
// reconnects as before.

export type RoomClosed = { message: string; newRoomHelps: boolean };

const REASONS: Record<number, RoomClosed> = {
  4001: { message: 'This room is full: 5 people at most.', newRoomHelps: true },
  4002: { message: 'Too many rooms are open from your network. Close some tabs and reload.', newRoomHelps: false },
  4003: { message: 'This room has too much data and was closed.', newRoomHelps: true },
  4004: { message: 'The server is full right now. Try again later.', newRoomHelps: false },
  4005: { message: 'Too many new rooms from your network. Try again later.', newRoomHelps: false },
  4006: { message: 'This room expired after an hour without drawing.', newRoomHelps: true },
  4007: { message: 'This room closed after 24 hours.', newRoomHelps: true },
  // The room isn't open on the server, and this tab can't open it (no pass from the bot check).
  4008: { message: 'This room is not open anymore.', newRoomHelps: true },
};

// 1009: the server refused a message as too big. A tab whose drawing is bigger than the server
// takes would send it again on every reconnect, so it stops too.
const TOO_BIG: RoomClosed = { message: 'This drawing is too large for the server.', newRoomHelps: true };

export function closeReason(code: number | undefined): RoomClosed | null {
  if (code === 1009) return TOO_BIG;
  if (code === undefined || code < 4000 || code > 4099) return null;
  return REASONS[code] ?? { message: 'The server closed this room.', newRoomHelps: true };
}
