import { appendFile, readFile } from 'node:fs/promises';
import { z } from 'zod';
import { createLedger, type BudgetLimits } from './budget';

// One line in cost-log.jsonl per paid call. The cost meter, the eval and the budget rebuild at
// startup all read this log.
export type CostEntry = {
  ts: string;
  kind: 'vision' | 'image';
  model: string;
  roomId: string;
  inputTokens?: number;
  outputTokens?: number;
  usd: number;
  latencyMs: number;
  cacheHit: boolean;
  // false = the call failed. Its `usd` is then the reserved estimate: a call that timed out on our
  // side may still have finished and been billed on the provider's side.
  ok: boolean;
};

// What a paid call returns to the wrapper: its result, plus what it cost (worked out from the
// provider's usage numbers).
export type Paid<T> = { value: T; usd: number; inputTokens?: number; outputTokens?: number };

export type PaidCallInfo = {
  roomId: string;
  kind: CostEntry['kind'];
  model: string;
  // An upper bound for the cost, held before the call starts. For an image: its fixed price.
  // For a text call: the price of the input plus `max_tokens` of output.
  estimateUsd: number;
  // How long the call may take. The wrapper owns the timeout, so no call can hang forever and
  // keep its reservation and the room's lock held.
  timeoutMs: number;
  // Stops the call early (the player clicked Stop). Already stopped: nothing is reserved or called.
  // Stopped mid-call: the request is cut off, but the provider may still bill it, so the estimate
  // counts, like a timeout.
  signal?: AbortSignal;
};

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// Thrown by a call that failed in a way the provider does not bill: it refused the request
// itself (a 4xx such as a bad request, a bad key or a rate limit) or was overloaded. paidCall then
// counts $0 instead of the estimate, so repeated rejections don't drain a room's budget.
// Anything uncertain (a timeout, a dropped connection, a 500) must NOT use this.
export class NotBilledError extends Error {
  // The provider's short error code, e.g. 'insufficient_quota' vs 'rate_limit_exceeded' (both
  // HTTP 429). Kept only if it looks like an identifier, so it is safe to log: never request
  // content, never a message.
  readonly code: string | null;

  constructor(readonly status: number, options?: { cause?: unknown; code?: unknown }) {
    super(`The provider rejected the call (HTTP ${status}); it was not billed.`, options);
    this.name = 'NotBilledError';
    this.code = typeof options?.code === 'string' && /^[a-z0-9_.-]{1,64}$/.test(options.code) ? options.code : null;
  }
}

export class PaidCallTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`The call took longer than ${timeoutMs} ms.`);
    this.name = 'PaidCallTimeoutError';
  }
}

// Runs `call` with an abort signal that fires after `timeoutMs`, or when `stop` fires. Stops
// waiting at that moment even if the call ignores its signal, and throws the reason (the timeout,
// or whatever `stop` was aborted with).
async function withTimeout<T>(timeoutMs: number, call: (signal: AbortSignal) => Promise<T>, stop?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const timeout = new PaidCallTimeoutError(timeoutMs);
  const ended = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => {
        const reason: unknown = controller.signal.reason;
        reject(reason instanceof Error ? reason : new Error('The call was stopped.'));
      },
      { once: true },
    );
  });
  const onStop = () => controller.abort(stop?.reason);
  stop?.addEventListener('abort', onStop, { once: true });
  const timer = setTimeout(() => controller.abort(timeout), timeoutMs);
  // `async` so a call that throws before returning a promise is caught like any other failure.
  const pending = (async () => call(controller.signal))();
  // After a timeout nobody waits for `pending`; a late rejection must not crash the process.
  pending.catch(() => {});
  try {
    return await Promise.race([pending, ended]);
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener('abort', onStop);
  }
}

export type CostTrackerOptions = {
  limits: BudgetLimits;
  logPath: string;
  now?: () => Date;
  // Also told about every logged call (tracing puts it on the call's run). Must not throw; if it
  // does, the call's result still counts.
  onEntry?: (entry: CostEntry) => void;
};

// A log line as read back at startup. Only what the budget needs; lines that don't fit are skipped.
const LoggedSpend = z.object({
  ts: z.string(),
  usd: z.number().nonnegative(),
  roomId: z.string().optional(), // lines written before chunk 2 have none
});

export function createCostTracker({ limits, logPath, now = () => new Date(), onEntry }: CostTrackerOptions) {
  const ledger = createLedger(limits, now);

  // A failed log write must not throw away a result we already paid for. The in-memory budget
  // is still right; only a restart would miss this call, so say so loudly.
  async function log(entry: CostEntry): Promise<void> {
    try {
      onEntry?.(entry);
    } catch {
      console.error('cost: onEntry failed');
    }
    try {
      await appendFile(logPath, `${JSON.stringify(entry)}\n`);
    } catch (error) {
      console.error('Could not write to the cost log; a restart will undercount today.', error);
    }
  }

  // The one way to make a paid call (CLAUDE.md rule 3): check and hold the budget, make the call
  // (passing it an abort signal for the timeout), then count and log what it really cost.
  async function paidCall<T>(info: PaidCallInfo, call: (signal: AbortSignal) => Promise<Paid<T>>): Promise<T> {
    // Above 2^31-1 ms (about 24.8 days) Node's setTimeout fires after 1 ms instead.
    if (!Number.isFinite(info.timeoutMs) || info.timeoutMs <= 0 || info.timeoutMs > MAX_TIMEOUT_MS) {
      throw new RangeError(`Not a valid timeout: ${info.timeoutMs}`);
    }
    // Stopped before it started: nothing reserved, nothing logged.
    info.signal?.throwIfAborted();
    // Before any await: throws BudgetExceededError and nothing is spent.
    const reservation = ledger.reserve(info.roomId, info.estimateUsd);
    const started = performance.now();
    const entry = (usd: number, ok: boolean, paid?: Paid<T>): CostEntry => ({
      ts: now().toISOString(),
      kind: info.kind,
      model: info.model,
      roomId: info.roomId,
      inputTokens: paid?.inputTokens,
      outputTokens: paid?.outputTokens,
      usd,
      latencyMs: Math.round(performance.now() - started),
      cacheHit: false,
      ok,
    });

    let paid: Paid<T>;
    try {
      paid = await withTimeout(info.timeoutMs, call, info.signal);
    } catch (error) {
      // Includes a timeout and a stop. Keep the estimate as spent (better to overcount by a cent than to
      // undercount), unless the call says the provider certainly didn't bill it.
      const billed = error instanceof NotBilledError ? 0 : info.estimateUsd;
      ledger.settle(reservation, billed);
      await log(entry(billed, false));
      throw error;
    }

    let usd = paid.usd;
    if (!Number.isFinite(usd) || usd < 0) {
      // A bug in working out the price, not the provider's fault. Count the estimate rather than
      // lose a result we already paid for.
      console.error(`Invalid cost ${usd} for a ${info.kind} call; counting the estimate instead.`);
      usd = info.estimateUsd;
    }
    // Compared in whole micro-dollars, as the ledger counts, so float noise can't trigger it.
    if (Math.round(usd * 1_000_000) > Math.round(info.estimateUsd * 1_000_000)) {
      // Counted anyway (it's spent), but the cap could be overshot by the difference: the
      // estimate for this kind of call is not a true upper bound and must be fixed.
      console.warn(`A ${info.kind} call cost $${usd} but only $${info.estimateUsd} was reserved.`);
    }
    ledger.settle(reservation, usd);
    await log(entry(usd, true, paid));
    return paid.value;
  }

  // Adds today's spending from the log, so a restart doesn't reset the caps to zero.
  // Run it once at startup, before the server takes requests. `counted` = today's lines added,
  // `skipped` = lines that could not be read.
  async function loadToday(): Promise<{ counted: number; skipped: number }> {
    let text: string;
    try {
      text = await readFile(logPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { counted: 0, skipped: 0 }; // no log yet
      throw error; // unreadable log: better not to start than to start with the caps at zero
    }
    // A crash mid-write leaves a last line with no newline. The next entry would be glued onto it,
    // and both would be lost as one unreadable line. End the torn line first.
    if (text !== '' && !text.endsWith('\n')) await appendFile(logPath, '\n');
    let counted = 0;
    let skipped = 0;
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      const parsed = LoggedSpend.safeParse(parseJson(line));
      const at = parsed.success ? new Date(parsed.data.ts) : null;
      if (!parsed.success || !at || Number.isNaN(at.getTime())) {
        skipped += 1;
        continue;
      }
      if (ledger.record(at, parsed.data.usd, parsed.data.roomId)) counted += 1; // today's lines only
    }
    return { counted, skipped };
  }

  return { paidCall, loadToday, spentUsd: (roomId?: string) => ledger.spentUsd(roomId) };
}

export type CostTracker = ReturnType<typeof createCostTracker>;

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null; // e.g. a line cut short when the server stopped mid-write
  }
}
