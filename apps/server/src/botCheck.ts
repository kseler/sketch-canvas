import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';

// Bot checks with Cloudflare Turnstile: a second layer on top of the per-address limits, against
// scripts that create rooms or generate in bulk. The browser solves a (usually invisible) Turnstile
// challenge and sends the token it gets; the server asks Cloudflare whether it is valid. Used for
// Generate (each request carries a token) and for new rooms (POST /api/rooms checks a token and
// hands out a room pass, which the room server asks for before it creates a room).
// Off unless both keys are set (TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY): local development works
// without them.

export const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
// Tokens are at most 2048 characters (Cloudflare's docs).
export const MAX_TOKEN_LENGTH = 2048;
// A room pass lets its tab create (and, after a server restart, re-create) its room for a day, as
// long as a room may live (roomExpiry.ts MAX_AGE_MS).
export const ROOM_PASS_MS = 24 * 60 * 60 * 1000;
// Every check calls Cloudflare, so the checks themselves are limited: per address (failed ones
// count too), and in flight at once over the whole server. Past either, the answer is no.
export const CHECK_LIMITS = { perAddressPerMinute: 10, inFlight: 20 };
// Tokens already sent to Cloudflare, so one solved challenge can't be replayed in the moment before
// Cloudflare marks it used. Kept as long as a token lives (5 minutes), and a few thousand at most.
const SEEN_TOKEN_MS = 10 * 60 * 1000;
const MAX_SEEN_TOKENS = 5000;

export type BotCheckConfig = { siteKey: string; secret: string };
export type BotAction = 'room' | 'generate';

export type BotCheck = {
  // Whether Cloudflare accepts the token for this action. False on any doubt, including Cloudflare
  // not answering in time: the action is refused rather than let through unchecked.
  verify(token: string, action: BotAction, ip?: string): Promise<boolean>;
  // A new room's id and the pass that lets its tab create it.
  newRoom(): { roomId: string; pass: string };
  roomPassValid(pass: string | null | undefined, roomId: string): boolean;
};

export function readBotCheckConfig(env: Record<string, string | undefined>): BotCheckConfig | null {
  const siteKey = env.TURNSTILE_SITE_KEY?.trim();
  const secret = env.TURNSTILE_SECRET_KEY?.trim();
  if (!siteKey && !secret) return null;
  if (!siteKey || !secret) throw new Error('Set both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY, or neither.');
  // A test secret accepts any token: fine on localhost, never on the real site.
  if (TEST_SECRETS.has(secret) && (env.NODE_ENV === 'production' || env.FLY_APP_NAME)) {
    throw new Error("TURNSTILE_SECRET_KEY is one of Cloudflare's test secrets: set the real one.");
  }
  return { siteKey, secret };
}

// Cloudflare's test secrets answer without an action and with hostname example.com, so those two
// checks are skipped for them (they only ever run in development and tests).
const TEST_SECRETS = new Set(['1x0000000000000000000000000000000AA', '2x0000000000000000000000000000000AA', '3x0000000000000000000000000000000AA']);

type SiteverifyReply = { success?: unknown; action?: unknown; hostname?: unknown; 'error-codes'?: unknown };

export function createBotCheck({
  secret,
  hostnames,
  fetch: fetchFn = fetch,
  timeoutMs = 8000,
  now = Date.now,
  limits = CHECK_LIMITS,
}: {
  secret: string;
  // The page's own hostnames (from ALLOWED_ORIGINS): a token solved on another site is refused.
  hostnames: readonly string[];
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  limits?: typeof CHECK_LIMITS;
}): BotCheck {
  const testing = TEST_SECRETS.has(secret);
  let inFlight = 0;
  const attempts = new Map<string, number[]>();
  const seen = new Map<string, number>(); // token hash → when it may be forgotten

  // Whether this address may ask for another check now (and counts this one).
  function addressAllowed(ip: string | undefined, at: number): boolean {
    if (ip === undefined) return true;
    if (attempts.size > 10_000) for (const [key, times] of attempts) if (times.every((t) => at - t >= 60_000)) attempts.delete(key);
    const recent = (attempts.get(ip) ?? []).filter((t) => at - t < 60_000);
    const allowed = recent.length < limits.perAddressPerMinute;
    if (allowed) recent.push(at); // a refused call isn't stored: a flood can't grow the list
    attempts.set(ip, recent);
    return allowed;
  }

  // True the first time a token comes by; false for a repeat.
  function firstUse(token: string, at: number): boolean {
    for (const [hash, until] of seen) {
      if (until > at && seen.size <= MAX_SEEN_TOKENS) break; // oldest first: the rest are newer
      seen.delete(hash);
    }
    const hash = createHash('sha256').update(token).digest('base64url');
    if (seen.has(hash)) return false;
    seen.set(hash, at + SEEN_TOKEN_MS);
    return true;
  }
  // The room-pass signing key, derived from the Turnstile secret: no extra secret to manage, and it
  // survives restarts (passes stay valid) because the secret does.
  const passKey = createHash('sha256').update(`sketch-canvas room pass\n${secret}`).digest();
  const sign = (roomId: string, expires: number) => createHmac('sha256', passKey).update(`${roomId}\n${expires}`).digest('base64url');

  return {
    async verify(token, action, ip) {
      if (!token || token.length > MAX_TOKEN_LENGTH) return false;
      const at = now();
      if (inFlight >= limits.inFlight || !addressAllowed(ip, at) || !firstUse(token, at)) return false;
      inFlight += 1;
      try {
        const res = await fetchFn(SITEVERIFY_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ secret, response: token, ...(ip ? { remoteip: ip } : {}) }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return refuse(`HTTP ${res.status}`);
        const reply = (await res.json()) as SiteverifyReply;
        if (reply.success !== true) return refuse(`error codes ${JSON.stringify(reply['error-codes'] ?? [])}`);
        if (testing) return true;
        if (reply.action !== action) return refuse(`action ${JSON.stringify(reply.action)}`);
        if (typeof reply.hostname !== 'string' || !hostnames.includes(reply.hostname)) return refuse(`hostname ${JSON.stringify(reply.hostname)}`);
        return true;
      } catch (error) {
        // unreachable, timed out, or not JSON: refuse
        return refuse(error instanceof Error ? error.name : 'unknown error');
      } finally {
        inFlight -= 1;
      }

      // Logged so a wrong key or hostname shows up in the server log. Never the token or the secret.
      function refuse(why: string): false {
        console.warn(`bot check (${action}) refused: ${why.slice(0, 200)}`);
        return false;
      }
    },

    newRoom() {
      const roomId = newRoomId();
      const expires = now() + ROOM_PASS_MS;
      return { roomId, pass: `${expires}.${sign(roomId, expires)}` };
    },

    roomPassValid(pass, roomId) {
      if (!pass || pass.length > 100) return false;
      const [expiresText, signature, extra] = pass.split('.');
      if (extra !== undefined || !expiresText || !signature || !/^\d{1,15}$/.test(expiresText)) return false;
      const expires = Number(expiresText);
      if (expires <= now() || expires > now() + ROOM_PASS_MS) return false;
      const expected = Buffer.from(sign(roomId, expires));
      const given = Buffer.from(signature);
      return given.length === expected.length && timingSafeEqual(given, expected);
    },
  };
}

// The same shape the web app makes (apps/web/src/lib/roomId.ts): 10 characters, lowercase letters
// and digits.
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
function newRoomId(): string {
  let id = '';
  for (let i = 0; i < 10; i += 1) id += ALPHABET[randomInt(ALPHABET.length)];
  return id;
}

// The hostnames of the allowed origins, for the token's hostname check.
export function hostnamesOf(origins: readonly string[]): string[] {
  return origins.map((origin) => new URL(origin).hostname);
}
