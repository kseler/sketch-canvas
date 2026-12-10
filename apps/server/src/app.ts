import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { z } from 'zod';
import { MAX_TOKEN_LENGTH, type BotCheck } from './botCheck';
import { DEFAULT_ALLOWED_ORIGINS } from './config';
import type { DescribeSketch } from './describeSketch';
import type { ImageStore } from './imageStore';
import type { MakePicture } from './picture';
import type { ResultCache } from './resultCache';
import { createGenerateRoute, type JobLimits, type RoomSpend, type TraceJob } from './generate';
import type { RoomJobs } from './roomJobs';
import { createRoomLocks, type RoomLocks } from './roomLocks';
import { NO_TELEMETRY, type Telemetry } from './telemetry';

export type AppOptions = {
  // Web pages that may call the API from a browser. In development the web app goes through
  // Vite's proxy, which keeps the page's Origin (http://localhost:5173), so that must be listed.
  allowedOrigins?: string[];
  locks?: RoomLocks;
  // Writes each generation's status into the room's shared document (roomJobs.ts).
  jobs: RoomJobs;
  // The vision step. Without one (no API key), Generate answers 503 and the canvas still works.
  describeSketch?: DescribeSketch;
  // The image step. Without one (no image key), Generate stops after the brief.
  makePicture?: MakePicture;
  // The picture a room shows now, for the result cache (generate.ts).
  latestPictureId?: (roomId: string) => string | null;
  // The result cache; tests pass their own to look inside. The route makes one otherwise.
  cache?: ResultCache;
  // Where generated pictures are stored, for GET /api/images/:file.
  images?: ImageStore;
  // Whether someone has the room open (sync.ts isRoomOpen). Tests default to "yes".
  isRoomOpen?: (roomId: string) => boolean;
  // The job deadline and how many jobs may run at once; defaults in generate.ts.
  jobLimits?: JobLimits;
  // Runs each Generate job as one trace (tracing.ts). Without it, jobs aren't traced.
  traceJob?: TraceJob;
  // What a room has spent today and its budget, for the cost meter (generate.ts).
  roomSpend?: RoomSpend;
  // The request's client address, for the per-address Generate limit (clientIp.ts).
  clientIp?: (c: Context) => string;
  // Turnstile bot checks (botCheck.ts) and the public site key the page needs for them. Without it,
  // no checks: new rooms and Generate work as before.
  botCheck?: { siteKey: string; check: BotCheck };
  // Counters for /metrics and failure log lines (telemetry.ts). Without it, nothing is counted.
  telemetry?: Telemetry;
  // Fires when the server is stopping: running Generate jobs are stopped (generate.ts).
  shutdown?: AbortSignal;
  // The built web app (apps/web/dist), served from the same address as the API and the rooms.
  // Without it (development: Vite serves the page) only the API answers.
  webDir?: string;
};

const NewRoomRequest = z.object({ turnstile: z.string().min(1).max(MAX_TOKEN_LENGTH) });

// Problems only the browser sees (apps/web/src/lib/report.ts sends them). A fixed list: no free
// text, so nothing personal and nothing a script could fill the counters' labels with. Anyone can
// send these, so the counts are hints for debugging, not numbers to alert on.
export const CLIENT_PROBLEMS = ['ws-unreachable', 'reconnect-loop', 'turnstile-blocked', 'turnstile-failed', 'js-error'] as const;
const ClientProblem = z.object({ reason: z.enum(CLIENT_PROBLEMS) });
// Reports one address may send a minute. A tab sends each problem at most once per page load.
export const CLIENT_REPORTS_PER_MINUTE = 30;
// The small JSON routes' bodies (a token or a reason): refused unread above this.
const SMALL_BODY_BYTES = 4_096;
const smallBody = bodyLimit({ maxSize: SMALL_BODY_BYTES, onError: (c) => c.json({ error: 'Request too large.' }, 413) });

// The page may load only our own files, talk only to our own server (fetch and the room's
// WebSocket: 'self' covers wss:// on the same host) and can't be framed by another site. The one
// exception is Cloudflare Turnstile (botCheck.ts): its script, and the frame it shows its checkbox
// in, come from Cloudflare (what Cloudflare's docs ask for).
const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';
const PAGE_CSP = {
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'", TURNSTILE_ORIGIN],
  frameSrc: [TURNSTILE_ORIGIN],
  connectSrc: ["'self'"],
  imgSrc: ["'self'", 'data:', 'blob:'],
  objectSrc: ["'none'"],
  baseUri: ["'self'"],
  formAction: ["'self'"],
  frameAncestors: ["'none'"],
};

// The web app's files, with security headers. Vite names every file in assets/ after its content,
// so those never change and can be cached for good; anything else (index.html) is checked each time.
// GET and HEAD only; anything else falls through to a 404.
function serveWebApp(app: Hono, root: string): void {
  app.get(
    '*',
    // The canvas needs no camera, microphone or location: no page script may ask for them.
    secureHeaders({ contentSecurityPolicy: PAGE_CSP, permissionsPolicy: { camera: [], microphone: [], geolocation: [] } }),
    async (c, next) => {
      await next();
      c.header('Cache-Control', c.req.path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
    serveStatic({ root }),
  );
}

// CORS alone does not stop a request: it only stops the browser from reading the answer, and it
// asks first (a preflight) only for "non-simple" requests. A page on another site can still send
// `fetch(ourUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: json })`
// with no preflight, and the server would do the work (and, from chunk 3, spend money).
// So every request that can change something must come from an allowed page (or from no page at
// all, like curl), and must say it is JSON. Browsers always send Origin on a cross-site POST and
// can't fake it. Deny by default: only the read-only methods skip the check, so a PUT or DELETE
// route added later is covered without anyone remembering to add it here.
const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function postGuard(allowedOrigins: readonly string[]): MiddlewareHandler {
  return async (c, next) => {
    if (READ_ONLY_METHODS.has(c.req.method)) return next();
    const origin = c.req.header('Origin');
    if (origin !== undefined && !allowedOrigins.includes(origin)) {
      return c.json({ error: 'This page may not use the API.' }, 403);
    }
    // Only application/json, which is never a "simple" type, so a browser can't send it from
    // another site without the preflight that CORS then refuses.
    const type = c.req.header('Content-Type') ?? '';
    if (!/^application\/json\s*(;|$)/i.test(type)) {
      return c.json({ error: 'Send the request as JSON.' }, 415);
    }
    return next();
  };
}

// The HTTP routes, without starting a server, so tests can call them with app.request().
export function createApp({
  allowedOrigins = DEFAULT_ALLOWED_ORIGINS,
  locks = createRoomLocks(),
  jobs,
  describeSketch,
  makePicture,
  latestPictureId,
  cache,
  images,
  isRoomOpen = () => true,
  jobLimits,
  traceJob,
  roomSpend,
  clientIp,
  botCheck,
  telemetry = NO_TELEMETRY,
  webDir,
  shutdown,
}: AppOptions): Hono {
  const app = new Hono();
  const reports = createPerMinute(CLIENT_REPORTS_PER_MINUTE);
  // Lets the listed origins read our answers. Other sites can't read them, and can't send JSON
  // without a preflight, which fails for them. CORS only binds browsers: curl or a script ignores
  // it, which is what the rate limits and the invite code are for (Nov 30).
  app.use('/api/*', cors({ origin: [...allowedOrigins] }));
  // Covers /api/* only: every route that changes something must live under /api.
  app.use('/api/*', postGuard(allowedOrigins));
  app.get('/api/health', (c) => c.json({ ok: true }));
  // What the page needs to know before it runs a bot check. The site key is public by design.
  app.get('/api/config', (c) => c.json({ turnstileSiteKey: botCheck?.siteKey ?? null }));
  // A new room, after a passed bot check: its id and the pass that lets the room server create it.
  app.post('/api/rooms', smallBody, async (c) => {
    if (!botCheck) return c.json({ error: 'Not found.' }, 404);
    const parsed = NewRoomRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      telemetry.event('room_start', 'bad-request');
      return c.json({ error: 'Bad request.' }, 400);
    }
    if (!(await botCheck.check.verify(parsed.data.turnstile, 'room', clientIp?.(c)))) {
      telemetry.event('room_start', 'bot-check');
      return c.json({ error: 'Could not confirm you are human. Try again.' }, 403);
    }
    telemetry.event('room_start', 'created');
    return c.json(botCheck.check.newRoom());
  });
  // A problem the browser saw: counted and logged (telemetry.ts), nothing else.
  app.post('/api/client-events', smallBody, async (c) => {
    // Limited before the body is read, so junk counts against the limit too.
    const ip = clientIp?.(c);
    if (ip !== undefined && !reports(ip)) return c.json({ error: 'Too many reports.' }, 429);
    const parsed = ClientProblem.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Bad request.' }, 400);
    telemetry.event('client_problem', parsed.data.reason);
    return c.body(null, 204);
  });
  const limits = jobLimits ? { limits: jobLimits } : {};
  app.route('/api/generate', createGenerateRoute({ locks, jobs, describeSketch, makePicture, latestPictureId, cache, isRoomOpen, traceJob, roomSpend, clientIp, botCheck: botCheck?.check, telemetry, ...(shutdown ? { shutdown } : {}), ...limits }));
  // A stored picture. Only names our store writes can match (UUID + .png), so no other file can be
  // read. nosniff: browsers must treat it as the PNG we say it is, never guess another type.
  app.get('/api/images/:file', async (c) => {
    const png = images ? await images.read(c.req.param('file')) : null;
    if (!png) return c.json({ error: 'Not found.' }, 404);
    // A plain copy: Hono wants a Uint8Array backed by an ArrayBuffer, not Node's shared Buffer pool.
    return c.body(new Uint8Array(png), 200, {
      'Content-Type': 'image/png',
      'X-Content-Type-Options': 'nosniff',
      // Opened directly, the file may do nothing but be shown.
      'Content-Security-Policy': "default-src 'none'",
      // A picture never changes once stored (a new one gets a new name).
      'Cache-Control': 'public, max-age=31536000, immutable',
    });
  });
  // Last, so the API always wins.
  if (webDir) serveWebApp(app, webDir);
  // Anything a route didn't handle: a fixed reply, and only the error's name in the log.
  app.onError((error, c) => {
    telemetry.event('server_error');
    console.error(`unhandled error: ${error.name}`);
    return c.json({ error: 'Something went wrong.' }, 500);
  });
  return app;
}

// Whether an address may send another one this minute (and counts it if so). The map is swept at
// most once a minute; if it is still over MAX_ADDRESSES after that (a flood from many addresses),
// it is emptied: the limit is forgotten for a minute rather than letting memory grow.
export const MAX_ADDRESSES = 10_000;
export function createPerMinute(max: number, now: () => number = Date.now): (ip: string) => boolean {
  const times = new Map<string, number[]>();
  let swept = 0;
  return (ip) => {
    const at = now();
    if (times.size > MAX_ADDRESSES && at - swept >= 60_000) {
      swept = at;
      for (const [key, list] of times) if (list.every((t) => at - t >= 60_000)) times.delete(key);
    }
    if (times.size > MAX_ADDRESSES) times.clear();
    const recent = (times.get(ip) ?? []).filter((t) => at - t < 60_000);
    const allowed = recent.length < max;
    if (allowed) recent.push(at);
    times.set(ip, recent);
    return allowed;
  };
}
