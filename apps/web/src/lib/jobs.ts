import { asRecord, capChars, cleanText, readBrief, type Brief } from './brief';

// The room's current (or last) generation, written into the shared document by the server
// (apps/server/src/roomJobs.ts, which the web app can't import; the names below match it). Every
// tab reads it, so everyone sees "generating", and everyone sees how it ended.
export const JOB_MAP = 'generation';
export const JOB_KEY = 'job';

// The cost meter the server adds when a job ends (roomJobs.ts JobMeter): what the job cost and
// what the room has spent today against its daily budget.
export type Meter = {
  usd: number;
  // A call was cut off (Stop, timeout) or failed and counted at its estimate: "up to", not exact.
  estimated: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheHit: boolean;
  roomSpentUsd: number;
  roomBudgetUsd: number;
};

// No `meter` when the server sent none (or it failed the checks in readMeter).
type Ended = { meter?: Meter };

// 'queued' is not used by the server yet; it is shown like 'running'.
export type Job =
  | { id: string; status: 'queued' | 'running' }
  // `brief` is null if it didn't survive the checks below; the picture still arrives on its own.
  | ({ id: string; status: 'done'; brief: Brief | null; picture: boolean } & Ended)
  | ({ id: string; status: 'failed'; error: string } & Ended)
  // The person who started it clicked Stop.
  | ({ id: string; status: 'stopped' } & Ended);

// Whether a job is still in progress (Generate stays off for everyone in the room).
export const isActive = (job: Job | null): boolean => job?.status === 'queued' || job?.status === 'running';

// The server guards this record (a peer's change is undone at once), but a hostile tab's write is
// still seen for a moment, and an older server could write anything. So: checked, cleaned and
// capped like any other text from the shared document, and anything unexpected reads as no job.
export function readJob(value: unknown): Job | null {
  const j = asRecord(value);
  if (j.kind !== 'job' || typeof j.id !== 'string' || j.id.length === 0 || j.id.length > 64) return null;
  const { id } = j;
  switch (j.status) {
    case 'queued':
    case 'running':
      return { id, status: j.status };
    case 'done':
      return { id, status: 'done', brief: readBrief(j.brief), picture: j.picture === true, ...meterOf(j.meter) };
    case 'failed': {
      // Same cap as an error from the HTTP reply (generateClient.ts).
      const error = cleanText(j.error);
      return { id, status: 'failed', error: error ? capChars(error, 200) : 'Generate failed.', ...meterOf(j.meter) };
    }
    case 'stopped':
      return { id, status: 'stopped', ...meterOf(j.meter) };
    default:
      return null;
  }
}

// Upper bounds a real meter never gets near; anything else (a peer's fake for a moment, a bug)
// shows no meter rather than a silly number.
const MAX_USD = 1_000;
const MAX_TOKENS = 100_000_000;
const amount = (value: unknown, max: number): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : null;

export function readMeter(value: unknown): Meter | null {
  const m = asRecord(value);
  const usd = amount(m.usd, MAX_USD);
  const inputTokens = amount(m.inputTokens, MAX_TOKENS);
  const outputTokens = amount(m.outputTokens, MAX_TOKENS);
  const roomSpentUsd = amount(m.roomSpentUsd, MAX_USD);
  const roomBudgetUsd = amount(m.roomBudgetUsd, MAX_USD);
  if (usd === null || inputTokens === null || outputTokens === null || roomSpentUsd === null || roomBudgetUsd === null) return null;
  return { usd, estimated: m.estimated === true, inputTokens, outputTokens, cacheHit: m.cacheHit === true, roomSpentUsd, roomBudgetUsd };
}

function meterOf(value: unknown): Ended {
  const meter = readMeter(value);
  return meter ? { meter } : {};
}

// The meter of a job that has ended (a running job has none yet).
export const jobMeter = (job: Job | null): Meter | undefined => (job && 'meter' in job ? job.meter : undefined);

// What the meter shows everyone in the room: how much of the room's daily budget is used, as a
// whole percentage (0-100) for the bar. No dollars or tokens on screen (Karlo, Dec 5); the job's
// cost stays in the data, the cost log and LangSmith.
export function budgetUsedPercent(meter: Meter): number {
  const used = meter.roomBudgetUsd > 0 ? (meter.roomSpentUsd / meter.roomBudgetUsd) * 100 : 100;
  return Math.min(100, Math.round(used));
}

// How many job ids a tab remembers having seen run. A hostile peer can flash a fake "running" job
// with a new id many times a second before the server undoes it; without a cap every tab would
// keep all those ids for as long as it stays in the room.
export const SEEN_JOBS_MAX = 50;

// Remembers that this tab saw a job run (or started it), forgetting the oldest past the cap.
export function rememberJob(seen: Set<string>, id: string): void {
  seen.delete(id); // re-adding moves it to the newest end
  seen.add(id);
  for (const old of seen) {
    if (seen.size <= SEEN_JOBS_MAX) break;
    seen.delete(old);
  }
}

// What the room's job says above the picture. A finished picture needs no words; how a job ended is
// shown only to tabs that saw it run (`seen`), so someone joining later isn't greeted by an old error.
// React shows it as text, never as HTML.
export function jobText(job: Job | null, seen: Pick<ReadonlySet<string>, 'has'>): string {
  if (!job) return '';
  if (isActive(job)) return 'Generating...';
  if (!seen.has(job.id)) return '';
  if (job.status === 'failed') return job.error;
  if (job.status === 'stopped') return 'Stopped.';
  if (job.status !== 'done') return '';
  // No picture means the server has no image key and stopped after the brief.
  return job.picture ? '' : 'This server makes no pictures yet (no image key).';
}
