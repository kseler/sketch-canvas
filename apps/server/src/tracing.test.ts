import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RunTree } from 'langsmith';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCostTracker, NotBilledError, type CostEntry } from './cost';
import { costMetadata, createTracing, jobEnding, NO_TRACING, readTracingConfig, redactImages, type TracingConfig } from './tracing';

// No test here touches the network: tracing either is off, or uses a Client whose fetch is a fake
// that records what would have been sent.

type Sent = { url: string; body: FormData | null };
type SentRun = Record<string, unknown> & { inputs?: Record<string, unknown>; outputs?: Record<string, unknown>; extra?: { metadata?: Record<string, unknown> } };

const API_KEY = 'lsv2-test-key-not-real';
const CONFIG: TracingConfig = { apiKey: API_KEY, endpoint: 'https://langsmith.test', destination: { project: 'test' }, traceImages: false };
const SKETCH = { base64: 'A'.repeat(84_000), width: 800, height: 600 };

let dir: string;
let logPath: string;
let logs: string[];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'tracing-test-'));
  logPath = path.join(dir, 'cost-log.jsonl');
  logs = [];
  const keep = (...args: unknown[]) => void logs.push(args.map(String).join(' '));
  vi.spyOn(console, 'error').mockImplementation(keep);
  vi.spyOn(console, 'warn').mockImplementation(keep);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

// A fake fetch for the LangSmith client: records what would have been sent and answers with
// `respond` instead of the network.
function fakeLangSmith(respond: () => Promise<Response> = async () => Response.json({})) {
  const sent: Sent[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    // The SDK sends a stream, which Request only takes with duplex: 'half' (not yet in the DOM types).
    const request = init?.body ? new Request(url, { method: 'POST', body: init.body, headers: init.headers, duplex: 'half' } as RequestInit) : null;
    sent.push({ url, body: request ? await request.formData() : null });
    return respond();
  };
  return { fetch, sent };
}

// The runs in the multipart bodies, by id, with their inputs/outputs/extra/error parts merged in.
async function sentRuns(sent: Sent[]): Promise<SentRun[]> {
  const runs = new Map<string, SentRun>();
  for (const { body } of sent) {
    if (!body) continue;
    for (const [name, value] of body.entries()) {
      const [, id, part] = /^(?:post|patch)\.([^.]+)(?:\.(\w+))?$/.exec(name) ?? [];
      if (!id) continue;
      const json: unknown = JSON.parse(typeof value === 'string' ? value : await value.text());
      const run = runs.get(id) ?? {};
      runs.set(id, part ? { ...run, [part]: json } : { ...run, ...(json as SentRun) });
    }
  }
  return [...runs.values()];
}

const byName = (runs: SentRun[], name: string) => runs.find((run) => run.name === name);

// A job like the real one: moderation (free), the vision call and the image call (both through
// paidCall, which logs to cost-log.jsonl and tells tracing).
function pipeline(tracing: ReturnType<typeof createTracing>) {
  const costs = createCostTracker({ limits: { dailyUsd: 1, roomDailyUsd: 1 }, logPath, onEntry: tracing.recordCost });
  const moderation = tracing.step('moderation', { runType: 'tool', provider: 'openai', model: 'mod' }, async (_text: string) => {});
  const describe = tracing.step('describe_sketch', { runType: 'llm', provider: 'anthropic', model: 'vision-model' }, (request: { roomId: string; image: typeof SKETCH }) =>
    costs.paidCall({ roomId: request.roomId, kind: 'vision', model: 'vision-model', estimateUsd: 0.01, timeoutMs: 1000 }, async () => ({
      value: { ok: true, brief: { subject: 'a cat' } },
      usd: 0.004,
      inputTokens: 1200,
      outputTokens: 150,
    })),
  );
  const image = tracing.step('generate_image', { runType: 'llm', provider: 'openai', model: 'image-model' }, (request: { roomId: string; prompt: string }) =>
    costs.paidCall({ roomId: request.roomId, kind: 'image', model: 'image-model', estimateUsd: 0.05, timeoutMs: 1000 }, async () => ({
      value: { png: new Uint8Array(2048), width: 1024, height: 768 },
      usd: 0.017,
      inputTokens: 40,
      outputTokens: 1000,
    })),
  );
  return (roomId: string) =>
    tracing.job({ roomId, jobId: 'job-1', cacheHit: false }, async () => {
      const brief = await describe({ roomId, image: SKETCH });
      await moderation('a cat, pencil style');
      const picture = await image({ roomId, prompt: 'a cat, pencil style' });
      return { status: 'done', brief, width: picture.width };
    });
}

async function readLog(): Promise<CostEntry[]> {
  const text = await readFile(logPath, 'utf8');
  return text.trim().split('\n').map((line) => JSON.parse(line) as CostEntry);
}

describe('readTracingConfig', () => {
  it('is off unless LANGSMITH_TRACING is "true" and there is a key', () => {
    expect(readTracingConfig({})).toBeNull();
    expect(readTracingConfig({ LANGSMITH_TRACING: 'true' })).toBeNull();
    expect(readTracingConfig({ LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: '  ' })).toBeNull();
    expect(readTracingConfig({ LANGSMITH_TRACING: 'false', LANGSMITH_API_KEY: 'k' })).toBeNull();
    expect(readTracingConfig({ LANGSMITH_TRACING: '1', LANGSMITH_API_KEY: 'k' })).toBeNull();
  });

  it('sends to the agent when both agent variables are set, else to the project', () => {
    const base = { LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: 'k', LANGSMITH_ENDPOINT: 'https://eu.api.smith.langchain.com' };
    expect(readTracingConfig(base)?.destination).toEqual({ project: 'sketch-canvas' });
    expect(readTracingConfig({ ...base, LANGSMITH_PROJECT: 'mine' })?.destination).toEqual({ project: 'mine' });
    expect(readTracingConfig({ ...base, LANGSMITH_AGENT_ID: 'sketch-canvas-agent' })?.destination).toEqual({ project: 'sketch-canvas' });
    expect(
      readTracingConfig({ ...base, LANGSMITH_AGENT_ID: 'sketch-canvas-agent', LANGSMITH_AGENT_ENVIRONMENT: 'local', LANGSMITH_PROJECT: 'mine' })?.destination,
    ).toEqual({ agent: { id: 'sketch-canvas-agent', environment: 'local' } });
  });

  it('reads the endpoint and keeps images off unless LANGSMITH_TRACE_IMAGES is "true"', () => {
    const base = { LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: 'k', LANGSMITH_ENDPOINT: 'https://eu.api.smith.langchain.com' };
    expect(readTracingConfig(base)).toMatchObject({ endpoint: 'https://eu.api.smith.langchain.com', traceImages: false });
    expect(readTracingConfig({ ...base, LANGSMITH_TRACE_IMAGES: 'true' })).toMatchObject({ traceImages: true });
  });

  it('stops startup when tracing is on without an https endpoint, rather than let the SDK pick one', () => {
    const base = { LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: 'k' };
    expect(() => readTracingConfig(base)).toThrow(/LANGSMITH_ENDPOINT/);
    expect(() => readTracingConfig({ ...base, LANGSMITH_ENDPOINT: 'http://eu.api.smith.langchain.com' })).toThrow(/LANGSMITH_ENDPOINT/);
    expect(() => readTracingConfig({ ...base, LANGSMITH_ENDPOINT: 'eu.api.smith.langchain.com' })).toThrow(/LANGSMITH_ENDPOINT/);
  });
});

describe('NO_TRACING', () => {
  it('runs the work and hands back the step functions unchanged', async () => {
    const fn = async (x: number) => x * 2;
    expect(NO_TRACING.step('s', { runType: 'tool', provider: 'p', model: 'm' }, fn)).toBe(fn);
    await expect(NO_TRACING.job({ roomId: 'r', jobId: 'j', cacheHit: false }, async () => 'done')).resolves.toBe('done');
    expect(() => NO_TRACING.recordCost({} as CostEntry)).not.toThrow();
    await expect(NO_TRACING.flush()).resolves.toBeUndefined();
  });
});

describe('redactImages', () => {
  it('replaces a sketch and a picture with a short description', () => {
    expect(redactImages({ roomId: 'r', image: SKETCH }, false)).toEqual({ roomId: 'r', image: { base64: 'image/png, 62 KB, 800x600', width: 800, height: 600 } });
    expect(redactImages({ png: new Uint8Array(2048), width: 1024, height: 768 }, false)).toEqual({ png: 'image/png, 2 KB, 1024x768', width: 1024, height: 768 });
    expect(redactImages({ args: [new Uint8Array(10)] }, false)).toEqual({ args: ['image/png, 1 KB'] });
    expect(redactImages({ prompt: 'a cat', n: 1, ok: null }, false)).toEqual({ prompt: 'a cat', n: 1, ok: null });
    expect(redactImages({ url: 'data:image/png;base64,AAAA', bytes: Buffer.from([1, 2]) }, false)).toEqual({ url: 'image (data: URL)', bytes: 'image/png, 1 KB' });
  });

  it('sends images as data: URLs when LANGSMITH_TRACE_IMAGES is on', () => {
    expect(redactImages({ image: { base64: 'iVBOR', width: 1, height: 1 } }, true)).toEqual({ image: { base64: 'data:image/png;base64,iVBOR', width: 1, height: 1 } });
    expect(redactImages({ png: new Uint8Array([1, 2, 3]) }, true)).toEqual({ png: 'data:image/png;base64,AQID' });
  });
});

describe('createTracing', () => {
  it('sends one trace per job: the job, then a child run per step', async () => {
    const { fetch, sent } = fakeLangSmith();
    const tracing = createTracing(CONFIG, { fetch, jobMetadata: { mode: 'generate', imageTier: 'low' } });
    await expect(pipeline(tracing)('room-1')).resolves.toMatchObject({ status: 'done', width: 1024 });
    await tracing.flush();

    const runs = await sentRuns(sent);
    const job = byName(runs, 'generate job-1');
    expect(job).toMatchObject({ run_type: 'chain', session_name: 'test', inputs: { roomId: 'room-1', jobId: 'job-1' } });
    expect(job?.extra?.metadata).toMatchObject({ roomId: 'room-1', jobId: 'job-1', cacheHit: false, mode: 'generate', imageTier: 'low' });
    for (const name of ['moderation', 'describe_sketch', 'generate_image']) {
      expect(byName(runs, name)).toMatchObject({ parent_run_id: job?.id, trace_id: job?.id });
    }
    expect(byName(runs, 'moderation')?.inputs).toEqual({ input: 'a cat, pencil style' });
    expect(byName(runs, 'describe_sketch')?.outputs).toMatchObject({ ok: true, brief: { subject: 'a cat' } });
  });

  it('never sends the sketch or the picture, only a description of them', async () => {
    const { fetch, sent } = fakeLangSmith();
    const tracing = createTracing(CONFIG, { fetch });
    await pipeline(tracing)('room-1');
    await tracing.flush();
    const runs = await sentRuns(sent);
    expect(byName(runs, 'describe_sketch')?.inputs).toEqual({ roomId: 'room-1', image: { base64: 'image/png, 62 KB, 800x600', width: 800, height: 600 } });
    expect(byName(runs, 'generate_image')?.outputs).toMatchObject({ png: 'image/png, 2 KB, 1024x768' });
    expect(JSON.stringify(runs)).not.toContain('AAAA');
  });

  it('puts each paid call’s cost on its run, matching its cost-log.jsonl line', async () => {
    const { fetch, sent } = fakeLangSmith();
    const tracing = createTracing(CONFIG, { fetch });
    await pipeline(tracing)('room-1');
    await tracing.flush();
    const runs = await sentRuns(sent);
    const [vision, image] = await readLog();
    expect(byName(runs, 'describe_sketch')?.extra?.metadata).toMatchObject(costMetadata(vision!));
    expect(byName(runs, 'generate_image')?.extra?.metadata).toMatchObject(costMetadata(image!));
    expect(costMetadata(image!)).toMatchObject({
      usage_metadata: { input_tokens: 40, output_tokens: 1000, total_tokens: 1040, total_cost: 0.017 },
      cost: { usd: 0.017, inputTokens: 40, outputTokens: 1000, latencyMs: image!.latencyMs, model: 'image-model', ok: true },
    });
    expect(byName(runs, 'moderation')?.extra?.metadata).not.toHaveProperty('cost');
  });

  it('records a failed step by its error name only, and passes the error on unchanged', async () => {
    const { fetch, sent } = fakeLangSmith();
    const tracing = createTracing(CONFIG, { fetch });
    const error = new NotBilledError(429, { code: 'rate_limit_exceeded', cause: new Error('sketch=AAAA key=secret') });
    const step = tracing.step('describe_sketch', { runType: 'llm', provider: 'anthropic', model: 'm' }, async () => {
      throw error;
    });
    await expect(tracing.job({ roomId: 'r', jobId: 'j', cacheHit: false }, () => step(undefined))).rejects.toBe(error);
    await tracing.flush();
    const runs = await sentRuns(sent);
    expect(byName(runs, 'describe_sketch')?.error).toBe('NotBilledError (HTTP 429 rate_limit_exceeded)');
    expect(byName(runs, 'generate j')?.error).toBe('NotBilledError (HTTP 429 rate_limit_exceeded)');
    expect(JSON.stringify(runs)).not.toMatch(/secret|AAAA|provider rejected/);
  });

  it('marks a job that ended { status: "failed" } as a failed run, and still returns its outcome', async () => {
    const { fetch, sent } = fakeLangSmith();
    const tracing = createTracing(CONFIG, { fetch });
    const outcome = { status: 'failed', error: 'The AI declined to describe this sketch.' };
    await expect(tracing.job({ roomId: 'r', jobId: 'j', cacheHit: false }, async () => outcome)).resolves.toBe(outcome);
    await tracing.flush();
    expect(byName(await sentRuns(sent), 'generate j')?.error).toBe('The AI declined to describe this sketch.');
  });

  it('keeps LangSmith error answers (which can echo what was sent) out of the logs', async () => {
    const { fetch } = fakeLangSmith(async () => new Response('echo: a cat, pencil style', { status: 422 }));
    const tracing = createTracing(CONFIG, { fetch });
    await pipeline(tracing)('room-1');
    await tracing.flush(1000);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toContain('pencil style');
  });

  it('does not fail or slow a job when LangSmith fails or never answers', async () => {
    for (const respond of [() => Promise.reject(new TypeError('fetch failed')), async () => new Response('no', { status: 500 }), () => new Promise<Response>(() => {})]) {
      const { fetch } = fakeLangSmith(respond);
      const tracing = createTracing(CONFIG, { fetch });
      await expect(pipeline(tracing)('room-1')).resolves.toMatchObject({ status: 'done' });
      await tracing.flush(50); // gives up after 50 ms instead of hanging
    }
    expect(logs.join('\n')).not.toContain(API_KEY);
  });

  it('runs each step exactly once, with its own result or error, when the tracer itself throws', async () => {
    const { fetch } = fakeLangSmith();
    const tracing = createTracing(CONFIG, { fetch });
    const work = vi.fn(async (x: number) => x + 1);
    const broken = new Error('original');
    const failing = vi.fn(async () => {
      throw broken;
    });

    // Before the work starts: the step runs untraced.
    const createChild = vi.spyOn(RunTree.prototype, 'createChild').mockImplementation(() => {
      throw new Error('tracer broke');
    });
    await expect(tracing.job({ roomId: 'r', jobId: 'j', cacheHit: false }, () => tracing.step('s', { runType: 'tool', provider: 'p', model: 'm' }, work)(1))).resolves.toBe(2);
    expect(work).toHaveBeenCalledTimes(1);
    createChild.mockRestore();

    // After the work ended: its own result or error, not the tracer's.
    vi.spyOn(RunTree.prototype, 'end').mockRejectedValue(new Error('tracer broke'));
    await expect(tracing.step('s', { runType: 'tool', provider: 'p', model: 'm' }, work)(1)).resolves.toBe(2);
    await expect(tracing.step('s', { runType: 'tool', provider: 'p', model: 'm' }, failing)(undefined)).rejects.toBe(broken);
    expect(work).toHaveBeenCalledTimes(2);
    expect(failing).toHaveBeenCalledTimes(1);

    // A cost that can't be recorded is skipped.
    vi.spyOn(RunTree.prototype, 'metadata', 'set').mockImplementation(() => {
      throw new Error('tracer broke');
    });
    await expect(pipeline(tracing)('room-1')).resolves.toMatchObject({ status: 'done' });
  });

  it('refuses an agent environment LangSmith does not know', () => {
    expect(() => createTracing({ ...CONFIG, destination: { agent: { id: 'a', environment: 'prod' } } })).toThrow();
  });
});

describe('jobEnding', () => {
  it.each([
    ['done', { outcome: 'done' }],
    ['stopped', { outcome: 'stopped' }],
    ['failed', { outcome: 'failed' }],
  ])('gives the outcome for a %s job', (status, expected) => {
    expect(jobEnding({ status })).toEqual(expected);
  });

  it('adds the reason of a failed job', () => {
    expect(jobEnding({ status: 'failed', error: 'x', reason: 'budget-room' })).toEqual({ outcome: 'failed', reason: 'budget-room' });
  });

  it.each([
    ['uppercase', 'Budget-Room'],
    ['a space', 'a b'],
    ['an empty string', ''],
    ['over 40 characters', 'a'.repeat(41)],
    ['a number', 7],
    ['an object', { a: 1 }],
    ['null', null],
    ['text with a line break', 'x\nsecret'],
  ])('leaves out a reason that is %s', (_label, reason) => {
    expect(jobEnding({ status: 'failed', reason })).toEqual({ outcome: 'failed' });
  });

  it('keeps a reason of exactly 40 characters', () => {
    expect(jobEnding({ status: 'failed', reason: 'a'.repeat(40) })).toEqual({ outcome: 'failed', reason: 'a'.repeat(40) });
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'done'],
    ['a number', 1],
    ['an empty object', {}],
    ['an unknown status', { status: 'running' }],
    ['a status of the wrong type', { status: 1 }],
  ])('gives nothing for %s', (_label, value) => {
    expect(jobEnding(value)).toBeNull();
  });
});

describe('createTracing job endings', () => {
  const info = { roomId: 'r', jobId: 'j', cacheHit: false };

  it.each([
    ['a failure with its reason', { status: 'failed', error: 'The AI took too long. Try again.', reason: 'ai-timeout' }, { outcome: 'failed', reason: 'ai-timeout' }],
    ['a stopped job', { status: 'stopped' }, { outcome: 'stopped' }],
    ['a done job', { status: 'done', brief: {}, picture: true }, { outcome: 'done' }],
  ])('puts how the job ended on its run: %s', async (_label, outcome, expected) => {
    const { fetch, sent } = fakeLangSmith();
    const tracing = createTracing(CONFIG, { fetch, jobMetadata: { mode: 'generate' } });
    await expect(tracing.job(info, async () => outcome)).resolves.toBe(outcome);
    await tracing.flush();
    const metadata = byName(await sentRuns(sent), 'generate j')?.extra?.metadata;
    expect(metadata).toMatchObject({ roomId: 'r', jobId: 'j', mode: 'generate', ...expected });
    if (!('reason' in expected)) expect(metadata).not.toHaveProperty('reason');
  });

  it('adds nothing for a result that is not a job outcome', async () => {
    const { fetch, sent } = fakeLangSmith();
    const tracing = createTracing(CONFIG, { fetch });
    await expect(tracing.job(info, async () => 'plain')).resolves.toBe('plain');
    await tracing.flush();
    expect(byName(await sentRuns(sent), 'generate j')?.extra?.metadata).not.toHaveProperty('outcome');
  });

  it('keeps the cost of a paid call on its own run next to the job ending on the job run', async () => {
    const { fetch, sent } = fakeLangSmith();
    const tracing = createTracing(CONFIG, { fetch });
    await pipeline(tracing)('room-1');
    await tracing.flush();
    const runs = await sentRuns(sent);
    expect(byName(runs, 'generate job-1')?.extra?.metadata).toMatchObject({ outcome: 'done' });
    expect(byName(runs, 'describe_sketch')?.extra?.metadata).toHaveProperty('cost');
  });

  it('runs and returns the job when the tracer cannot take the ending', async () => {
    const { fetch } = fakeLangSmith();
    const tracing = createTracing(CONFIG, { fetch });
    vi.spyOn(RunTree.prototype, 'metadata', 'set').mockImplementation(() => {
      throw new Error('tracer broke');
    });
    const outcome = { status: 'stopped' };
    await expect(tracing.job(info, async () => outcome)).resolves.toBe(outcome);
    expect(logs.join('\n')).toContain('could not add to a run (Error)');
  });
});
