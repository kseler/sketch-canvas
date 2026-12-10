import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLIENT_PROBLEMS, CLIENT_REPORTS_PER_MINUTE, createApp, createPerMinute, MAX_ADDRESSES, type AppOptions } from './app';
import type { Telemetry } from './telemetry';
import type { BotCheck } from './botCheck';
import { createRoomLocks, type RoomLocks } from './roomLocks';
import { Hono } from 'hono';
import { createGenerateRoute, DEFAULT_JOB_LIMITS, IP_LIMIT, MAX_SKETCH_BYTES, MAX_SKETCH_SIDE, type TraceJob } from './generate';
import type { BriefOutcome, DescribeSketch } from './describeSketch';
import { BudgetExceededError } from './budget';
import { NotBilledError, PaidCallTimeoutError } from './cost';
import { ImageBlockedError, InvalidImageError } from './generateImage';
import { ContentFlaggedError, ModerationUnavailableError } from './moderation';
import { PictureStorageError, type MakePicture } from './picture';
import type { ResultCache } from './resultCache';
import { RoomGoneError, type ImageRecord } from './roomImages';
import type { JobMeter, JobOutcome, RoomJobs } from './roomJobs';
import { createCostTracker, type CostTracker } from './cost';
import { addToJobCost } from './jobCost';
import { createImageStore, type ImageStore } from './imageStore';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
// Stands in for the vision step: no network, no cost. Records what it was asked.
const FAKE_BRIEF = { subject: 'a cat on a hill', style: 'watercolor', mood: 'calm', palette: ['#3a7bd5'], composition: 'cat centered' };
const describeCalls: Array<{ roomId: string; image: { base64: string; width: number; height: number } }> = [];
const fakeDescribe: DescribeSketch = async (request) => {
  describeCalls.push(request);
  return { ok: true, brief: FAKE_BRIEF };
};

// Records jobs instead of writing them into a room's Yjs document, so a test can see how a job
// ended. The work runs after the 202 answer, so tests wait for `finished` rather than the reply.
function fakeJobs() {
  const started: string[] = [];
  const finished: Array<{ roomId: string; jobId: string; outcome: JobOutcome; meter?: JobMeter }> = [];
  const jobs: RoomJobs = {
    open: () => {},
    start: (roomId) => {
      started.push(roomId);
      return `job-${started.length}`;
    },
    finish: (roomId, jobId, outcome, meter) => {
      finished.push({ roomId, jobId, outcome, ...(meter ? { meter } : {}) });
    },
  };
  const settled = (count = 1) => vi.waitFor(() => expect(finished.length).toBeGreaterThanOrEqual(count));
  return { jobs, started, finished, settled };
}

// No room cooldown by default: most tests start jobs in the same room one after another. The
// cooldown has its own tests.
const testApp = (options: Partial<AppOptions> = {}) =>
  createApp({ jobs: fakeJobs().jobs, jobLimits: { ...DEFAULT_JOB_LIMITS, roomCooldownMs: 0 }, ...options });

const app = testApp({ describeSketch: fakeDescribe });

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const be32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
function pngBytes(width: number, height: number, extra = 0): Buffer {
  return Buffer.from([
    ...SIGNATURE, ...be32(13), 0x49, 0x48, 0x44, 0x52, ...be32(width), ...be32(height),
    8, 0, 0, 0, 0, 0, 0, 0, 0,
    ...new Array(extra).fill(0),
  ]);
}
const pngBase64 = (width: number, height: number, extra = 0) => pngBytes(width, height, extra).toString('base64');

const validBody = { roomId: 'room-1', image: pngBase64(800, 600) };

function post(body: BodyInit, headers: Record<string, string> = { 'Content-Type': 'application/json' }) {
  return app.request('/api/generate', { method: 'POST', headers, body });
}
const postJson = (value: unknown) => post(JSON.stringify(value));

describe('GET /api/health', () => {
  it('says the server is up', async () => {
    const res = await app.request('/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe('POST /api/generate', () => {
  it('answers 202 with the job id for a valid sketch, then describes it with the room, the image and its real size', async () => {
    describeCalls.length = 0;
    const j = fakeJobs();
    const res = await testApp({ describeSketch: fakeDescribe, jobs: j.jobs }).request('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ jobId: 'job-1', stopCode: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/) });
    expect(j.started).toEqual(['room-1']);
    await j.settled();
    expect(describeCalls).toEqual([{ roomId: 'room-1', image: { base64: validBody.image, width: 800, height: 600 }, signal: expect.any(AbortSignal) }]);
  });

  it('runs the job inside traceJob (the trace), with its room and id', async () => {
    const j = fakeJobs();
    const traced: Array<{ roomId: string; jobId: string; cacheHit: boolean }> = [];
    const traceJob: TraceJob = (job, work) => {
      traced.push(job);
      return work();
    };
    const res = await testApp({ describeSketch: fakeDescribe, jobs: j.jobs, traceJob }).request('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validBody),
    });
    expect(res.status).toBe(202);
    await j.settled();
    expect(traced).toEqual([{ roomId: 'room-1', jobId: 'job-1', cacheHit: false }]);
    expect(j.finished[0]?.outcome).toEqual({ status: 'done', brief: FAKE_BRIEF, picture: false });
  });

  it('accepts a sketch at exactly the side limit', async () => {
    const res = await postJson({ ...validBody, image: pngBase64(MAX_SKETCH_SIDE, MAX_SKETCH_SIDE) });
    expect(res.status).toBe(202);
  });

  it('rejects a sketch one pixel wider than the limit with 413', async () => {
    const res = await postJson({ ...validBody, image: pngBase64(MAX_SKETCH_SIDE + 1, 100) });
    expect(res.status).toBe(413);
    expect(await res.json()).toHaveProperty('error');
  });

  it('rejects a sketch one pixel taller than the limit with 413', async () => {
    const res = await postJson({ ...validBody, image: pngBase64(100, MAX_SKETCH_SIDE + 1) });
    expect(res.status).toBe(413);
  });

  it('rejects a sketch with an absurd size claim (above 2^31) with 413', async () => {
    const res = await postJson({ ...validBody, image: pngBase64(0xffffffff, 0xffffffff) });
    expect(res.status).toBe(413);
  });

  it('accepts a PNG of exactly MAX_SKETCH_BYTES and rejects one byte more with 413', async () => {
    const header = pngBytes(10, 10).length;
    const atLimit = await postJson({ ...validBody, image: pngBase64(10, 10, MAX_SKETCH_BYTES - header) });
    expect(atLimit.status).toBe(202);
    const over = await postJson({ ...validBody, image: pngBase64(10, 10, MAX_SKETCH_BYTES - header + 1) });
    expect(over.status).toBe(413);
  });

  it('rejects a body far over the limit with 413, judged by Content-Length before reading it', async () => {
    const big = JSON.stringify({ roomId: 'room-1', image: 'A'.repeat(MAX_SKETCH_BYTES * 3) });
    const res = await post(big, {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(big)),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toHaveProperty('error');
  });

  it('rejects a streamed body with no Content-Length once it passes the limit', async () => {
    // A client can leave out Content-Length (chunked upload). bodyLimit must then count the bytes
    // as they arrive and stop at the limit, instead of trusting a header that isn't there.
    const chunk = new TextEncoder().encode('A'.repeat(64 * 1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= MAX_SKETCH_BYTES * 2) return controller.close();
        sent += chunk.length;
        controller.enqueue(chunk);
      },
    });
    const req = new Request('http://localhost/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' }); // duplex: Node requires it for a streamed body; not in the DOM types yet
    expect(req.headers.has('content-length')).toBe(false);
    const res = await app.request(req);
    expect(res.status).toBe(413);
    expect(sent).toBeLessThan(MAX_SKETCH_BYTES * 2); // stopped reading early, not after the whole body
  });

  it('rejects invalid JSON with 400', async () => {
    const res = await post('{not json');
    expect(res.status).toBe(400);
    expect(await res.json()).toHaveProperty('error');
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'hello'],
    ['an empty object', {}],
    ['a missing roomId', { image: validBody.image }],
    ['a missing image', { roomId: 'room-1' }],
    ['a numeric roomId', { ...validBody, roomId: 5 }],
    ['a numeric image', { ...validBody, image: 5 }],
    ['an object image', { ...validBody, image: { data: validBody.image } }],
    ['a null image', { ...validBody, image: null }],
    ['an empty image', { ...validBody, image: '' }],
    ['an uppercase roomId', { ...validBody, roomId: 'Room-1' }],
    ['a 65-character roomId', { ...validBody, roomId: 'a'.repeat(65) }],
    ['an empty roomId', { ...validBody, roomId: '' }],
    ['a roomId with a slash', { ...validBody, roomId: 'a/b' }],
    ['a roomId with a trailing newline', { ...validBody, roomId: 'room\n' }],
  ])('rejects %s with 400', async (_label, body) => {
    const res = await postJson(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toHaveProperty('error');
  });

  it('accepts a 64-character roomId', async () => {
    expect((await postJson({ ...validBody, roomId: 'a'.repeat(64) })).status).toBe(202);
  });

  it.each([
    ['text', Buffer.from('hello hello hello hello hello hello hello').toString('base64')],
    ['a JPEG', Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(40).fill(0)]).toString('base64')],
    ['a GIF', Buffer.from(['GIF89a', ...new Array(40).fill('\0')].join('')).toString('base64')],
    ['a PNG signature without IHDR', pngBytes(10, 10).fill(0x41, 12, 16).toString('base64')],
    ['a PNG of zero width', pngBase64(0, 10)],
    ['characters that are not base64', '!!!!' + validBody.image],
    ['base64 with a wrong length', validBody.image.slice(0, -1)],
    ['a data: URL', `data:image/png;base64,${validBody.image}`],
  ])('rejects %s as not a PNG with 400', async (_label, image) => {
    const res = await postJson({ ...validBody, image });
    expect(res.status).toBe(400);
    expect(await res.json()).toHaveProperty('error');
  });

  it('does not echo the input in error replies', async () => {
    const secret = 'SECRET-MARKER-<script>';
    const replies = await Promise.all([
      postJson({ roomId: secret, image: validBody.image }),
      postJson({ roomId: 'room-1', image: secret }),
      post(`{${secret}`),
      postJson({ roomId: 'room-1', image: Buffer.from(secret).toString('base64') }),
      postJson({ ...validBody, image: pngBase64(MAX_SKETCH_SIDE + 1, 1) }),
    ]);
    for (const res of replies) {
      expect(res.status).toBeGreaterThanOrEqual(400);
      const text = await res.text();
      expect(text).not.toContain('SECRET-MARKER');
      expect(text).not.toContain(Buffer.from(secret).toString('base64'));
    }
  });
});

describe('POST /api/generate room lock', () => {
  const lockedApp = (locks: RoomLocks) => testApp({ describeSketch: fakeDescribe, locks });
  const send = (a: ReturnType<typeof createApp>, body: unknown) =>
    a.request('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('refuses with 409 while the room is busy, and still serves other rooms', async () => {
    const locks = createRoomLocks();
    const a = lockedApp(locks);
    const release = locks.tryAcquire('room-1');

    const busy = await send(a, validBody);
    expect(busy.status).toBe(409);
    expect(typeof (await busy.json()).error).toBe('string');

    const other = await send(a, { ...validBody, roomId: 'room-2' });
    expect(other.status).toBe(202);

    release?.();
    expect((await send(a, validBody)).status).toBe(202);
  });

  it('does not free a lock held by someone else when it is refused', async () => {
    const locks = createRoomLocks();
    locks.tryAcquire('room-1');
    await send(lockedApp(locks), validBody);
    expect(locks.isBusy('room-1')).toBe(true);
  });

  it('frees the room once the job has ended', async () => {
    const locks = createRoomLocks();
    const res = await send(lockedApp(locks), validBody);
    expect(res.status).toBe(202);
    await vi.waitFor(() => expect(locks.isBusy('room-1')).toBe(false));
  });

  it.each([
    ['an invalid body (400)', { roomId: 'room-1' }, 400],
    ['a non-PNG image (400)', { roomId: 'room-1', image: Buffer.from('hello hello hello').toString('base64') }, 400],
    ['an oversize sketch (413)', { roomId: 'room-1', image: pngBase64(MAX_SKETCH_SIDE + 1, 1) }, 413],
  ])('never takes the lock for %s', async (_label, body, status) => {
    const locks = createRoomLocks();
    const acquire = vi.spyOn(locks, 'tryAcquire');
    const res = await send(lockedApp(locks), body);
    expect(res.status).toBe(status);
    expect(acquire).not.toHaveBeenCalled(); // not just "free afterwards": never taken at all
  });
});

describe('CORS on /api', () => {
  const preflight = (a: ReturnType<typeof createApp>, origin: string) =>
    a.request('/api/generate', {
      method: 'OPTIONS',
      headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
    });

  it('allows the default local web origin', async () => {
    const res = await preflight(testApp({ describeSketch: fakeDescribe }), 'http://localhost:5173');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
  });

  it('does not allow an unknown origin', async () => {
    const res = await preflight(testApp({ describeSketch: fakeDescribe }), 'https://evil.example');
    expect(res.headers.get('Access-Control-Allow-Origin')).not.toBe('https://evil.example');
    expect(res.headers.get('Access-Control-Allow-Origin')).not.toBe('*');
  });

  it('does not add allow-origin to a real request from an unknown origin', async () => {
    const res = await app.request('/api/health', { headers: { Origin: 'https://evil.example' } });
    expect(res.headers.get('Access-Control-Allow-Origin')).not.toBe('https://evil.example');
    expect(res.headers.get('Access-Control-Allow-Origin')).not.toBe('*');
  });

  it('uses the configured origins instead of the defaults', async () => {
    const a = testApp({ describeSketch: fakeDescribe, allowedOrigins: ['https://sketch.example.com'] });
    const ok = await preflight(a, 'https://sketch.example.com');
    expect(ok.headers.get('Access-Control-Allow-Origin')).toBe('https://sketch.example.com');
    const refused = await preflight(a, 'http://localhost:5173');
    expect(refused.headers.get('Access-Control-Allow-Origin')).not.toBe('http://localhost:5173');
  });

  it('still serves a request without an Origin header (curl, scripts)', async () => {
    const res = await post(JSON.stringify(validBody));
    expect(res.status).toBe(202);
  });
});

describe('POST guard against other sites', () => {
  const validJson = JSON.stringify(validBody);

  it('refuses a simple text/plain POST, which a browser sends cross-site without a preflight', async () => {
    const locks = createRoomLocks();
    const acquire = vi.spyOn(locks, 'tryAcquire');
    const res = await testApp({ describeSketch: fakeDescribe, locks }).request('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: validJson,
    });
    expect(res.status).toBe(415);
    expect(acquire).not.toHaveBeenCalled();
  });

  it.each(['', 'application/x-www-form-urlencoded', 'multipart/form-data', 'application/jsonp'])(
    'refuses Content-Type %j with 415',
    async (type) => {
      const res = await app.request('/api/generate', {
        method: 'POST',
        headers: type ? { 'Content-Type': type } : {},
        body: validJson,
      });
      expect(res.status).toBe(415);
    },
  );

  it('accepts application/json with a charset', async () => {
    const res = await post(validJson, { 'Content-Type': 'application/json; charset=utf-8' });
    expect(res.status).toBe(202);
  });

  it('refuses a POST from a page on another site with 403, before taking the lock', async () => {
    const locks = createRoomLocks();
    const acquire = vi.spyOn(locks, 'tryAcquire');
    const res = await testApp({ describeSketch: fakeDescribe, locks }).request('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: validJson,
    });
    expect(res.status).toBe(403);
    expect(acquire).not.toHaveBeenCalled();
  });

  it('accepts a POST from the allowed web page', async () => {
    const res = await post(validJson, { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' });
    expect(res.status).toBe(202);
  });
});

describe('guard is deny-by-default for methods', () => {
  it('also covers a write route added later, e.g. a cross-site text/plain PUT', async () => {
    const a = testApp({ describeSketch: fakeDescribe });
    a.put('/api/later', (c) => c.json({ ok: true })); // stands in for a future route
    const fromEvil = await a.request('/api/later', {
      method: 'PUT',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain' },
      body: '{}',
    });
    expect(fromEvil.status).toBe(403);
    const notJson = await a.request('/api/later', { method: 'DELETE', headers: { Origin: 'http://localhost:5173' } });
    expect(notJson.status).toBe(415);
  });

  it('lets read-only requests through from any page', async () => {
    const res = await app.request('/api/health', { headers: { Origin: 'https://evil.example' } });
    expect(res.status).toBe(200);
  });

  it('refuses Origin: null (sandboxed iframes, file pages, cross-site redirects)', async () => {
    const res = await post(JSON.stringify(validBody), { 'Content-Type': 'application/json', Origin: 'null' });
    expect(res.status).toBe(403);
  });
});

describe('POST /api/generate job outcomes', () => {
  afterEach(() => vi.restoreAllMocks());

  const ID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
  const RECORD: ImageRecord = { kind: 'image', id: ID, url: `/api/images/${ID}.png`, x: 0, y: 0, w: 800, h: 600, createdAt: '2026-11-24T12:00:00.000Z' };
  const describing = (outcome: BriefOutcome): DescribeSketch => async () => outcome;
  const failing = (error: unknown): DescribeSketch => () => Promise.reject(error);
  const pictureFailing = (error: unknown): MakePicture => () => Promise.reject(error);
  const send = (a: ReturnType<typeof createApp>, body: unknown = validBody) =>
    a.request('/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  // Sends one valid request and waits for its job to end; returns how it ended.
  async function run(options: Partial<AppOptions>): Promise<JobOutcome> {
    const j = fakeJobs();
    const res = await send(testApp({ ...options, jobs: j.jobs }));
    expect(res.status).toBe(202);
    await j.settled();
    expect(j.finished).toHaveLength(1);
    expect(j.finished[0]).toMatchObject({ roomId: 'room-1', jobId: 'job-1' });
    return j.finished[0]!.outcome;
  }
  const errorOf = async (options: Partial<AppOptions>) => {
    const outcome = await run(options);
    expect(outcome.status).toBe('failed');
    return (outcome as { error: string }).error;
  };

  it('answers 503 up front, with no job, when the server has no brief step', async () => {
    const j = fakeJobs();
    const res = await send(testApp({ jobs: j.jobs }));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Generate is not set up on this server.' });
    expect(j.started).toEqual([]);
  });

  it('ends done with the brief and no picture when no picture step is configured', async () => {
    expect(await run({ describeSketch: describing({ ok: true, brief: FAKE_BRIEF }) })).toEqual({ status: 'done', brief: FAKE_BRIEF, picture: false });
  });

  it('ends done with the brief and a picture when the picture step succeeds', async () => {
    expect(await run({ describeSketch: fakeDescribe, makePicture: async () => RECORD })).toEqual({ status: 'done', brief: FAKE_BRIEF, picture: true });
  });

  it('gives the picture step the room, the brief and the area the sketch covers', async () => {
    const makePicture = vi.fn<MakePicture>(async () => RECORD);
    const j = fakeJobs();
    await send(testApp({ describeSketch: fakeDescribe, makePicture, jobs: j.jobs }), { roomId: 'room-7', image: pngBase64(640, 480) });
    await j.settled();
    expect(makePicture).toHaveBeenCalledTimes(1);
    expect(makePicture).toHaveBeenCalledWith({ roomId: 'room-7', brief: FAKE_BRIEF, area: { x: 0, y: 0, w: 640, h: 480 }, signal: expect.any(AbortSignal) });
  });

  it('does not make a picture when the brief failed', async () => {
    const makePicture = vi.fn<MakePicture>(async () => RECORD);
    await run({ describeSketch: describing({ ok: false, reason: 'refused', detail: 'test' }), makePicture });
    expect(makePicture).not.toHaveBeenCalled();
  });

  it.each(['refused', 'truncated', 'invalid'] as const)('fails the job with a fixed message when the brief is %s', async (reason) => {
    expect(await errorOf({ describeSketch: describing({ ok: false, reason, detail: 'test' }) })).toMatch(/AI/);
  });

  it('logs which brief check failed, while the player still gets only the fixed message', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const message = await errorOf({ describeSketch: describing({ ok: false, reason: 'invalid', detail: 'subject: contact details' }) });
    expect(warn).toHaveBeenCalledWith('generate: no brief (invalid, subject: contact details) room=room-1');
    expect(message).not.toContain('contact');
    warn.mockRestore();
  });

  it('gives the same wording for truncated and invalid, so a player learns nothing about which', async () => {
    const a = await errorOf({ describeSketch: describing({ ok: false, reason: 'truncated', detail: 'test' }) });
    const b = await errorOf({ describeSketch: describing({ ok: false, reason: 'invalid', detail: 'test' }) });
    expect(a).toBe(b);
  });

  it('uses room wording for a room budget, and different wording for the global one', async () => {
    const room = await errorOf({ describeSketch: failing(new BudgetExceededError('room')) });
    const global = await errorOf({ describeSketch: failing(new BudgetExceededError('global')) });
    expect(room).toMatch(/room/i);
    expect(global).not.toMatch(/room/i);
    expect(room).not.toBe(global);
  });

  it.each([
    ['a brief timeout', { describeSketch: failing(new PaidCallTimeoutError(30_000)) }, 'The AI took too long. Try again.'],
    ['a rate-limited provider (429)', { describeSketch: failing(new NotBilledError(429)) }, 'The AI service is busy. Try again in a minute.'],
    ['an overloaded provider (529)', { describeSketch: failing(new NotBilledError(529)) }, 'The AI service is busy. Try again in a minute.'],
    ['a rejected, not-billed call', { describeSketch: failing(new NotBilledError(400)) }, 'Could not reach the AI service. Try again later.'],
    ['an unknown error', { describeSketch: failing(new TypeError('boom')) }, 'Could not reach the AI service. Try again later.'],
    ['moderation down (fails closed)', { describeSketch: fakeDescribe, makePicture: pictureFailing(new ModerationUnavailableError()) }, "Couldn't check the picture request. Try again in a minute."],
    ['a broken image', { describeSketch: fakeDescribe, makePicture: pictureFailing(new InvalidImageError()) }, 'The picture came back broken. Try again.'],
    ['a picture that could not be saved', { describeSketch: fakeDescribe, makePicture: pictureFailing(new PictureStorageError({ cause: new Error('ENOSPC') })) }, 'The picture was made but could not be saved. Try again.'],
    ['an image timeout', { describeSketch: fakeDescribe, makePicture: pictureFailing(new PaidCallTimeoutError(1000)) }, 'The AI took too long. Try again.'],
  ] satisfies Array<[string, Partial<AppOptions>, string]>)('fails the job with the fixed message for %s', async (_label, options, message) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await errorOf(options)).toBe(message);
  });

  it('uses the same text for our moderation flag and the image service block, logging the name only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const flagged = await errorOf({ describeSketch: fakeDescribe, makePicture: pictureFailing(new ContentFlaggedError()) });
    const blocked = await errorOf({ describeSketch: fakeDescribe, makePicture: pictureFailing(new ImageBlockedError()) });
    expect(flagged).toBe(blocked);
    expect(warn.mock.calls).toEqual([['generate: picture refused (ContentFlaggedError)'], ['generate: picture refused (ImageBlockedError)']]);
  });

  it('never puts model or provider text in the job or the log, whatever the outcome', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const marker = 'SECRET-sk-ant-xyz';
    const cases: Array<Partial<AppOptions>> = [
      { describeSketch: describing({ ok: false, reason: 'refused', message: marker } as unknown as BriefOutcome) }, // cast: extra field a careless route might echo
      { describeSketch: describing({ ok: false, reason: 'invalid', detail: marker } as unknown as BriefOutcome) },
      { describeSketch: failing(new Error(marker)) },
      { describeSketch: failing(marker) }, // a non-Error
      { describeSketch: fakeDescribe, makePicture: pictureFailing(new ImageBlockedError({ cause: new Error(marker) })) },
      { describeSketch: fakeDescribe, makePicture: pictureFailing(new ModerationUnavailableError({ cause: new Error(marker) })) },
      { describeSketch: fakeDescribe, makePicture: pictureFailing(new Error(marker)) },
    ];
    for (const options of cases) {
      expect(JSON.stringify(await run(options))).not.toContain('SECRET');
    }
    for (const args of log.mock.calls) {
      expect(args).toHaveLength(1); // no error object passed along, which would print message and stack
      expect(typeof args[0]).toBe('string');
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain('SECRET');
  });

  it('logs the provider status and code, e.g. 429 insufficient_quota (no credit) vs a real rate limit', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await run({ describeSketch: fakeDescribe, makePicture: pictureFailing(new NotBilledError(429, { code: 'insufficient_quota' })) });
    expect(error.mock.calls).toEqual([['generate: failed (NotBilledError 429 insufficient_quota)']]);
  });

  it('releases the room lock after every outcome and error, including a step that throws before its promise', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cases: Array<Partial<AppOptions>> = [
      { describeSketch: describing({ ok: true, brief: FAKE_BRIEF }) },
      { describeSketch: describing({ ok: false, reason: 'refused', detail: 'test' }) },
      { describeSketch: failing(new BudgetExceededError('room')) },
      { describeSketch: failing(new Error('boom')) },
      { describeSketch: () => { throw new Error('thrown before a promise'); } },
      { describeSketch: fakeDescribe, makePicture: async () => RECORD },
      { describeSketch: fakeDescribe, makePicture: pictureFailing(new ContentFlaggedError()) },
      { describeSketch: fakeDescribe, makePicture: () => { throw new Error('thrown before a promise'); } },
    ];
    for (const options of cases) {
      const locks = createRoomLocks();
      expect((await run({ ...options, locks })).status).toMatch(/^(done|failed)$/);
      expect(locks.isBusy('room-1')).toBe(false);
    }
  });

  it('releases the lock even when the job cannot be recorded, and logs only the error name', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const locks = createRoomLocks();
    const jobs: RoomJobs = { open: () => {}, start: () => 'job-1', finish: () => { throw new Error('SECRET doc gone'); } };
    expect((await send(testApp({ describeSketch: fakeDescribe, locks, jobs }))).status).toBe(202);
    await vi.waitFor(() => expect(locks.isBusy('room-1')).toBe(false));
    expect(error.mock.calls).toEqual([['generate: could not record the job (Error)']]);
  });

  it('records a plain failure when the real outcome cannot be written, so the room is not left "running"', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const written: JobOutcome[] = [];
    let calls = 0;
    const jobs: RoomJobs = {
      open: () => {},
      start: () => 'job-1',
      finish: (_roomId, _jobId, outcome) => {
        calls += 1;
        if (calls === 1) throw new Error('first write failed');
        written.push(outcome);
      },
    };
    expect((await send(testApp({ describeSketch: fakeDescribe, jobs }))).status).toBe(202);
    await vi.waitFor(() => expect(written).toEqual([{ status: 'failed', error: 'Could not reach the AI service. Try again later.', reason: 'unknown' }]));
  });

  it('gives the lock back and answers a fixed 500 when the job cannot be started', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const locks = createRoomLocks();
    const describe = vi.fn(fakeDescribe);
    const jobs: RoomJobs = { open: () => {}, start: () => { throw new Error('SECRET'); }, finish: () => {} };
    const res = await send(testApp({ describeSketch: describe, locks, jobs }));
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('SECRET');
    expect(locks.isBusy('room-1')).toBe(false);
    expect(describe).not.toHaveBeenCalled();
    expect(JSON.stringify(error.mock.calls)).not.toContain('SECRET');
  });

  it('holds the lock for the whole job, not just the request: a second POST gets 409 until it ends', async () => {
    const locks = createRoomLocks();
    const finishers = new Map<string, (record: ImageRecord) => void>();
    const makePicture: MakePicture = ({ roomId }) => new Promise<ImageRecord>((resolve) => { finishers.set(roomId, resolve); });
    const calls: string[] = [];
    const describeSketch: DescribeSketch = async ({ roomId }) => {
      calls.push(roomId);
      return { ok: true, brief: FAKE_BRIEF };
    };
    const j = fakeJobs();
    const a = testApp({ describeSketch, makePicture, locks, jobs: j.jobs });

    expect((await send(a)).status).toBe(202); // answered while the picture is still being made
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(locks.isBusy('room-1')).toBe(true);

    const second = await send(a);
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: 'A picture is already being generated in this room.' });
    expect(j.started).toEqual(['room-1']); // no second job
    expect(calls).toHaveLength(1); // and no second paid step

    expect((await send(a, { ...validBody, roomId: 'room-2' })).status).toBe(202); // other rooms still work
    expect(j.started).toEqual(['room-1', 'room-2']);

    await vi.waitFor(() => expect(finishers.has('room-2')).toBe(true));
    finishers.get('room-2')?.(RECORD);
    await vi.waitFor(() => expect(locks.isBusy('room-2')).toBe(false));
    expect(locks.isBusy('room-1')).toBe(true); // the other room ending frees only its own lock

    finishers.get('room-1')?.(RECORD);
    await vi.waitFor(() => expect(j.finished.map((f) => f.roomId)).toContain('room-1'));
    expect(locks.isBusy('room-1')).toBe(false);
  });

  it('still records the job and frees the room when the thrown value is hostile (a throwing name getter)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const hostile = new Error('x');
    Object.defineProperty(hostile, 'name', { get: () => { throw new Error('gotcha'); } });
    const locks = createRoomLocks();
    expect(await run({ describeSketch: failing(hostile), locks })).toEqual({ status: 'failed', error: 'Could not reach the AI service. Try again later.', reason: 'unknown' });
    expect(locks.isBusy('room-1')).toBe(false);
    expect(JSON.stringify(error.mock.calls)).not.toContain('gotcha');
  });

  it('ends a job that runs past the deadline (e.g. a hung disk while saving), frees the room, and records it once', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const locks = createRoomLocks();
    let finish: (record: ImageRecord) => void = () => {};
    const makePicture: MakePicture = () => new Promise<ImageRecord>((resolve) => { finish = resolve; });
    const j = fakeJobs();
    const a = testApp({ describeSketch: fakeDescribe, makePicture, locks, jobs: j.jobs, jobLimits: { jobTimeoutMs: 30, maxRunningJobs: 8, roomCooldownMs: 0 } });
    expect((await send(a)).status).toBe(202);
    await j.settled();
    expect(j.finished[0]?.outcome).toEqual({ status: 'failed', error: 'The AI took too long. Try again.', reason: 'job-timeout' });
    expect(locks.isBusy('room-1')).toBe(false);
    expect(error.mock.calls).toEqual([['generate: failed (JobTimeoutError)']]);

    finish(RECORD); // the work finishing late does not rewrite the job
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(j.finished).toHaveLength(1);
  });

  it('refuses with 503 once the server runs as many jobs as it allows, before taking a lock or starting a job', async () => {
    const finishers: Array<(outcome: BriefOutcome) => void> = [];
    const describeSketch: DescribeSketch = () => new Promise<BriefOutcome>((resolve) => { finishers.push(resolve); });
    const locks = createRoomLocks();
    const acquire = vi.spyOn(locks, 'tryAcquire');
    const j = fakeJobs();
    const a = testApp({ describeSketch, locks, jobs: j.jobs, jobLimits: { jobTimeoutMs: 60_000, maxRunningJobs: 2, roomCooldownMs: 0 } });

    expect((await send(a, { ...validBody, roomId: 'room-1' })).status).toBe(202);
    expect((await send(a, { ...validBody, roomId: 'room-2' })).status).toBe(202);
    const third = await send(a, { ...validBody, roomId: 'room-3' });
    expect(third.status).toBe(503);
    expect(await third.json()).toEqual({ error: 'The server is busy. Try again in a minute.' });
    expect(j.started).toEqual(['room-1', 'room-2']);
    expect(acquire).toHaveBeenCalledTimes(2);

    await vi.waitFor(() => expect(finishers).toHaveLength(2));
    finishers[0]?.({ ok: true, brief: FAKE_BRIEF });
    await vi.waitFor(() => expect(j.finished).toHaveLength(1));
    expect((await send(a, { ...validBody, roomId: 'room-3' })).status).toBe(202); // a place is free again
    finishers.slice(1).forEach((f) => f({ ok: true, brief: FAKE_BRIEF }));
  });

  it('gives a job’s place back when its record cannot be written', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const locks = createRoomLocks();
    const jobs: RoomJobs = { open: () => {}, start: (roomId) => roomId, finish: () => { throw new Error('doc gone'); } };
    const a = testApp({ describeSketch: fakeDescribe, locks, jobs, jobLimits: { jobTimeoutMs: 60_000, maxRunningJobs: 1, roomCooldownMs: 0 } });
    expect((await send(a)).status).toBe(202);
    await vi.waitFor(() => expect(locks.isBusy('room-1')).toBe(false));
    expect((await send(a, { ...validBody, roomId: 'room-2' })).status).toBe(202);
  });

  it('refuses a room nobody has open with 409, before any job or paid step', async () => {
    const describe = vi.fn(fakeDescribe);
    const j = fakeJobs();
    const res = await send(testApp({ describeSketch: describe, isRoomOpen: () => false, jobs: j.jobs }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Open the room before generating.' });
    expect(j.started).toEqual([]);
    expect(describe).not.toHaveBeenCalled();
  });

  it('asks about the room from the request', async () => {
    const isRoomOpen = vi.fn(() => true);
    await send(testApp({ describeSketch: fakeDescribe, isRoomOpen }));
    expect(isRoomOpen).toHaveBeenCalledWith('room-1');
  });
});

describe('unhandled errors', () => {
  afterEach(() => vi.restoreAllMocks());

  it('answers a fixed 500 and logs only the error name', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const a = testApp({ describeSketch: fakeDescribe });
    a.get('/api/boom', () => { throw new Error('SECRET-sk-ant-xyz'); });
    const res = await a.request('/api/boom');
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('SECRET');
    expect(JSON.stringify(error.mock.calls)).not.toContain('SECRET');
  });
});

describe('GET /api/images/:file', () => {
  const ID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
  const BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const store = (): ImageStore & { read: ReturnType<typeof vi.fn> } => ({
    save: vi.fn(),
    read: vi.fn(async (name: string) => (name === `${ID}.png` ? BYTES : null)),
    remove: vi.fn(),
  });

  it('serves a stored picture as an immutable, non-sniffable PNG', async () => {
    const res = await testApp({ images: store() }).request(`/api/images/${ID}.png`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Security-Policy')).toBe("default-src 'none'");
    expect(res.headers.get('Cache-Control')).toContain('immutable');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BYTES);
  });

  it('asks the store for exactly the name in the URL', async () => {
    const images = store();
    await testApp({ images }).request(`/api/images/${ID}.png`);
    expect(images.read).toHaveBeenCalledWith(`${ID}.png`);
  });

  it('answers 404 for a name the store does not have', async () => {
    const res = await testApp({ images: store() }).request('/api/images/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.png');
    expect(res.status).toBe(404);
    expect(await res.json()).toHaveProperty('error');
  });

  it.each(['x.png', '..%2Fx.png', `${ID}.jpg`, `${ID.toUpperCase()}.png`])('answers 404 for the invalid name %s, even with a file of that name on disk', async (name) => {
    const parent = await mkdtemp(path.join(tmpdir(), 'image-route-test-'));
    try {
      await writeFile(path.join(parent, 'x.png'), 'secret');
      await mkdir(path.join(parent, 'images'));
      await writeFile(path.join(parent, 'images', 'x.png'), 'secret');
      const res = await testApp({ images: createImageStore(path.join(parent, 'images')) }).request(`/api/images/${name}`);
      expect(res.status).toBe(404);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it('answers 404 when no image store is configured', async () => {
    const res = await testApp().request(`/api/images/${ID}.png`);
    expect(res.status).toBe(404);
  });

  it('still works for a GET from another site (read-only, the guard skips GET)', async () => {
    const res = await testApp({ images: store() }).request(`/api/images/${ID}.png`, { headers: { Origin: 'https://evil.example' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).not.toBe('https://evil.example');
  });
});

describe('POST /api/generate/stop', () => {
  afterEach(() => vi.restoreAllMocks());

  const STOP_CODE = /^[A-Za-z0-9_-]{22}$/;
  const FOREVER = (): Promise<never> => new Promise<never>(() => {});
  const sendTo = (a: ReturnType<typeof createApp>, body: unknown = validBody) =>
    a.request('/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const stop = (a: ReturnType<typeof createApp>, body: BodyInit, headers: Record<string, string> = { 'Content-Type': 'application/json' }) =>
    a.request('/api/generate/stop', { method: 'POST', headers, body });
  const stopCode = (a: ReturnType<typeof createApp>, code: string) => stop(a, JSON.stringify({ stopCode: code }));
  const start = async (a: ReturnType<typeof createApp>, body: unknown = validBody) => {
    const res = await sendTo(a, body);
    expect(res.status).toBe(202);
    return (await res.json()) as { jobId: string; stopCode: string };
  };

  // A describe step that never answers by itself; records the signal it was given.
  function hangingDescribe() {
    const signals: AbortSignal[] = [];
    const describeSketch: DescribeSketch = ({ signal }) => {
      if (signal) signals.push(signal);
      return FOREVER();
    };
    return { describeSketch, signals };
  }

  it('answers 204, ends the job as stopped at once and aborts the signal the describe step got', async () => {
    const j = fakeJobs();
    const { describeSketch, signals } = hangingDescribe();
    const a = testApp({ describeSketch, jobs: j.jobs });
    const { jobId, stopCode: code } = await start(a);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0]?.aborted).toBe(false);

    const res = await stopCode(a, code);
    expect(res.status).toBe(204);
    await j.settled();
    expect(j.finished).toEqual([{ roomId: 'room-1', jobId, outcome: { status: 'stopped' } }]);
    expect(signals[0]?.aborted).toBe(true);
  });

  it('frees the room at once, so a new Generate gets 202 (not 409) while the old work is still pending', async () => {
    const locks = createRoomLocks();
    const j = fakeJobs();
    const { describeSketch } = hangingDescribe();
    const a = testApp({ describeSketch, locks, jobs: j.jobs });
    const first = await start(a);
    expect(locks.isBusy('room-1')).toBe(true);
    expect((await sendTo(a)).status).toBe(409);

    expect((await stopCode(a, first.stopCode)).status).toBe(204);
    await vi.waitFor(() => expect(locks.isBusy('room-1')).toBe(false));
    const second = await start(a);
    expect(second.jobId).not.toBe(first.jobId);
  });

  it('aborts the signal given to the picture step and ends as stopped, not failed, when stopped during the picture', async () => {
    const j = fakeJobs();
    const locks = createRoomLocks();
    const signals: AbortSignal[] = [];
    const makePicture: MakePicture = ({ signal }) => {
      if (signal) signals.push(signal);
      return FOREVER();
    };
    const a = testApp({ describeSketch: fakeDescribe, makePicture, locks, jobs: j.jobs });
    const { stopCode: code } = await start(a);
    await vi.waitFor(() => expect(signals).toHaveLength(1));

    expect((await stopCode(a, code)).status).toBe(204);
    await j.settled();
    expect(j.finished[0]?.outcome).toEqual({ status: 'stopped' });
    expect(signals[0]?.aborted).toBe(true);
    expect(locks.isBusy('room-1')).toBe(false);
  });

  it('records a stopped job once even when the picture step then rejects with the abort reason', async () => {
    const j = fakeJobs();
    const makePicture: MakePicture = ({ signal }) =>
      new Promise<never>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
    const a = testApp({ describeSketch: fakeDescribe, makePicture, jobs: j.jobs });
    const { stopCode: code } = await start(a);
    expect((await stopCode(a, code)).status).toBe(204);
    await j.settled();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(j.finished).toHaveLength(1);
    expect(j.finished[0]?.outcome).toEqual({ status: 'stopped' });
  });

  it('gives each job a different stop code, and stopping one leaves another room alone', async () => {
    const j = fakeJobs();
    const locks = createRoomLocks();
    const { describeSketch, signals } = hangingDescribe();
    const a = testApp({ describeSketch, locks, jobs: j.jobs });
    const one = await start(a);
    const two = await start(a, { ...validBody, roomId: 'room-2' });
    expect(one.stopCode).toMatch(STOP_CODE);
    expect(two.stopCode).toMatch(STOP_CODE);
    expect(one.stopCode).not.toBe(two.stopCode);
    await vi.waitFor(() => expect(signals).toHaveLength(2));

    expect((await stopCode(a, one.stopCode)).status).toBe(204);
    await j.settled();
    expect(j.finished.map((f) => f.roomId)).toEqual(['room-1']);
    expect(signals[1]?.aborted).toBe(false);
    expect(locks.isBusy('room-2')).toBe(true);

    expect((await stopCode(a, two.stopCode)).status).toBe(204);
    await j.settled(2);
    expect(j.finished.map((f) => f.roomId)).toEqual(['room-1', 'room-2']);
  });

  it('answers 404 for a second stop of the same job', async () => {
    const a = testApp({ describeSketch: hangingDescribe().describeSketch });
    const { stopCode: code } = await start(a);
    expect((await stopCode(a, code)).status).toBe(204);
    const again = await stopCode(a, code);
    expect(again.status).toBe(404);
    expect(await again.json()).toEqual({ error: 'Nothing to stop.' });
  });

  it('answers 404 for a code that was never given out, the same as for a job that ended', async () => {
    const a = testApp({ describeSketch: hangingDescribe().describeSketch });
    await start(a);
    const res = await stopCode(a, 'A'.repeat(22));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Nothing to stop.' });
  });

  it('answers 404 for the code of a job that already ended, and does not touch its recorded outcome', async () => {
    const j = fakeJobs();
    const a = testApp({ describeSketch: fakeDescribe, jobs: j.jobs });
    const { stopCode: code } = await start(a);
    await j.settled();
    // The code is dropped just after the outcome is written.
    await vi.waitFor(async () => expect((await stopCode(a, code)).status).toBe(404));
    expect(j.finished).toHaveLength(1);
    expect(j.finished[0]?.outcome.status).toBe('done');
  });

  it('answers 404 for the code of a job that failed', async () => {
    const j = fakeJobs();
    const a = testApp({ describeSketch: () => Promise.reject(new Error('boom')), jobs: j.jobs });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { stopCode: code } = await start(a);
    await j.settled();
    await vi.waitFor(async () => expect((await stopCode(a, code)).status).toBe(404));
    expect(j.finished[0]?.outcome.status).toBe('failed');
  });

  it.each([
    ['not JSON', '{nope'],
    ['an empty body', ''],
    ['null', 'null'],
    ['an array', '[]'],
    ['a missing stopCode', '{}'],
    ['a numeric stopCode', JSON.stringify({ stopCode: 5 })],
    ['a null stopCode', JSON.stringify({ stopCode: null })],
    ['a code one character too short', JSON.stringify({ stopCode: 'A'.repeat(21) })],
    ['a code one character too long', JSON.stringify({ stopCode: 'A'.repeat(23) })],
    ['an empty code', JSON.stringify({ stopCode: '' })],
    ['a code with a bad character', JSON.stringify({ stopCode: `${'A'.repeat(21)}+` })],
    ['a code with a slash', JSON.stringify({ stopCode: `${'A'.repeat(21)}/` })],
    ['a code with a trailing newline', JSON.stringify({ stopCode: `${'A'.repeat(22)}\n` })],
  ])('rejects %s with 400', async (_label, body) => {
    const a = testApp({ describeSketch: fakeDescribe });
    const res = await stop(a, body);
    expect(res.status).toBe(400);
    expect(await res.json()).toHaveProperty('error');
  });

  it('rejects an oversized body with 413 instead of reading it', async () => {
    const a = testApp({ describeSketch: fakeDescribe });
    const big = JSON.stringify({ stopCode: 'A'.repeat(5_000) });
    const res = await stop(a, big, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(big)) });
    expect(res.status).toBe(413);
  });

  it('is behind the same POST guard: refuses a page from another site and a non-JSON content type', async () => {
    const j = fakeJobs();
    const { describeSketch, signals } = hangingDescribe();
    const a = testApp({ describeSketch, jobs: j.jobs });
    const { stopCode: code } = await start(a);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    const body = JSON.stringify({ stopCode: code });

    expect((await stop(a, body, { 'Content-Type': 'application/json', Origin: 'https://evil.example' })).status).toBe(403);
    expect((await stop(a, body, { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect(signals[0]?.aborted).toBe(false);
    expect(j.finished).toHaveLength(0);
  });
});

describe('room cooldown', () => {
  // Long, so it can't run out between two requests on a slow machine; the expiry test fakes time.
  const COOL = 60_000;
  const sendTo = (a: ReturnType<typeof createApp>, roomId = 'room-1') =>
    a.request('/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...validBody, roomId }) });
  const cooled = (options: Partial<AppOptions>) => testApp({ jobLimits: { ...DEFAULT_JOB_LIMITS, roomCooldownMs: COOL }, ...options });

  it('refuses a new job in the room right after one ended (429), without starting it, and allows other rooms', async () => {
    const j = fakeJobs();
    const a = cooled({ describeSketch: fakeDescribe, jobs: j.jobs });
    expect((await sendTo(a)).status).toBe(202);
    await j.settled();
    const res = await sendTo(a);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Wait a few seconds before generating again.' });
    expect(j.started).toEqual(['room-1']);
    expect((await sendTo(a, 'room-2')).status).toBe(202);
  });

  it('allows the room again once the cooldown has passed', async () => {
    // Fake time from the start, so the cooldown's timer is a fake one this test can run.
    vi.useFakeTimers();
    try {
      const j = fakeJobs();
      const a = cooled({ describeSketch: fakeDescribe, jobs: j.jobs });
      expect((await sendTo(a)).status).toBe(202);
      await j.settled();
      expect((await sendTo(a)).status).toBe(429);
      // Halfway, then past the end (j.settled also moves fake time a little while it waits).
      vi.advanceTimersByTime(COOL / 2);
      expect((await sendTo(a)).status).toBe(429);
      vi.advanceTimersByTime(COOL / 2);
      expect((await sendTo(a)).status).toBe(202);
    } finally {
      vi.useRealTimers();
    }
  });

  it('also starts after a stopped job, so Generate → Stop can not loop at full speed', async () => {
    const j = fakeJobs();
    const a = cooled({ describeSketch: () => new Promise<never>(() => {}), jobs: j.jobs });
    const started = (await (await sendTo(a)).json()) as { stopCode: string };
    const stopped = await a.request('/api/generate/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stopCode: started.stopCode }),
    });
    expect(stopped.status).toBe(204);
    await j.settled();
    expect((await sendTo(a)).status).toBe(429);
  });

  it('is on by default (ROOM_COOLDOWN_MS)', async () => {
    const j = fakeJobs();
    const a = createApp({ describeSketch: fakeDescribe, jobs: j.jobs });
    expect((await sendTo(a)).status).toBe(202);
    await j.settled();
    expect((await sendTo(a)).status).toBe(429);
  });
});

describe('result cache', () => {
  const ID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
  const ID2 = '9b1c2d3e-4f5a-4b6c-8d7e-1f2a3b4c5d6e';
  const record = (id: string): ImageRecord => ({ kind: 'image', id, url: `/api/images/${id}.png`, x: 0, y: 0, w: 800, h: 600, createdAt: '2026-12-01T12:00:00.000Z' });

  // An app with a fake picture step. `shown` is the picture each room shows now: making a picture
  // puts it there, like the real roomImages.add. generate() sends one request and returns how its
  // job ended.
  function setup(options: Partial<AppOptions> = {}) {
    const j = fakeJobs();
    const shown = new Map<string, string>();
    const describeSketch = vi.fn<DescribeSketch>(async () => ({ ok: true, brief: FAKE_BRIEF }));
    const makePicture = vi.fn<MakePicture>(async ({ roomId }) => {
      shown.set(roomId, ID);
      return record(ID);
    });
    const cache: ResultCache = new Map();
    const cacheHits: boolean[] = [];
    const traceJob: TraceJob = (job, work) => {
      cacheHits.push(job.cacheHit);
      return work();
    };
    const latestPictureId = (roomId: string) => shown.get(roomId) ?? null;
    const a = testApp({ describeSketch, makePicture, latestPictureId, cache, traceJob, jobs: j.jobs, ...options });
    let sent = 0;
    async function generate(body: object = validBody): Promise<JobOutcome> {
      const res = await a.request('/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      expect(res.status).toBe(202);
      sent += 1;
      await j.settled(sent);
      return j.finished[sent - 1]!.outcome;
    }
    return { generate, describeSketch, makePicture, cache, cacheHits, shown };
  }

  it('makes the picture the first time; the same sketch again ends done with no AI call', async () => {
    const s = setup();
    expect(await s.generate()).toEqual({ status: 'done', brief: FAKE_BRIEF, picture: true });
    expect(await s.generate()).toEqual({ status: 'done', brief: FAKE_BRIEF, picture: true });
    expect(s.describeSketch).toHaveBeenCalledTimes(1);
    expect(s.makePicture).toHaveBeenCalledTimes(1);
    expect(s.cacheHits).toEqual([false, true]);
  });

  it('makes a new picture when the room shows another picture since (no free re-share)', async () => {
    const s = setup();
    await s.generate();
    s.shown.set('room-1', ID2);
    await s.generate();
    expect(s.makePicture).toHaveBeenCalledTimes(2);
    expect(s.cacheHits).toEqual([false, false]);
  });

  it('skips the cache on Regenerate (fresh), and the new picture replaces the cached one', async () => {
    const s = setup();
    await s.generate();
    s.makePicture.mockImplementationOnce(async ({ roomId }) => {
      s.shown.set(roomId, ID2);
      return record(ID2);
    });
    await s.generate({ ...validBody, fresh: true });
    expect(s.makePicture).toHaveBeenCalledTimes(2);
    expect([...s.cache.values()].map((v) => v.picture.id)).toEqual([ID2]);
    await s.generate();
    expect(s.makePicture).toHaveBeenCalledTimes(2);
    expect(s.cacheHits).toEqual([false, false, true]);
  });

  it('misses for another room or a sketch that differs by one byte', async () => {
    const s = setup();
    await s.generate();
    await s.generate({ roomId: 'room-2', image: validBody.image });
    await s.generate({ roomId: 'room-1', image: pngBase64(800, 600, 1) });
    expect(s.makePicture).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['the brief was refused', { describeSketch: async (): Promise<BriefOutcome> => ({ ok: false, reason: 'refused', detail: 'test' }) }],
    ['the picture step failed', { makePicture: (): Promise<ImageRecord> => Promise.reject(new ContentFlaggedError()) }],
  ])('caches nothing when %s', async (_label, options) => {
    const s = setup(options);
    expect((await s.generate()).status).toBe('failed');
    expect(s.cache.size).toBe(0);
  });

  it('caches nothing without a way to see the room\'s picture', async () => {
    const s = setup({ latestPictureId: undefined });
    await s.generate();
    await s.generate();
    expect(s.makePicture).toHaveBeenCalledTimes(2);
    expect(s.cache.size).toBe(0);
  });

  it('fails the job and frees the room when looking up the room\'s picture throws', async () => {
    let broken = false;
    const s = setup({
      latestPictureId: () => {
        if (broken) throw new Error('doc gone');
        return ID;
      },
    });
    await s.generate(); // fills the cache, so the next job looks up the room's picture
    broken = true;
    expect((await s.generate()).status).toBe('failed');
    // The lock was given back: another job can start.
    broken = false;
    expect((await s.generate()).status).toBe('done');
  });

  it('refuses a fresh that is not a boolean', async () => {
    const res = await testApp({ describeSketch: fakeDescribe }).request('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...validBody, fresh: 'yes' }),
    });
    expect(res.status).toBe(400);
  });
});

describe('cost meter', () => {
  const ID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
  const picture: ImageRecord = { kind: 'image', id: ID, url: `/api/images/${ID}.png`, x: 0, y: 0, w: 800, h: 600, createdAt: '2026-12-05T12:00:00.000Z' };
  let dir = '';
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = '';
  });

  // A real cost tracker (its own temporary log) wired like index.ts: each logged call goes into
  // its job's meter. The fake steps pay through it like the real ones.
  async function setup({
    brief = { ok: true, brief: FAKE_BRIEF },
    withSpend = true,
    hangBrief = false,
    traceJob,
  }: { brief?: BriefOutcome; withSpend?: boolean; hangBrief?: boolean; traceJob?: TraceJob } = {}) {
    dir = await mkdtemp(path.join(tmpdir(), 'meter-'));
    const costs: CostTracker = createCostTracker({
      limits: { dailyUsd: 2, roomDailyUsd: 0.5 },
      logPath: path.join(dir, 'cost-log.jsonl'),
      onEntry: addToJobCost,
    });
    const pay = <T>(roomId: string, kind: 'vision' | 'image', usd: number, inputTokens: number, outputTokens: number, value: T, signal?: AbortSignal) =>
      costs.paidCall({ roomId, kind, model: 'm', estimateUsd: 0.05, timeoutMs: 1_000, signal }, async () => ({ value, usd, inputTokens, outputTokens }));
    // hangBrief: the brief call never answers, until Stop cuts it off.
    const hang = (roomId: string, signal?: AbortSignal) =>
      costs.paidCall<BriefOutcome>({ roomId, kind: 'vision', model: 'm', estimateUsd: 0.0008, timeoutMs: 1_000, signal }, () => new Promise<never>(() => {}));
    const describeSketch: DescribeSketch = ({ roomId, signal }) => (hangBrief ? hang(roomId, signal) : pay(roomId, 'vision', 0.0002, 1557, 150, brief, signal));
    const shown = new Map<string, string>();
    const makePicture: MakePicture = async ({ roomId }) => {
      shown.set(roomId, ID);
      return pay(roomId, 'image', 0.0175, 128, 563, picture);
    };
    const j = fakeJobs();
    const a = testApp({
      describeSketch,
      makePicture,
      latestPictureId: (roomId) => shown.get(roomId) ?? null,
      jobs: j.jobs,
      ...(traceJob ? { traceJob } : {}),
      ...(withSpend ? { roomSpend: (roomId: string) => ({ spentUsd: costs.spentUsd(roomId), budgetUsd: 0.5 }) } : {}),
    });
    let sent = 0;
    async function generate(body: object = validBody, { thenStop = false } = {}) {
      const res = await a.request('/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      expect(res.status).toBe(202);
      if (thenStop) {
        const { stopCode } = (await res.json()) as { stopCode: string };
        // Stop only once the call is running (its estimate reserved).
        await vi.waitFor(() => expect(costs.spentUsd('room-1')).toBeGreaterThan(0));
        const stopped = await a.request('/api/generate/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stopCode }) });
        expect(stopped.status).toBe(204);
      }
      sent += 1;
      await j.settled(sent);
      return j.finished[sent - 1]!;
    }
    return { generate };
  }

  it("puts the job's paid calls and the room's spend today on the finished job", async () => {
    const s = await setup();
    const { meter } = await s.generate();
    expect(meter).toEqual({ usd: 0.0177, estimated: false, inputTokens: 1685, outputTokens: 713, cacheHit: false, roomSpentUsd: 0.0177, roomBudgetUsd: 0.5 });
  });

  it('shows a cache hit as free, with the room total unchanged', async () => {
    const s = await setup();
    await s.generate();
    const { meter } = await s.generate();
    expect(meter).toEqual({ usd: 0, estimated: false, inputTokens: 0, outputTokens: 0, cacheHit: true, roomSpentUsd: 0.0177, roomBudgetUsd: 0.5 });
  });

  it('counts what a failed job already paid for', async () => {
    const s = await setup({ brief: { ok: false, reason: 'invalid', detail: 'test' } });
    const { outcome, meter } = await s.generate();
    expect(outcome.status).toBe('failed');
    expect(meter).toMatchObject({ usd: 0.0002, inputTokens: 1557, outputTokens: 150, roomSpentUsd: 0.0002 });
  });

  it("keeps each room's job cost apart", async () => {
    const s = await setup();
    await s.generate();
    const { meter } = await s.generate({ ...validBody, roomId: 'room-2' });
    expect(meter).toMatchObject({ usd: 0.0177, roomSpentUsd: 0.0177 });
  });

  it("counts a call cut off by Stop at its estimate, marked as estimated, every time", async () => {
    const s = await setup({ hangBrief: true });
    for (let i = 0; i < 5; i += 1) {
      const { outcome, meter } = await s.generate(validBody, { thenStop: true });
      expect(outcome).toEqual({ status: 'stopped' });
      expect(meter).toMatchObject({ usd: 0.0008, estimated: true, inputTokens: 0, outputTokens: 0 });
    }
  });

  it('still attributes the cost when the trace wrapper defers the work', async () => {
    const traceJob: TraceJob = (_job, work) => new Promise((resolve, reject) => setTimeout(() => void work().then(resolve, reject), 1));
    const s = await setup({ traceJob });
    expect((await s.generate()).meter).toMatchObject({ usd: 0.0177, inputTokens: 1685, outputTokens: 713 });
  });

  it('ends jobs without a meter when the server gives no room spend', async () => {
    const s = await setup({ withSpend: false });
    expect(await s.generate()).not.toHaveProperty('meter');
  });
});

describe('per-address limit', () => {
  const ask = (a: ReturnType<typeof createApp>, roomId: string) =>
    a.request('/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...validBody, roomId }) });

  it('refuses an address past its jobs per window with 429, and leaves other addresses alone', async () => {
    let ip = '1.2.3.4';
    const j = fakeJobs();
    // The default limit (IP_LIMIT: 5 an hour), each request in its own room.
    const small = createApp({ describeSketch: fakeDescribe, jobs: j.jobs, clientIp: () => ip, jobLimits: { ...DEFAULT_JOB_LIMITS, roomCooldownMs: 0 } });
    for (let i = 0; i < IP_LIMIT.max; i += 1) expect((await ask(small, `room-${i}`)).status).toBe(202);
    const refused = await ask(small, 'room-x');
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: 'You have made a lot of pictures. Try again in an hour.' });
    ip = '5.6.7.8';
    expect((await ask(small, 'room-y')).status).toBe(202);
  });

  it('refuses an address past its daily limit even when the hourly one has room again, until a day has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = new Date('2026-12-10T08:00:00Z').getTime();
      vi.setSystemTime(start);
      const a = createApp({ describeSketch: fakeDescribe, jobs: fakeJobs().jobs, clientIp: () => '1.2.3.4', jobLimits: { ...DEFAULT_JOB_LIMITS, roomCooldownMs: 0 } });
      let n = 0;
      // Two hours of the hourly maximum: the daily one is reached.
      for (let hour = 0; hour < IP_LIMIT.maxPerDay / IP_LIMIT.max; hour += 1) {
        vi.setSystemTime(start + hour * IP_LIMIT.windowMs);
        for (let i = 0; i < IP_LIMIT.max; i += 1) expect((await ask(a, `room-${(n += 1)}`)).status).toBe(202);
      }
      vi.setSystemTime(start + 5 * IP_LIMIT.windowMs); // the hourly window is clear again
      const refused = await ask(a, 'room-x');
      expect(refused.status).toBe(429);
      expect(await refused.json()).toEqual({ error: "You have made today's pictures. Try again tomorrow." });
      vi.setSystemTime(start + 25 * IP_LIMIT.windowMs); // a day after the first ones
      expect((await ask(a, 'room-y')).status).toBe(202);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not count refused requests', async () => {
    const j = fakeJobs();
    const a = createApp({ describeSketch: fakeDescribe, jobs: j.jobs, clientIp: () => '1.2.3.4', isRoomOpen: () => false });
    for (let i = 0; i < 25; i += 1) expect((await ask(a, `room-${i}`)).status).toBe(409);
  });

  it('has no per-address limit without a client address', async () => {
    const j = fakeJobs();
    const a = createApp({ describeSketch: fakeDescribe, jobs: j.jobs, jobLimits: { ...DEFAULT_JOB_LIMITS, roomCooldownMs: 0 } });
    for (let i = 0; i < 25; i += 1) expect((await ask(a, `room-${i}`)).status).toBe(202);
  });
});

describe('bot checks (Turnstile)', () => {
  // A stand-in for botCheck.ts: accepts the token 'good' for the action it was made for.
  function fakeBotCheck(): BotCheck & { verify: ReturnType<typeof vi.fn> } {
    return {
      verify: vi.fn(async (token: string, action: string) => token === `good-${action}`),
      newRoom: () => ({ roomId: 'abc123defg', pass: '123.sig' }),
      roomPassValid: () => true,
    };
  }
  const checked = (check = fakeBotCheck()) => ({ check, app: testApp({ describeSketch: fakeDescribe, botCheck: { siteKey: 'site-key', check } }) });
  const postTo = (a: ReturnType<typeof testApp>, path: string, body: unknown) =>
    a.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  it('GET /api/config gives the page the public site key, or null when the checks are off', async () => {
    expect(await (await checked().app.request('/api/config')).json()).toEqual({ turnstileSiteKey: 'site-key' });
    expect(await (await app.request('/api/config')).json()).toEqual({ turnstileSiteKey: null });
  });

  it('POST /api/rooms gives a room and its pass for a passed check, and nothing otherwise', async () => {
    const { app: a, check } = checked();
    const ok = await postTo(a, '/api/rooms', { turnstile: 'good-room' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ roomId: 'abc123defg', pass: '123.sig' });
    expect(check.verify).toHaveBeenCalledWith('good-room', 'room', undefined);
    expect((await postTo(a, '/api/rooms', { turnstile: 'good-generate' })).status).toBe(403); // a Generate token can't open a room
    expect((await postTo(a, '/api/rooms', {})).status).toBe(400);
    expect((await postTo(app, '/api/rooms', { turnstile: 'good-room' })).status).toBe(404); // checks off: no such route
  });

  it('refuses a Generate without a token the check accepts, before anything is started', async () => {
    const { app: a, check } = checked();
    const missing = await postTo(a, '/api/generate', validBody);
    expect(missing.status).toBe(403);
    expect(await missing.json()).toEqual({ error: 'Could not confirm you are human. Try again.' });
    expect((await postTo(a, '/api/generate', { ...validBody, turnstile: 'good-room' })).status).toBe(403);
    expect(check.verify).toHaveBeenCalledWith('', 'generate', undefined);
    const accepted = await postTo(a, '/api/generate', { ...validBody, turnstile: 'good-generate' });
    expect(accepted.status).toBe(202);
  });

  it('asks for no token when the checks are off', async () => {
    expect((await postTo(testApp({ describeSketch: fakeDescribe }), '/api/generate', validBody)).status).toBe(202);
  });
});

// Records what the server counts, as [name, label, room].
function recorder() {
  const events: Array<[string, string | undefined, string | undefined]> = [];
  const telemetry: Telemetry = { event: (name, label, room) => void events.push([name, label, room]), render: () => '' };
  return { events, telemetry };
}

describe('telemetry: refused generate requests', () => {
  afterEach(() => vi.restoreAllMocks());
  const ask = (a: ReturnType<typeof testApp>, body: BodyInit = JSON.stringify(validBody)) =>
    a.request('/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });

  it.each([
    ['too-large (body over the limit)', {}, () => JSON.stringify({ ...validBody, image: 'A'.repeat(4 * 1024 * 1024 * 2) }), 'too-large', 413],
    ['too-large (picture over the side limit)', {}, () => JSON.stringify({ ...validBody, image: pngBase64(MAX_SKETCH_SIDE + 1, 10) }), 'too-large', 413],
    ['not-set-up', { describeSketch: undefined }, () => JSON.stringify(validBody), 'not-set-up', 503],
    ['bad-request', {}, () => JSON.stringify({ roomId: 5 }), 'bad-request', 400],
    ['not-png', {}, () => JSON.stringify({ ...validBody, image: Buffer.from('hello').toString('base64') }), 'not-png', 400],
    ['room-not-open', { isRoomOpen: () => false }, () => JSON.stringify(validBody), 'room-not-open', 409],
  ] satisfies Array<[string, Partial<AppOptions>, () => string, string, number]>)('counts %s', async (_label, options, body, reason, status) => {
    const { events, telemetry } = recorder();
    const a = testApp({ describeSketch: fakeDescribe, ...options, telemetry });
    expect((await ask(a, body())).status).toBe(status);
    expect(events.filter(([name]) => name === 'generate_refused').map(([, label]) => label)).toEqual([reason]);
  });

  it('counts a failed bot check with the room, and a busy server, a busy room and a cooldown', async () => {
    const { events, telemetry } = recorder();
    const check: BotCheck = { verify: async (token) => token === 'good', newRoom: () => ({ roomId: 'x', pass: 'y' }), roomPassValid: () => true };
    const a = testApp({ describeSketch: () => new Promise(() => {}), botCheck: { siteKey: 'k', check }, telemetry, jobLimits: { jobTimeoutMs: 60_000, maxRunningJobs: 1, roomCooldownMs: 60_000 } });
    const send = (body: object) => ask(a, JSON.stringify(body));
    expect((await send(validBody)).status).toBe(403);
    expect((await send({ ...validBody, turnstile: 'good' })).status).toBe(202);
    expect((await send({ ...validBody, turnstile: 'good' })).status).toBe(503); // the one running job fills the server
    expect(events.filter(([name]) => name === 'generate_refused')).toEqual([
      ['generate_refused', 'bot-check', 'room-1'],
      ['generate_refused', 'server-busy', 'room-1'],
    ]);
  });

  it('counts room-busy and cooling-down', async () => {
    const { events, telemetry } = recorder();
    const a = testApp({ describeSketch: () => new Promise(() => {}), telemetry, clientIp: () => '1.1.1.1', jobLimits: { jobTimeoutMs: 60_000, maxRunningJobs: 8, roomCooldownMs: 0 } });
    expect((await ask(a)).status).toBe(202);
    expect((await ask(a)).status).toBe(409);
    const cooled = testApp({ describeSketch: fakeDescribe, telemetry, jobLimits: { jobTimeoutMs: 60_000, maxRunningJobs: 8, roomCooldownMs: 60_000 } });
    expect((await ask(cooled)).status).toBe(202);
    expect((await ask(cooled)).status).toBe(429);
    const labels = events.filter(([name]) => name === 'generate_refused').map(([, label]) => label);
    expect(labels).toEqual(['room-busy', 'cooling-down']);
  });

  it('counts an address that made too many pictures as "address-limit"', async () => {
    const { events, telemetry } = recorder();
    const a = createApp({ describeSketch: fakeDescribe, jobs: fakeJobs().jobs, telemetry, clientIp: () => '1.1.1.1', jobLimits: { ...DEFAULT_JOB_LIMITS, roomCooldownMs: 0 } });
    for (let i = 0; i < IP_LIMIT.max; i += 1) expect((await ask(a, JSON.stringify({ ...validBody, roomId: `room-${i}` }))).status).toBe(202);
    expect((await ask(a, JSON.stringify({ ...validBody, roomId: 'room-x' }))).status).toBe(429);
    expect(events.filter(([name]) => name === 'generate_refused')).toEqual([['generate_refused', 'address-limit', 'room-x']]);
  });
});

describe('telemetry: how jobs end', () => {
  afterEach(() => vi.restoreAllMocks());
  const ID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
  const RECORD: ImageRecord = { kind: 'image', id: ID, url: `/api/images/${ID}.png`, x: 0, y: 0, w: 800, h: 600, createdAt: '2026-11-24T12:00:00.000Z' };
  const body = JSON.stringify(validBody);
  const post_ = (a: ReturnType<typeof testApp>) => a.request('/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });

  async function jobEvents(options: Partial<AppOptions>) {
    const { events, telemetry } = recorder();
    const j = fakeJobs();
    expect((await post_(testApp({ ...options, jobs: j.jobs, telemetry }))).status).toBe(202);
    await j.settled();
    return events.filter(([name]) => name === 'job' || name === 'picture_made');
  }

  it('counts a finished job as done with its room, and a made picture', async () => {
    expect(await jobEvents({ describeSketch: fakeDescribe, makePicture: async () => RECORD })).toEqual([
      ['job', 'done', 'room-1'],
      ['picture_made', undefined, undefined],
    ]);
  });

  it('counts a done job without a picture step as done only', async () => {
    expect(await jobEvents({ describeSketch: fakeDescribe })).toEqual([['job', 'done', 'room-1']]);
  });

  it.each([
    ['budget-room', async () => { throw new BudgetExceededError('room'); }, undefined],
    ['budget-total', async () => { throw new BudgetExceededError('global'); }, undefined],
    ['ai-timeout', async () => { throw new PaidCallTimeoutError(1); }, undefined],
    ['ai-busy', async () => { throw new NotBilledError(429); }, undefined],
    ['ai-error', async () => { throw new TypeError('x'); }, undefined],
    ['content-refused', undefined, async () => { throw new ContentFlaggedError(); }],
    ['content-refused', undefined, async () => { throw new ImageBlockedError(); }],
    ['moderation-unavailable', undefined, async () => { throw new ModerationUnavailableError(); }],
    ['broken-picture', undefined, async () => { throw new InvalidImageError(); }],
    ['storage', undefined, async () => { throw new PictureStorageError({ cause: new Error('x') }); }],
    ['room-closed', undefined, async () => { throw new RoomGoneError(); }],
  ] satisfies Array<[string, (() => Promise<never>) | undefined, (() => Promise<never>) | undefined]>)('counts a failed job as %s and makes no picture', async (reason, describeFails, pictureFails) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const options: Partial<AppOptions> = describeFails ? { describeSketch: describeFails } : { describeSketch: fakeDescribe, makePicture: pictureFails };
    expect(await jobEvents(options)).toEqual([['job', reason, 'room-1']]);
  });

  it.each([
    ['refused', 'brief-refused'],
    ['truncated', 'brief-unusable'],
    ['invalid', 'brief-unusable'],
  ] as const)('counts a brief that is %s as %s', async (why, label) => {
    expect(await jobEvents({ describeSketch: async () => ({ ok: false, reason: why, detail: 'test' }) })).toEqual([['job', label, 'room-1']]);
  });

  it('counts a job past its deadline as job-timeout, once, and logs the failure once when the work fails late', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let failLate: (e: Error) => void = () => {};
    const makePicture: MakePicture = () => new Promise<ImageRecord>((_resolve, reject) => { failLate = reject; });
    const events = await jobEvents({ describeSketch: fakeDescribe, makePicture, jobLimits: { jobTimeoutMs: 30, maxRunningJobs: 8, roomCooldownMs: 0 } });
    expect(events).toEqual([['job', 'job-timeout', 'room-1']]);
    failLate(new TypeError('late'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(error.mock.calls).toEqual([['generate: failed (JobTimeoutError)']]);
  });

  it('counts a stopped job as stopped, and a picture that arrives after Stop is not counted as made', async () => {
    const { events, telemetry } = recorder();
    const j = fakeJobs();
    let finish: (r: ImageRecord) => void = () => {};
    const makePicture: MakePicture = () => new Promise<ImageRecord>((resolve) => { finish = resolve; });
    const a = testApp({ describeSketch: fakeDescribe, makePicture, jobs: j.jobs, telemetry });
    const res = await post_(a);
    const { stopCode } = (await res.json()) as { stopCode: string };
    await vi.waitFor(() => expect(typeof finish).toBe('function'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const stopRes = await a.request('/api/generate/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stopCode }) });
    expect(stopRes.status).toBe(204);
    await j.settled();
    finish(RECORD);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.filter(([name]) => name === 'job' || name === 'picture_made')).toEqual([['job', 'stopped', 'room-1']]);
  });

  it('does not count picture_made for a cache hit, but still counts the job as done', async () => {
    const { events, telemetry } = recorder();
    const j = fakeJobs();
    const shown = new Map<string, string>();
    const cache: ResultCache = new Map();
    const makePicture: MakePicture = async ({ roomId }) => { shown.set(roomId, ID); return RECORD; };
    const a = testApp({ describeSketch: fakeDescribe, makePicture, cache, latestPictureId: (r) => shown.get(r) ?? null, jobs: j.jobs, telemetry });
    expect((await post_(a)).status).toBe(202);
    await j.settled(1);
    expect((await post_(a)).status).toBe(202);
    await j.settled(2);
    expect(events.filter(([name]) => name === 'picture_made')).toHaveLength(1);
    expect(events.filter(([name]) => name === 'job')).toEqual([['job', 'done', 'room-1'], ['job', 'done', 'room-1']]);
  });

  it('counts a job whose record cannot be written as "unknown"', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { events, telemetry } = recorder();
    const jobs: RoomJobs = { open: () => {}, start: () => 'job-1', finish: () => { throw new Error('doc gone'); } };
    expect((await post_(testApp({ describeSketch: fakeDescribe, jobs, telemetry }))).status).toBe(202);
    await vi.waitFor(() => expect(events.filter(([name]) => name === 'job').map(([, label]) => label)).toContain('unknown'));
  });

  it('hands the reason code to the job record (roomJobs then keeps it out of the room)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const j = fakeJobs();
    await post_(testApp({ describeSketch: () => Promise.reject(new TypeError('x')), jobs: j.jobs }));
    await j.settled();
    expect(j.finished[0]?.outcome).toMatchObject({ status: 'failed', reason: 'ai-error' });
  });
});

describe('telemetry: POST /api/rooms', () => {
  const check = (verified: boolean): BotCheck => ({ verify: async () => verified, newRoom: () => ({ roomId: 'abc123defg', pass: '1.sig' }), roomPassValid: () => true });
  const rooms = (a: ReturnType<typeof testApp>, body: BodyInit) =>
    a.request('/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });

  it.each([
    ['created', true, { turnstile: 'tok' }, 200],
    ['bot-check', false, { turnstile: 'tok' }, 403],
    ['bad-request', true, {}, 400],
  ])('counts room_start %s', async (result, verified, body, status) => {
    const { events, telemetry } = recorder();
    const a = testApp({ botCheck: { siteKey: 'k', check: check(verified) }, telemetry });
    expect((await rooms(a, JSON.stringify(body))).status).toBe(status);
    expect(events).toEqual([['room_start', result, undefined]]);
  });

  it('refuses a body over 4096 bytes with 413 before reading it, and does not count it as a start', async () => {
    const { events, telemetry } = recorder();
    const verify = vi.fn(async () => true);
    const a = testApp({ botCheck: { siteKey: 'k', check: { ...check(true), verify } }, telemetry });
    const res = await rooms(a, JSON.stringify({ turnstile: 'a'.repeat(5000) }));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'Request too large.' });
    expect(verify).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });
});

describe('POST /api/client-events', () => {
  const report = (a: ReturnType<typeof testApp>, body: BodyInit, headers: Record<string, string> = { 'Content-Type': 'application/json' }) =>
    a.request('/api/client-events', { method: 'POST', headers, body });

  it.each(CLIENT_PROBLEMS)('answers 204 and counts %s', async (reason) => {
    const { events, telemetry } = recorder();
    const res = await report(testApp({ telemetry }), JSON.stringify({ reason }));
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(events).toEqual([['client_problem', reason, undefined]]);
  });

  it.each([
    ['a reason that is not on the list', { reason: 'something-else' }],
    ['a label-breaking reason', { reason: 'js-error"} 1\nevil' }],
    ['no reason', {}],
    ['a number', { reason: 1 }],
    ['an array', { reason: ['js-error'] }],
    ['null', null],
    ['a string body', 'js-error'],
  ])('answers 400 and counts nothing for %s', async (_label, value) => {
    const { events, telemetry } = recorder();
    expect((await report(testApp({ telemetry }), JSON.stringify(value))).status).toBe(400);
    expect(events).toEqual([]);
  });

  it('answers 400 for a body that is not JSON', async () => {
    const { events, telemetry } = recorder();
    expect((await report(testApp({ telemetry }), '{not json')).status).toBe(400);
    expect(events).toEqual([]);
  });

  it('refuses a body over 4096 bytes with 413 and counts nothing', async () => {
    const { events, telemetry } = recorder();
    const res = await report(testApp({ telemetry }), JSON.stringify({ reason: 'js-error', pad: 'a'.repeat(5000) }));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'Request too large.' });
    expect(events).toEqual([]);
  });

  it('refuses a request from another site that sends text/plain, so it needs a preflight', async () => {
    const { events, telemetry } = recorder();
    const res = await report(testApp({ telemetry }), JSON.stringify({ reason: 'js-error' }), { 'Content-Type': 'text/plain', Origin: 'http://evil.test' });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(events).toEqual([]);
  });

  it('answers 429 after CLIENT_REPORTS_PER_MINUTE per address, counting invalid bodies too (limit before parse)', async () => {
    const { events, telemetry } = recorder();
    const a = testApp({ telemetry, clientIp: (c) => c.req.header('x-test-ip') ?? 'none' });
    const send = (body: string, ip = '1.1.1.1') => report_(a, body, ip);
    const half = CLIENT_REPORTS_PER_MINUTE / 2;
    for (let i = 0; i < half; i += 1) expect((await send('junk')).status).toBe(400);
    for (let i = 0; i < CLIENT_REPORTS_PER_MINUTE - half; i += 1) expect((await send(JSON.stringify({ reason: 'js-error' }))).status).toBe(204);
    const over = await send(JSON.stringify({ reason: 'js-error' }));
    expect(over.status).toBe(429);
    expect((await send('junk')).status).toBe(429); // junk is refused by the limit, not parsed
    expect(events).toHaveLength(CLIENT_REPORTS_PER_MINUTE - half);
    expect((await send(JSON.stringify({ reason: 'js-error' }), '2.2.2.2')).status).toBe(204); // another address is not affected
  });

  function report_(a: ReturnType<typeof testApp>, body: string, ip: string) {
    return a.request('/api/client-events', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-ip': ip }, body });
  }
});

describe('createPerMinute', () => {
  afterEach(() => vi.useRealTimers());

  it('allows max per address a minute, then refuses, and allows again once the minute has passed', () => {
    let time = 0;
    const allow = createPerMinute(2, () => time);
    expect([allow('a'), allow('a'), allow('a'), allow('b')]).toEqual([true, true, false, true]);
    time = 59_999;
    expect(allow('a')).toBe(false);
    time = 60_000;
    expect(allow('a')).toBe(true);
  });

  it('does not count a refused attempt toward the minute', () => {
    let time = 0;
    const allow = createPerMinute(1, () => time);
    expect(allow('a')).toBe(true);
    time = 30_000;
    for (let i = 0; i < 5; i += 1) expect(allow('a')).toBe(false);
    time = 60_000; // the first one is a minute old, however many were refused since
    expect(allow('a')).toBe(true);
  });

  it('stays bounded: more than MAX_ADDRESSES addresses in one minute clears the table instead of growing without end', () => {
    const allow = createPerMinute(1, () => 1000);
    for (let i = 0; i <= MAX_ADDRESSES + 5; i += 1) allow(`ip-${i}`);
    // The table was cleared when it passed the cap: an early address is forgotten and allowed again.
    expect(allow('ip-0')).toBe(true);
    // An address added after the clear is still counted.
    const last = `ip-${MAX_ADDRESSES + 5}`;
    expect(allow(last)).toBe(false);
  });

  it('sweeps old addresses once the table is over the cap, keeping those that are still recent', () => {
    let time = 0;
    const allow = createPerMinute(1, () => time);
    for (let i = 0; i < MAX_ADDRESSES; i += 1) allow(`old-${i}`);
    time = 100_000;
    allow('recent'); // table is now MAX_ADDRESSES + 1: over the cap
    allow('another'); // triggers the sweep: the old ones are dropped
    expect(allow('recent')).toBe(false); // still remembered
    expect(allow('old-0')).toBe(true); // forgotten (and they were over a minute old anyway)
  });

  it('sweeps at most once a minute, then clears if still over the cap', () => {
    let time = 0;
    const allow = createPerMinute(1, () => time);
    for (let i = 0; i < MAX_ADDRESSES + 1; i += 1) allow(`ip-${i}`); // all at t=0; over the cap
    time = 10;
    allow('x'); // first sweep (swept starts at 0, 10 < 60000: throttled) -> over the cap -> cleared
    expect(allow('ip-1')).toBe(true); // table was cleared
  });
});

describe('telemetry: unhandled errors', () => {
  it('counts a server_error when a route throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { events, telemetry } = recorder();
    const a = testApp({ telemetry });
    a.get('/api/boom', () => { throw new Error('x'); });
    expect((await a.request('/api/boom')).status).toBe(500);
    expect(events).toEqual([['server_error', undefined, undefined]]);
    vi.restoreAllMocks();
  });
});

describe('POST /api/generate when the server is stopping', () => {
  const send = (a: ReturnType<typeof createApp>) =>
    a.request('/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody) });

  it('stops every running job, cutting off its paid call, and ends it as stopped', async () => {
    const shutdown = new AbortController();
    const j = fakeJobs();
    let callSignal: AbortSignal | undefined;
    // A brief that waits until its call is cut off, like a paid call in flight.
    const describeSketch: AppOptions['describeSketch'] = ({ signal }) =>
      new Promise((_resolve, reject) => {
        callSignal = signal;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    const a = testApp({ describeSketch, jobs: j.jobs, shutdown: shutdown.signal });
    expect((await send(a)).status).toBe(202);
    await vi.waitFor(() => expect(callSignal).toBeDefined());
    shutdown.abort();
    await j.settled();
    expect(callSignal?.aborted).toBe(true);
    expect(j.finished[0]?.outcome).toEqual({ status: 'stopped' });
  });

  it('refuses new requests once stopping, with 503 and no job', async () => {
    const shutdown = new AbortController();
    const j = fakeJobs();
    const a = testApp({ describeSketch: fakeDescribe, jobs: j.jobs, shutdown: shutdown.signal });
    shutdown.abort();
    const res = await send(a);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'The server is restarting. Try again in a minute.' });
    expect(j.started).toEqual([]);
  });
});

describe('per-address Generate limit: the address list stays bounded', () => {
  it('forgets the oldest addresses once more than maxAddresses are remembered, so an address at its hourly limit may go again', async () => {
    let ip = 'a';
    const route = createGenerateRoute({
      locks: createRoomLocks(),
      jobs: fakeJobs().jobs,
      describeSketch: fakeDescribe,
      isRoomOpen: () => true,
      clientIp: () => ip,
      limits: { ...DEFAULT_JOB_LIMITS, roomCooldownMs: 0 },
      ipLimit: { ...IP_LIMIT, max: 1, maxAddresses: 3 },
    });
    const a = new Hono().route('/api/generate', route);
    const ask = (roomId: string) =>
      a.request('/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...validBody, roomId }) });
    expect((await ask('room-a1')).status).toBe(202);
    expect((await ask('room-a2')).status).toBe(429); // 'a' is at its limit
    for (const other of ['b', 'c', 'd']) {
      ip = other;
      expect((await ask(`room-${other}`)).status).toBe(202);
    }
    ip = 'e'; // a fifth address: the list (4 remembered) is over 3, so the oldest ('a') goes
    expect((await ask('room-e')).status).toBe(202);
    ip = 'a';
    expect((await ask('room-a3')).status).toBe(202);
    ip = 'd'; // only as many as needed were forgotten: 'd' is still at its limit
    expect((await ask('room-d2')).status).toBe(429);
  });
});

describe('per-address Generate limit: an address at its daily limit is not forgotten', () => {
  it('keeps an address that made its daily pictures when the list is full, so a flood of addresses cannot reset it', async () => {
    let ip = 'a';
    const route = createGenerateRoute({
      locks: createRoomLocks(),
      jobs: fakeJobs().jobs,
      describeSketch: fakeDescribe,
      isRoomOpen: () => true,
      clientIp: () => ip,
      limits: { ...DEFAULT_JOB_LIMITS, roomCooldownMs: 0 },
      ipLimit: { ...IP_LIMIT, max: 100, maxPerDay: 2, maxAddresses: 2 },
    });
    const a = new Hono().route('/api/generate', route);
    const ask = (roomId: string) =>
      a.request('/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...validBody, roomId }) });
    expect((await ask('room-a1')).status).toBe(202);
    expect((await ask('room-a2')).status).toBe(202); // 'a' reached its daily 2
    for (const other of ['b', 'c', 'd', 'e']) {
      ip = other;
      expect((await ask(`room-${other}`)).status).toBe(202);
    }
    ip = 'a';
    expect((await ask('room-a3')).status).toBe(429);
  });
});
