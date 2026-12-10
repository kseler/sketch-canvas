import { randomBytes } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { BudgetExceededError } from './budget';
import { NotBilledError, PaidCallTimeoutError } from './cost';
import type { BriefOutcome, DescribeSketch } from './describeSketch';
import { DEV_IMAGE_TIER, ImageBlockedError, InvalidImageError } from './generateImage';
import { ContentFlaggedError, ModerationUnavailableError } from './moderation';
import { PictureStorageError, type MakePicture } from './picture';
import { decodeBase64, readPngInfo } from './png';
import { resultKey, type CachedResult, type ResultCache } from './resultCache';
import { MAX_TOKEN_LENGTH, type BotCheck } from './botCheck';
import { ROOM_ID } from './roomId';
import { RoomGoneError } from './roomImages';
import { emptyJobCost, measureJobCost, type JobCost } from './jobCost';
import type { JobMeter, JobOutcome, RoomJobs } from './roomJobs';
import type { RoomLocks } from './roomLocks';
import { NO_TELEMETRY, type Telemetry } from './telemetry';
import type { Tracing } from './tracing';

// Limits for an uploaded sketch. An 800x600 line drawing is typically 10-100 KB.
export const MAX_SKETCH_BYTES = 1_000_000;
// Claude's high-resolution vision tier downscales anything with a longer edge, so a bigger sketch
// would cost upload time and give the model nothing extra.
export const MAX_SKETCH_SIDE = 2576;
// base64 is 4/3 of the bytes, plus a little JSON around it.
const MAX_BASE64_LENGTH = Math.ceil(MAX_SKETCH_BYTES / 3) * 4;
const MAX_BODY_BYTES = MAX_BASE64_LENGTH + 1_000;

const GenerateRequest = z.object({
  roomId: z.string().regex(ROOM_ID),
  image: z.string().min(1).max(MAX_BASE64_LENGTH),
  // Regenerate: the player wants a new picture, so the result cache is not read (the new picture
  // still replaces the cached one).
  fresh: z.boolean().optional(),
  // The Turnstile token, when bot checks are on (botCheck.ts).
  turnstile: z.string().max(MAX_TOKEN_LENGTH).optional(),
});

// The stop code: 16 random bytes as base64url. Given only to whoever started the job (the 202
// reply); the job id is in the shared document, so it can't be what lets someone stop a job.
const STOP_CODE = /^[A-Za-z0-9_-]{22}$/;
const StopRequest = z.object({ stopCode: z.string().regex(STOP_CODE) });

// Error messages stay short and generic: they say what to fix, not how the server works.
const tooLarge = { error: 'The sketch is too large.' };

type SketchImage = { base64: string; width: number; height: number };
// What a room has spent today and its daily budget (cost.ts spentUsd, config.ts ROOM_BUDGET_USD).
export type RoomSpend = (roomId: string) => { spentUsd: number; budgetUsd: number };

// Dollars to the micro-dollar the budget counts in, so sums of floats don't show as 0.017530000000000001.
const roundUsd = (usd: number): number => Math.round(usd * 1_000_000) / 1_000_000;

// One job's input. `key` is its result-cache key (resultCache.ts).
type JobInput = { roomId: string; id: string; image: SketchImage; key: string; fresh: boolean };

// No job may hold a room longer than this. The paid calls have their own timeouts (brief 30 s,
// moderation 10 s, picture 120 s); this also covers the steps that have none (saving the picture,
// writing the picture log), so a hung disk can't grey out Generate in a room for good.
export const JOB_TIMEOUT_MS = 200_000;
// Jobs running at once on the whole server. The answer no longer waits for the work, so without
// this a script could start a job in many rooms at once, each holding its sketch (up to ~1.3 MB)
// in memory. The daily caps still bound the money; this bounds memory and open AI calls.
// A job leaves the count when it ends, deadline and Stop included, even if its last step (a free
// moderation check, saving a picture) is still finishing: those short tails aren't counted.
export const MAX_RUNNING_JOBS = 8;
// After a job ends (done, failed or stopped), its room waits this long before the next one starts.
// Slows a Generate → Stop loop, which would otherwise burn through the room's budget in about a
// minute without anyone seeing a picture. The budget caps still bound the money; this bounds the pace.
export const ROOM_COOLDOWN_MS = 10_000;

export type TraceJob = Tracing['job'];

// The sketch was exported at canvas size (1 canvas unit = 1 pixel), so the picture belongs over the
// area the sketch covers. With a region (instant mode) x and y will come from it.
function areaOf(image: SketchImage) {
  return { x: 0, y: 0, w: image.width, h: image.height };
}

export type JobLimits = { jobTimeoutMs: number; maxRunningJobs: number; roomCooldownMs: number };

// Generate requests one address may start per hour, and per day (with a client address: see clientIp
// below). The budget caps bound the money; this stops one person or script from using a big share
// of a day's budget: 10 pictures (about $0.18) is under a tenth of the $2 daily cap.
// `maxAddresses`: addresses remembered at once. Past this (a flood from many addresses) the oldest
// are forgotten rather than the list grown, except those at their daily limit (each of those made
// 10 pictures, so the budget caps keep them few).
export const IP_LIMIT = { max: 5, windowMs: 60 * 60 * 1000, maxPerDay: 10, maxAddresses: 10_000 };
const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_JOB_LIMITS: JobLimits = { jobTimeoutMs: JOB_TIMEOUT_MS, maxRunningJobs: MAX_RUNNING_JOBS, roomCooldownMs: ROOM_COOLDOWN_MS };

// The whole job ran past JOB_TIMEOUT_MS.
export class JobTimeoutError extends Error {
  constructor() {
    super('The job took too long.');
    this.name = 'JobTimeoutError';
  }
}

// The person who started the job clicked Stop. Not a failure: the job ends as 'stopped'.
export class JobStoppedError extends Error {
  constructor() {
    super('The job was stopped.');
    this.name = 'JobStoppedError';
  }
}

const FALLBACK_FAILURE = 'Could not reach the AI service. Try again later.';

// A failed job: the player's message and a short reason code for /metrics and LangSmith.
type Failure = { status: 'failed'; error: string; reason: string };
const failed = (reason: string, error: string): Failure => ({ status: 'failed', error, reason });

// Why there is no brief, in words for the player. Fixed strings only: nothing from the model,
// the provider or the request is echoed.
// They are also sent to LangSmith as a failed job's error (tracing.ts), so keep them fixed.
const OUTCOME_FAILURES: Record<Exclude<BriefOutcome, { ok: true }>['reason'], Failure> = {
  refused: failed('brief-refused', 'The AI declined to describe this sketch. Try drawing something else.'),
  truncated: failed('brief-unusable', "The AI's answer was unusable. Try again."),
  invalid: failed('brief-unusable', "The AI's answer was unusable. Try again."),
};

// A thrown error as a failed job. Logs only the error's name (and HTTP status): SDK errors can carry
// request details, and the request holds the player's sketch.
function failureFor(error: unknown): Failure {
  if (error instanceof BudgetExceededError) {
    return error.scope === 'room'
      ? failed('budget-room', "This room has used today's AI budget. Try again tomorrow.")
      : failed('budget-total', "Today's AI budget is used up. Try again tomorrow.");
  }
  if (error instanceof PaidCallTimeoutError) return failed('ai-timeout', 'The AI took too long. Try again.');
  // Flagged by our moderation check or by the image service's own: the same answer, no categories.
  // Logged (name only, never the prompt), so repeated abuse is visible.
  if (error instanceof ContentFlaggedError || error instanceof ImageBlockedError) {
    console.warn(`generate: picture refused (${error.name})`);
    return failed('content-refused', "That sketch can't be turned into a picture. Try drawing something else.");
  }
  const name = error instanceof Error ? error.name : typeof error;
  const detail = error instanceof NotBilledError ? ` ${error.status}${error.code ? ` ${error.code}` : ''}` : '';
  console.error(`generate: failed (${name}${detail})`);
  // Fail closed: no check, no picture.
  if (error instanceof ModerationUnavailableError) {
    return failed('moderation-unavailable', "Couldn't check the picture request. Try again in a minute.");
  }
  if (error instanceof JobTimeoutError) return failed('job-timeout', 'The AI took too long. Try again.');
  if (error instanceof InvalidImageError) return failed('broken-picture', 'The picture came back broken. Try again.');
  if (error instanceof PictureStorageError) return failed('storage', 'The picture was made but could not be saved. Try again.');
  // Nobody sees this message (the room is gone); the reason is for /metrics.
  if (error instanceof RoomGoneError) return failed('room-closed', 'This room closed before the picture was ready.');
  // The provider's own rate limit (429) or overload (529): busy, worth another try soon.
  if (error instanceof NotBilledError && (error.status === 429 || error.status === 529)) {
    return failed('ai-busy', 'The AI service is busy. Try again in a minute.');
  }
  return failed('ai-error', FALLBACK_FAILURE);
}

// An error's name for the log, never its message (it could carry the sketch or a key), and never
// a throw (a hostile `name` getter).
function nameOf(error: unknown): string {
  try {
    return error instanceof Error ? String(error.name) : typeof error;
  } catch {
    return 'unknown';
  }
}

// failureFor, made total: a thrown value whose `name` getter throws (or a log that fails) must
// not stop the job from being recorded and the room from being freed.
function safeFailureFor(error: unknown): Failure {
  try {
    return failureFor(error);
  } catch {
    return failed('unknown', FALLBACK_FAILURE);
  }
}

// How a job's work ended, as an outcome: Stop is 'stopped', anything else thrown is a failure.
const outcomeOf = (error: unknown): JobOutcome => (error instanceof JobStoppedError ? { status: 'stopped' } : safeFailureFor(error));

// The job's label in /metrics: done, stopped, or why it failed.
const jobLabel = (outcome: JobOutcome): string => (outcome.status === 'failed' ? (outcome.reason ?? 'unknown') : outcome.status);

// POST /api/generate: { roomId, image: base64 PNG, fresh? } → 202 { jobId, stopCode }.
// Checks the request, takes the room's lock and starts a job, then answers at once. The work runs
// on after the answer: the brief, then (when the server has an image key) the picture. How it
// went is written into the room's Yjs document (roomJobs.ts), so everyone in the room sees it,
// not only the person who clicked. Problems with the request itself (bad sketch, room not open,
// room busy or cooling down) are still answered to the person who sent it.
//
// POST /api/generate/stop: { stopCode } → 204, or 404 when no running job has that code (it ended
// already, or the code is wrong; the same answer, so it can't be used to probe for jobs).
export function createGenerateRoute({
  locks,
  jobs,
  describeSketch,
  makePicture,
  latestPictureId,
  cache = new Map(),
  isRoomOpen,
  limits = DEFAULT_JOB_LIMITS,
  traceJob = (_job, work) => work(),
  roomSpend,
  clientIp,
  ipLimit = IP_LIMIT,
  botCheck,
  telemetry = NO_TELEMETRY,
  shutdown,
}: {
  locks: RoomLocks;
  jobs: RoomJobs;
  // The vision step. Without one (no API key), Generate answers 503 and the canvas still works.
  describeSketch?: DescribeSketch;
  // Without an image key the server stops after the brief.
  makePicture?: MakePicture;
  // The id of the picture a room shows now (roomImages.ts). Without it nothing is cached (and
  // without makePicture there is no picture to cache).
  latestPictureId?: (roomId: string) => string | null;
  // The result cache (resultCache.ts). Tests pass their own to look inside.
  cache?: ResultCache;
  // Whether someone has the room open (sync.ts). Nothing is paid for a room nobody is in.
  isRoomOpen: (roomId: string) => boolean;
  // Tests use small values; the server uses the defaults above.
  limits?: JobLimits;
  // Runs a job's work as one trace (tracing.ts). Without it, the work just runs.
  traceJob?: TraceJob;
  // What the room has spent today and its daily budget, for the cost meter. Without it, jobs end
  // with no meter.
  roomSpend?: RoomSpend;
  // The request's client address (clientIp.ts). Without it there is no per-address limit.
  clientIp?: (c: Context) => string;
  ipLimit?: typeof IP_LIMIT;
  // Turnstile (botCheck.ts): every Generate must carry a token it accepts. Without it, no check.
  botCheck?: BotCheck;
  // Counts refused requests and how jobs end, for /metrics (telemetry.ts).
  telemetry?: Telemetry;
  // Fires when the server is stopping (a deploy, a restart): every running job is stopped, so its
  // cut-off paid call logs its estimate (paidCall) and today's total survives the restart; new
  // requests are refused.
  shutdown?: AbortSignal;
}) {
  let running = 0;
  // Running jobs by stop code. A job is in here from its start until it ends, however it ends.
  const stops = new Map<string, AbortController>();
  shutdown?.addEventListener('abort', () => {
    for (const controller of stops.values()) controller.abort(new JobStoppedError());
  }, { once: true });
  // Rooms whose last job ended less than roomCooldownMs ago. Each entry removes itself.
  const cooling = new Set<string>();
  // Start times of the accepted requests per address, within the last day.
  const byIp = new Map<string, number[]>();
  let swept = 0;
  // Which limit this address has reached ('hour' or 'day'), or null if it may start another job.
  // Old entries are dropped as it goes.
  function ipLimitReached(ip: string, now: number): 'hour' | 'day' | null {
    if (byIp.size > ipLimit.maxAddresses && now - swept >= 60_000) {
      swept = now;
      for (const [key, times] of byIp) if (times.every((t) => now - t >= DAY_MS)) byIp.delete(key);
    }
    if (byIp.size > ipLimit.maxAddresses) {
      for (const [key, times] of byIp) {
        if (byIp.size <= ipLimit.maxAddresses) break;
        if (times.length < ipLimit.maxPerDay) byIp.delete(key);
      }
    }
    const today = (byIp.get(ip) ?? []).filter((t) => now - t < DAY_MS);
    if (today.length === 0) byIp.delete(ip);
    else byIp.set(ip, today);
    if (today.length >= ipLimit.maxPerDay) return 'day';
    return today.filter((t) => now - t < ipLimit.windowMs).length >= ipLimit.max ? 'hour' : null;
  }

  function coolDown(roomId: string): void {
    if (limits.roomCooldownMs <= 0) return;
    cooling.add(roomId);
    // unref: a pending cooldown must not keep the process alive at shutdown.
    setTimeout(() => cooling.delete(roomId), limits.roomCooldownMs).unref();
  }

  // The work of one job. Never rejects: every way it can end is written into the job, and the
  // room's lock (and its place among the running jobs) is given back however it ends.
  // `stop` is the job's Stop: when it fires, the job ends at once as 'stopped' and the room is
  // free; the same signal cuts off its paid calls (paidCall) and drops a late picture (picture.ts).
  async function run(
    describe: DescribeSketch,
    job: JobInput,
    stop: { code: string; signal: AbortSignal },
    release: () => void,
  ): Promise<void> {
    let outcome: JobOutcome;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Every paid call of this job adds to it (jobCost.ts); read when the job ends, however it ends.
    const cost = emptyJobCost();
    let cacheHit = false;
    try {
      try {
        // Looked up when the job starts, so the trace can say whether it was a cache hit. Inside
        // the try: if it throws, the job fails and the room is still freed.
        const hit = findHit(job);
        cacheHit = hit !== undefined;
        const deadline = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new JobTimeoutError()), limits.jobTimeoutMs);
        });
        // Listens before the work starts, so on Stop this rejects before the work's own
        // (cut-off) calls do.
        const stopped = new Promise<never>((_resolve, reject) => {
          stop.signal.addEventListener('abort', () => reject(new JobStoppedError()), { once: true });
        });
        // After the deadline the work may still finish (its paid calls end at their own timeouts),
        // and a picture that arrives that late is still shared; the job already says it failed,
        // and the room is free again. Promise.race also handles a late rejection.
        // The deadline and Stop, as the outcome they end the job with (classified once).
        let cut = false;
        const cutOff = Promise.race([deadline, stopped]).catch((error: unknown) => {
          cut = true;
          return outcomeOf(error);
        });
        // They are raced inside the trace too, so the job's run ends when the job does and records
        // how (timeout, stopped), not what the cut-off work did later. A call that fails because
        // Stop cut it off is 'stopped' too, whichever of the two arrives first (so is a real error
        // in the same moment: the player asked to stop). A failure after the job was cut off isn't
        // classified (or logged) again: the job already ended.
        const work = (): Promise<JobOutcome> =>
          Promise.race([
            hit
              ? Promise.resolve<JobOutcome>({ status: 'done', brief: hit.brief, picture: true })
              : makeOutcome(describe, job, stop.signal).catch((error: unknown) =>
                  cut ? cutOff : stop.signal.aborted ? { status: 'stopped' as const } : outcomeOf(error),
                ),
            cutOff,
          ]);
        outcome = await Promise.race([measureJobCost(cost, () => traceJob({ roomId: job.roomId, jobId: job.id, cacheHit }, work)), cutOff]);
      } catch (error) {
        outcome = outcomeOf(error);
      } finally {
        clearTimeout(timer);
      }
      // On Stop the job's race ends on the `stopped` promise while the cut-off paid call is still
      // unwinding through paidCall (microtasks only, up to logging its estimate). Waiting one turn
      // of the event loop lets that finish, so the meter includes it every time.
      if (outcome.status === 'stopped') await new Promise((resolve) => setImmediate(resolve));
      jobs.finish(job.roomId, job.id, outcome, meterFor(job.roomId, cost, cacheHit));
      telemetry.event('job', jobLabel(outcome), job.roomId);
      if (outcome.status === 'done' && outcome.picture && !cacheHit) telemetry.event('picture_made');
    } catch (error) {
      console.error(`generate: could not record the job (${nameOf(error)})`);
      // Once more with a plain failure, so the room's job doesn't say "running" (and grey out
      // Generate for everyone) until the next job.
      telemetry.event('job', 'unknown', job.roomId);
      try {
        jobs.finish(job.roomId, job.id, failed('unknown', FALLBACK_FAILURE));
      } catch {
        // Nothing more to try; the lock is still given back below.
      }
    } finally {
      stops.delete(stop.code);
      running -= 1;
      coolDown(job.roomId);
      release();
    }
  }

  // The cost meter for a job that just ended. A paid call still running then (after the deadline)
  // isn't in it; the cost log and the room's total still count it.
  function meterFor(roomId: string, cost: JobCost, cacheHit: boolean): JobMeter | undefined {
    if (!roomSpend) return undefined;
    const room = roomSpend(roomId);
    return {
      usd: roundUsd(cost.usd),
      estimated: cost.estimated,
      inputTokens: cost.inputTokens,
      outputTokens: cost.outputTokens,
      cacheHit,
      roomSpentUsd: roundUsd(room.spentUsd),
      roomBudgetUsd: room.budgetUsd,
    };
  }

  async function makeOutcome(describe: DescribeSketch, { roomId, image, key }: JobInput, signal: AbortSignal): Promise<JobOutcome> {
    const outcome = await describe({ roomId, image, signal });
    if (!outcome.ok) {
      // Which check failed, in our own words (describeSketch.ts), so `fly logs` says why.
      console.warn(`generate: no brief (${outcome.reason}, ${outcome.detail}) room=${roomId}`);
      return { ...OUTCOME_FAILURES[outcome.reason] };
    }
    if (!makePicture) return { status: 'done', brief: outcome.brief, picture: false };
    const { id, url } = await makePicture({ roomId, brief: outcome.brief, area: areaOf(image), signal });
    // Only a picture that was made and shared goes in: a failed or stopped picture threw above.
    // A picture that arrives after the job's deadline is shared (see run) and cached too: it was
    // paid for, so trying again gets it for free.
    if (latestPictureId) cache.set(key, { brief: outcome.brief, picture: { id, url } });
    return { status: 'done', brief: outcome.brief, picture: true };
  }

  // A cache hit: this room already made a picture from this exact sketch, with the same prompts and
  // settings, and that picture is still the one the room shows. Then there is nothing to make or
  // share: the job ends done at once, free. If the room has shown another picture since, it is a
  // miss and a new picture is made (sharing the old one again would add a record for free, so a
  // script could grow the room's picture log without limit).
  function findHit({ roomId, key, fresh }: JobInput): CachedResult | undefined {
    if (fresh || !latestPictureId) return undefined;
    const cached = cache.get(key);
    return cached && latestPictureId(roomId) === cached.picture.id ? cached : undefined;
  }

  // A refused request: counted by reason (telemetry.ts), then answered.
  function refuse(c: Context, reason: string, status: 400 | 403 | 409 | 413 | 429 | 503, error: string, roomId?: string) {
    telemetry.event('generate_refused', reason, roomId);
    return c.json({ error }, status);
  }

  return new Hono().post(
    '/',
    // Refuses oversized bodies before reading them into memory (413 Payload Too Large).
    bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => refuse(c, 'too-large', 413, tooLarge.error) }),
    async (c) => {
      if (!describeSketch) return refuse(c, 'not-set-up', 503, 'Generate is not set up on this server.');
      const body: unknown = await c.req.json().catch(() => null);
      const parsed = GenerateRequest.safeParse(body);
      if (!parsed.success) return refuse(c, 'bad-request', 400, 'Invalid request.');

      const bytes = decodeBase64(parsed.data.image);
      const png = bytes && readPngInfo(bytes);
      if (!png) return refuse(c, 'not-png', 400, 'The sketch must be a PNG image.');
      if (png.bytes > MAX_SKETCH_BYTES || png.width > MAX_SKETCH_SIDE || png.height > MAX_SKETCH_SIDE) {
        return refuse(c, 'too-large', 413, tooLarge.error);
      }

      const { roomId } = parsed.data;
      // The bot check comes first: it waits for Cloudflare, and every limit below must be checked
      // (and counted) with no wait in between, or parallel requests could all slip past them.
      if (botCheck && !(await botCheck.verify(parsed.data.turnstile ?? '', 'generate', clientIp?.(c)))) {
        return refuse(c, 'bot-check', 403, 'Could not confirm you are human. Try again.', roomId);
      }
      if (shutdown?.aborted) return refuse(c, 'shutting-down', 503, 'The server is restarting. Try again in a minute.', roomId);
      if (running >= limits.maxRunningJobs) return refuse(c, 'server-busy', 503, 'The server is busy. Try again in a minute.', roomId);
      // Generate is for a room someone is drawing in. A made-up room id would otherwise buy
      // pictures nobody sees (and dodge the per-room cap by inventing rooms).
      if (!isRoomOpen(roomId)) return refuse(c, 'room-not-open', 409, 'Open the room before generating.');

      // Checked before the lock, so a refused request takes nothing.
      if (cooling.has(roomId)) return refuse(c, 'cooling-down', 429, 'Wait a few seconds before generating again.', roomId);
      const ip = clientIp?.(c);
      const now = Date.now();
      const reached = ip !== undefined ? ipLimitReached(ip, now) : null;
      if (reached === 'hour') return refuse(c, 'address-limit', 429, 'You have made a lot of pictures. Try again in an hour.', roomId);
      if (reached === 'day') return refuse(c, 'address-daily-limit', 429, "You have made today's pictures. Try again tomorrow.", roomId);

      // One generation at a time per room. Taken only for a valid request, and given back when
      // the job ends (run's finally), not when this answer goes out.
      const release = locks.tryAcquire(roomId);
      if (!release) return refuse(c, 'room-busy', 409, 'A picture is already being generated in this room.', roomId);
      let jobId: string;
      try {
        jobId = jobs.start(roomId);
      } catch (error) {
        release();
        throw error; // app.onError: a fixed 500, the error's name in the log
      }
      running += 1;
      if (ip !== undefined) byIp.set(ip, [...(byIp.get(ip) ?? []), now]);
      const stopCode = randomBytes(16).toString('base64url');
      const controller = new AbortController();
      stops.set(stopCode, controller);
      // Not awaited: the answer goes out now. run never rejects; the catch is a last guard, because
      // an unhandled rejection would stop the whole server.
      const image = { base64: parsed.data.image, width: png.width, height: png.height };
      const key = resultKey({ roomId, sketch: bytes, mode: 'generate', tier: DEV_IMAGE_TIER });
      const job = { roomId, id: jobId, image, key, fresh: parsed.data.fresh === true };
      run(describeSketch, job, { code: stopCode, signal: controller.signal }, release).catch(() => {});
      return c.json({ jobId, stopCode }, 202);
    },
  ).post(
    '/stop',
    bodyLimit({ maxSize: 1_000, onError: (c) => c.json(tooLarge, 413) }),
    async (c) => {
      const parsed = StopRequest.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: 'Invalid request.' }, 400);
      const controller = stops.get(parsed.data.stopCode);
      if (!controller) return c.json({ error: 'Nothing to stop.' }, 404);
      // A code works once: the job can take a moment to end (see run), and a second Stop is 404.
      stops.delete(parsed.data.stopCode);
      controller.abort(new JobStoppedError());
      return c.body(null, 204);
    },
  );
}
