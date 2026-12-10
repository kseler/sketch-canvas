import { describe, expect, it, vi } from 'vitest';
import { CHECK_LIMITS, createBotCheck, hostnamesOf, MAX_TOKEN_LENGTH, readBotCheckConfig, ROOM_PASS_MS, SITEVERIFY_URL } from './botCheck';
import { ROOM_ID } from './roomId';

const SECRET = 'real-secret';
const answer = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

function check(fetchMock: ReturnType<typeof answer>, options: { secret?: string; now?: () => number } = {}) {
  return createBotCheck({ secret: options.secret ?? SECRET, hostnames: ['sketch.fly.dev'], fetch: fetchMock, ...(options.now ? { now: options.now } : {}) });
}

describe('readBotCheckConfig', () => {
  it('is off with neither key, on with both, and refuses just one', () => {
    expect(readBotCheckConfig({})).toBeNull();
    expect(readBotCheckConfig({ TURNSTILE_SITE_KEY: ' site ', TURNSTILE_SECRET_KEY: ' secret ' })).toEqual({ siteKey: 'site', secret: 'secret' });
    expect(() => readBotCheckConfig({ TURNSTILE_SITE_KEY: 'site' })).toThrow(/both/);
    expect(() => readBotCheckConfig({ TURNSTILE_SECRET_KEY: 'secret' })).toThrow(/both/);
  });
});

describe('verify', () => {
  it("asks Cloudflare with the secret, the token and the client's address", async () => {
    const fetchMock = answer({ success: true, action: 'generate', hostname: 'sketch.fly.dev' });
    expect(await check(fetchMock).verify('tok', 'generate', '1.2.3.4')).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(SITEVERIFY_URL, expect.objectContaining({ method: 'POST' }));
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string) as unknown;
    expect(body).toEqual({ secret: SECRET, response: 'tok', remoteip: '1.2.3.4' });
  });

  it.each([
    ['Cloudflare says no', { success: false }],
    ['success is anything but true', { success: 'true', action: 'generate', hostname: 'sketch.fly.dev' }],
    ['the token was made for another action', { success: true, action: 'room', hostname: 'sketch.fly.dev' }],
    ['the token was solved on another site', { success: true, action: 'generate', hostname: 'evil.example' }],
    ['the answer has no hostname', { success: true, action: 'generate' }],
  ])('refuses when %s', async (_label, reply) => {
    expect(await check(answer(reply)).verify('tok', 'generate')).toBe(false);
  });

  it('refuses, without asking, an empty or oversized token', async () => {
    const fetchMock = answer({ success: true });
    expect(await check(fetchMock).verify('', 'room')).toBe(false);
    expect(await check(fetchMock).verify('x'.repeat(MAX_TOKEN_LENGTH + 1), 'room')).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses when Cloudflare is unreachable, answers an error, or not JSON (fail closed)', async () => {
    const down = vi.fn(async () => Promise.reject(new TypeError('network')));
    expect(await check(down as unknown as ReturnType<typeof answer>).verify('tok', 'room')).toBe(false);
    expect(await check(answer({ success: true }, 500)).verify('tok', 'room')).toBe(false);
    const html = vi.fn(async () => new Response('<html>', { status: 200 }));
    expect(await check(html).verify('tok', 'room')).toBe(false);
  });

  it("skips the action and hostname checks only for Cloudflare's test secret (its answers have neither)", async () => {
    const testReply = answer({ success: true, hostname: 'example.com' });
    expect(await check(testReply, { secret: '1x0000000000000000000000000000000AA' }).verify('tok', 'room')).toBe(true);
    expect(await check(testReply).verify('tok', 'room')).toBe(false);
  });
});

describe('room passes', () => {
  const at = (t: number) => () => t;

  it('gives a fresh, valid room id with a pass that opens that room only', () => {
    const c = check(answer({}), { now: at(1000) });
    const { roomId, pass } = c.newRoom();
    expect(roomId).toMatch(ROOM_ID);
    expect(roomId).toHaveLength(10);
    expect(c.roomPassValid(pass, roomId)).toBe(true);
    expect(c.roomPassValid(pass, 'another-room')).toBe(false);
    expect(c.newRoom().roomId).not.toBe(roomId);
  });

  it('stays valid for a day (and after a restart: same secret), then expires', () => {
    const { roomId, pass } = check(answer({}), { now: at(1000) }).newRoom();
    expect(check(answer({}), { now: at(1000 + ROOM_PASS_MS - 1) }).roomPassValid(pass, roomId)).toBe(true);
    expect(check(answer({}), { now: at(1000 + ROOM_PASS_MS) }).roomPassValid(pass, roomId)).toBe(false);
  });

  it('refuses a pass signed with another secret, a changed expiry, or junk', () => {
    const { roomId, pass } = check(answer({}), { now: at(1000) }).newRoom();
    const other = check(answer({}), { secret: 'other-secret', now: at(1000) });
    expect(other.roomPassValid(pass, roomId)).toBe(false);
    const [expires, signature] = pass.split('.');
    const c = check(answer({}), { now: at(1000) });
    expect(c.roomPassValid(`${Number(expires) + 1}.${signature}`, roomId)).toBe(false);
    for (const junk of [null, undefined, '', 'x', `${expires}`, `${pass}.extra`, 'a'.repeat(200), `abc.${signature}`]) {
      expect(c.roomPassValid(junk, roomId)).toBe(false);
    }
  });

  it('refuses a pass that claims to last longer than a day, even signed (made with a clock far ahead)', () => {
    const later = check(answer({}), { now: at(1000 + ROOM_PASS_MS * 10) });
    const { roomId, pass } = later.newRoom();
    expect(later.roomPassValid(pass, roomId)).toBe(true);
    expect(check(answer({}), { now: at(1000) }).roomPassValid(pass, roomId)).toBe(false);
  });
});

describe('hostnamesOf', () => {
  it('turns allowed origins into hostnames', () => {
    expect(hostnamesOf(['https://sketch.fly.dev', 'http://localhost:5173'])).toEqual(['sketch.fly.dev', 'localhost']);
  });
});

describe('limits on the checks themselves (each one calls Cloudflare)', () => {
  const ok = () => answer({ success: true, action: 'room', hostname: 'sketch.fly.dev' });

  it('allows 10 checks a minute per address, failed ones included, then says no without asking', async () => {
    let t = 0;
    const fetchMock = ok();
    const c = createBotCheck({ secret: SECRET, hostnames: ['sketch.fly.dev'], fetch: fetchMock, now: () => t });
    for (let i = 0; i < CHECK_LIMITS.perAddressPerMinute; i += 1) expect(await c.verify(`tok-${i}`, 'room', '1.2.3.4')).toBe(true);
    expect(await c.verify('tok-x', 'room', '1.2.3.4')).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(CHECK_LIMITS.perAddressPerMinute);
    expect(await c.verify('tok-y', 'room', '5.6.7.8')).toBe(true); // other addresses are not affected
    t = 60_000;
    expect(await c.verify('tok-z', 'room', '1.2.3.4')).toBe(true); // a minute later, again
  });

  it('says no, without asking, while 20 checks are already waiting for Cloudflare', async () => {
    let release = () => {};
    const waiting = new Promise<void>((r) => (release = r));
    const fetchMock = vi.fn(async () => {
      await waiting;
      return new Response(JSON.stringify({ success: true, action: 'room', hostname: 'sketch.fly.dev' }));
    });
    const c = createBotCheck({ secret: SECRET, hostnames: ['sketch.fly.dev'], fetch: fetchMock });
    const pending = Array.from({ length: CHECK_LIMITS.inFlight }, (_, i) => c.verify(`tok-${i}`, 'room', `10.0.0.${i}`));
    expect(await c.verify('one-more', 'room', '10.0.1.1')).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(CHECK_LIMITS.inFlight);
    release();
    expect(await Promise.all(pending)).toEqual(new Array(CHECK_LIMITS.inFlight).fill(true));
    expect(await c.verify('after', 'room', '10.0.1.1')).toBe(true); // room again once they finished
  });

  it('refuses a token it has already sent to Cloudflare, without asking again', async () => {
    const fetchMock = ok();
    const c = check(fetchMock);
    expect(await c.verify('same', 'room')).toBe(true);
    expect(await c.verify('same', 'room')).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('logs why a check failed (error codes, never the token)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await check(answer({ success: false, 'error-codes': ['invalid-input-secret'] })).verify('secret-token-value', 'room');
    expect(warn).toHaveBeenCalledWith('bot check (room) refused: error codes ["invalid-input-secret"]');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token-value');
    warn.mockRestore();
  });
});

describe('readBotCheckConfig and test secrets', () => {
  it("refuses Cloudflare's test secret on the real site (it accepts any token)", () => {
    const keys = { TURNSTILE_SITE_KEY: '1x00000000000000000000AA', TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' };
    expect(() => readBotCheckConfig({ ...keys, NODE_ENV: 'production' })).toThrow(/test secrets/);
    expect(() => readBotCheckConfig({ ...keys, FLY_APP_NAME: 'sketch' })).toThrow(/test secrets/);
    expect(readBotCheckConfig(keys)).toEqual({ siteKey: keys.TURNSTILE_SITE_KEY, secret: keys.TURNSTILE_SECRET_KEY });
  });
});
