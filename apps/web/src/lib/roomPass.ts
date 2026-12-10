// The pass that lets this tab create its room on the room server when bot checks are on (from
// POST /api/rooms; apps/server/src/botCheck.ts). Kept for this tab's session, so a reload, or a
// reconnect after a server restart, can create the room again. Other tabs join the existing room
// and need none.

const PREFIX = 'sketch-canvas:room-pass:';

export function rememberRoomPass(roomId: string, pass: string): void {
  try {
    sessionStorage.setItem(PREFIX + roomId, pass);
  } catch {
    // storage blocked (private mode): this tab can still create the room now, just not after a restart
  }
}

export function roomPassFor(roomId: string): string | null {
  try {
    const pass = sessionStorage.getItem(PREFIX + roomId);
    return pass && pass.length <= 100 ? pass : null;
  } catch {
    return null;
  }
}
