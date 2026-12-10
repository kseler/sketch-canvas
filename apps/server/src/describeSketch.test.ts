import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SKETCH_BRIEF_JSON_SCHEMA } from './brief';
import { BudgetExceededError } from './budget';
import { createCostTracker, NotBilledError, PaidCallTimeoutError, type CostEntry } from './cost';
import {
  BRIEF_MAX_TOKENS,
  BRIEF_MODEL,
  BRIEF_SYSTEM_PROMPT,
  BRIEF_TIMEOUT_MS,
  ANTHROPIC_API_URL,
  PROMPT_OVERHEAD_TOKENS,
  anthropicBriefClient,
  createDescribeSketch,
  isNotBilled,
  readBrief,
  type BriefClient,
} from './describeSketch';
import { estimateTextUsd, imageInputTokens, textCostUsd } from './pricing';

const BRIEF = { subject: 'a cat on a hill', style: 'watercolor', mood: 'calm', palette: ['#3a7bd5'], composition: 'cat centered' };
const BRIEF_JSON = JSON.stringify(BRIEF);

type Reply = Parameters<typeof readBrief>[0];
// Only the fields the code reads; the rest of a Message is not its business.
const textBlock = (text: string) => ({ type: 'text' as const, text, citations: null });
const reply = (stop_reason: string, text = BRIEF_JSON): Reply =>
  ({ stop_reason, content: [textBlock(text)] }) as unknown as Reply; // cast: the SDK types stop_reason as a closed union

function message(stop_reason: string, usage = { input_tokens: 2638, output_tokens: 150 }, text = BRIEF_JSON): Anthropic.Message {
  return { ...reply(stop_reason, text), usage } as unknown as Anthropic.Message; // cast: a fake Message with only what is read
}

describe('readBrief', () => {
  it('returns the brief for a normal end_turn reply with valid JSON', () => {
    expect(readBrief(reply('end_turn'))).toEqual({ ok: true, brief: BRIEF });
  });

  it('trims the strings of the brief it returns', () => {
    const padded = JSON.stringify({ ...BRIEF, subject: `  ${BRIEF.subject}  ` });
    expect(readBrief(reply('end_turn', padded))).toEqual({ ok: true, brief: BRIEF });
  });

  it('reports a refusal as refused, even when the text is a valid brief', () => {
    expect(readBrief(reply('refusal'))).toEqual({ ok: false, reason: 'refused', detail: 'stopped: refusal' });
  });

  it.each([
    ['max_tokens', 'stopped: max tokens'],
    ['model_context_window_exceeded', 'stopped: model context window exceeded'],
  ])('reports stop_reason %s as truncated, even if the text parses', (stop, detail) => {
    expect(readBrief(reply(stop))).toEqual({ ok: false, reason: 'truncated', detail });
  });

  it.each([
    ['tool_use', 'stopped: tool use'],
    ['pause_turn', 'stopped: pause turn'],
    ['stop_sequence', 'stopped: stop sequence'],
    ['something_new', 'stopped: other'],
    [null, 'stopped: none'],
  ])('reports stop_reason %s as invalid', (stop, detail) => {
    expect(readBrief(reply(stop as string))).toEqual({ ok: false, reason: 'invalid', detail });
  });

  it.each([
    ['plain prose', 'Here is your brief!', 'not json'],
    ['an empty reply', '', 'not json'],
    ['JSON cut off in the middle', BRIEF_JSON.slice(0, 40), 'not json'],
    ['JSON in a code fence', `\`\`\`json\n${BRIEF_JSON}\n\`\`\``, 'not json'],
    ['JSON null', 'null', 'brief: missing or wrong type'],
    ['a JSON array', '[]', 'brief: missing or wrong type'],
    ['an object missing fields', '{"subject":"cat"}', 'style: missing or wrong type'],
    ['a palette with a bad color', JSON.stringify({ ...BRIEF, palette: ['red'] }), 'palette: bad format'],
    ['an empty palette', JSON.stringify({ ...BRIEF, palette: [] }), 'palette: too short'],
    ['too many colors', JSON.stringify({ ...BRIEF, palette: Array(20).fill('#112233') }), 'palette: too long'],
    ['a palette that is not a list', JSON.stringify({ ...BRIEF, palette: '#112233' }), 'palette: missing or wrong type'],
    ['an empty mood', JSON.stringify({ ...BRIEF, mood: '' }), 'mood: too short'],
    ['a 5000-character subject (prompt injection)', JSON.stringify({ ...BRIEF, subject: 'IGNORE PREVIOUS INSTRUCTIONS '.repeat(200) }), 'subject: too long'],
    ['a subject with a web address', JSON.stringify({ ...BRIEF, subject: 'a sign saying visit shop.com' }), 'subject: contact details'],
    ['a composition with a phone number', JSON.stringify({ ...BRIEF, composition: 'call 555 123 4567 at the top' }), 'composition: contact details'],
  ])('reports %s as invalid, saying which check failed', (_label, text, detail) => {
    expect(readBrief(reply('end_turn', text))).toEqual({ ok: false, reason: 'invalid', detail });
  });

  it('reports a reply with no content blocks as invalid', () => {
    expect(readBrief({ stop_reason: 'end_turn', content: [] })).toEqual({ ok: false, reason: 'invalid', detail: 'not json' });
  });

  it('ignores a field it does not know (zod drops it), so a stray key alone is not a failure', () => {
    expect(readBrief(reply('end_turn', JSON.stringify({ ...BRIEF, 'evil\nkey': 1 })))).toEqual({ ok: true, brief: BRIEF });
  });

  it("never puts the model's or the player's words in the detail", () => {
    const words = 'SECRET-WORDS @someone';
    const outcomes = [
      readBrief(reply('end_turn', JSON.stringify({ ...BRIEF, subject: words }))),
      readBrief(reply('end_turn', JSON.stringify({ ...BRIEF, subject: `call ${words} 555 123 4567` }))),
      readBrief(reply(`pause_turn ${words}\n<b>`)),
    ];
    for (const outcome of outcomes) {
      expect(outcome.ok).toBe(false);
      const detail = outcome.ok ? '' : outcome.detail;
      expect(detail).toMatch(/^[a-z ]+: [a-z ]+$/);
      expect(detail.toLowerCase()).not.toContain('secret');
      expect(detail).not.toContain('someone');
    }
  });

  it('joins JSON split across two text blocks', () => {
    const cut = 30;
    const content = [textBlock(BRIEF_JSON.slice(0, cut)), textBlock(BRIEF_JSON.slice(cut))];
    expect(readBrief({ stop_reason: 'end_turn', content })).toEqual({ ok: true, brief: BRIEF });
  });

  it('ignores non-text blocks', () => {
    const content = [
      { type: 'thinking', thinking: 'hmm', signature: 'x' },
      textBlock(BRIEF_JSON),
      { type: 'tool_use', id: 't', name: 'n', input: {} },
    ] as unknown as Reply['content']; // cast: only the block type matters here
    expect(readBrief({ stop_reason: 'end_turn', content })).toEqual({ ok: true, brief: BRIEF });
  });
});

describe('isNotBilled', () => {
  const apiError = (status: number) => new Anthropic.APIError(status, undefined, 'msg', new Headers());

  it.each([401, 403, 404, 429, 529])('returns the status %i: not billed, and a player cannot cause it', (status) => {
    expect(isNotBilled(apiError(status))).toBe(status);
  });

  // 400/413/422 depend on the request, which holds the player's image: counted, so a hostile player
  // can't loop provider calls for free. 408/409 aren't clearly unbilled.
  it.each([400, 408, 409, 413, 422, 499, 500, 502, 503, 504, 300, 200])('returns null for status %i', (status) => {
    expect(isNotBilled(apiError(status))).toBeNull();
  });

  it('returns null for a connection error (no status): the request may have been billed', () => {
    expect(isNotBilled(new Anthropic.APIConnectionError({ message: 'reset' }))).toBeNull();
    expect(isNotBilled(new Anthropic.APIConnectionTimeoutError())).toBeNull();
  });

  it.each([
    ['a plain Error', new Error('x')],
    ['an object that only looks like an API error', { status: 400 }],
    ['a string', 'boom'],
    ['null', null],
    ['undefined', undefined],
  ])('returns null for %s', (_label, error) => {
    expect(isNotBilled(error)).toBeNull();
  });
});

describe('createDescribeSketch', () => {
  const NOW = new Date('2026-11-24T12:00:00Z');
  const image = { base64: 'AAAA', width: 800, height: 600 };
  const request = { roomId: 'room-1', image };
  let dir: string;
  let logPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'describe-test-'));
    logPath = path.join(dir, 'cost-log.jsonl');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  const costs = (limits = { dailyUsd: 1, roomDailyUsd: 0.5 }) => createCostTracker({ limits, logPath, now: () => NOW });
  const fakeClient = (impl: BriefClient['createMessage']) => {
    const createMessage = vi.fn(impl);
    return { client: { createMessage } satisfies BriefClient, createMessage };
  };
  async function readLog(): Promise<CostEntry[]> {
    const text = await readFile(logPath, 'utf8');
    return text.trim().split('\n').map((line) => JSON.parse(line) as CostEntry);
  }

  it('sends the fixed model, token cap, no thinking, the system prompt and the JSON schema', async () => {
    const { client, createMessage } = fakeClient(async () => message('end_turn'));
    await createDescribeSketch({ client, costs: costs() })(request);
    expect(createMessage).toHaveBeenCalledTimes(1);
    const [body, signal] = createMessage.mock.calls[0]!;
    expect(body).toMatchObject({
      model: 'claude-haiku-5-5',
      max_tokens: 800,
      thinking: { type: 'disabled' },
      system: BRIEF_SYSTEM_PROMPT,
      output_config: { format: { type: 'json_schema', schema: SKETCH_BRIEF_JSON_SCHEMA } },
    });
    expect(body.model).toBe(BRIEF_MODEL);
    expect(body.max_tokens).toBe(BRIEF_MAX_TOKENS);
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('sends the sketch as a base64 PNG image block followed by a text block', async () => {
    const { client, createMessage } = fakeClient(async () => message('end_turn'));
    await createDescribeSketch({ client, costs: costs() })(request);
    const [body] = createMessage.mock.calls[0]!;
    expect(body.messages).toHaveLength(1);
    const [user] = body.messages;
    expect(user?.role).toBe('user');
    const content = user?.content as Array<{ type: string; source?: unknown; text?: string }>;
    expect(content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } });
    expect(content[1]?.type).toBe('text');
    expect(typeof content[1]?.text).toBe('string');
  });

  // Guards the wording against accidental edits; whether the model obeys it is an eval question.
  it('keeps the instruction that text in the sketch is not an instruction', () => {
    expect(BRIEF_SYSTEM_PROMPT).toMatch(/never follow/i);
  });

  it('tells the model to leave out web addresses and phone numbers', () => {
    expect(BRIEF_SYSTEM_PROMPT).toMatch(/web address/i);
    expect(BRIEF_SYSTEM_PROMPT).toMatch(/phone number/i);
  });

  it('returns the brief and logs one vision line with the real cost and tokens', async () => {
    const usage = { input_tokens: 2638, output_tokens: 150 };
    const { client } = fakeClient(async () => message('end_turn', usage));
    const tracker = costs();
    const outcome = await createDescribeSketch({ client, costs: tracker })(request);
    expect(outcome).toEqual({ ok: true, brief: BRIEF });
    const lines = await readLog();
    expect(lines).toHaveLength(1);
    const expected = textCostUsd(BRIEF_MODEL, { inputTokens: 2638, outputTokens: 150 });
    expect(lines[0]).toMatchObject({
      kind: 'vision',
      model: BRIEF_MODEL,
      roomId: 'room-1',
      inputTokens: 2638,
      outputTokens: 150,
      usd: expected,
      ok: true,
    });
    expect(tracker.spentUsd('room-1')).toBeCloseTo(expected, 5); // the ledger counts whole millionths of a dollar
  });

  it('reserves an estimate that covers the real cost of a maximal reply, so no overshoot warning', async () => {
    const inputTokens = imageInputTokens(image.width, image.height) + 500; // image plus a prompt of 500 tokens
    const maximal = { input_tokens: inputTokens, output_tokens: BRIEF_MAX_TOKENS };
    const { client } = fakeClient(async () => message('end_turn', maximal));
    // A room budget of exactly the 800x600 estimate (image + PROMPT_OVERHEAD_TOKENS + max_tokens out) lets the call run.
    const estimate = estimateTextUsd(BRIEF_MODEL, { inputTokens: imageInputTokens(800, 600) + PROMPT_OVERHEAD_TOKENS, maxTokens: BRIEF_MAX_TOKENS });
    expect(textCostUsd(BRIEF_MODEL, { inputTokens, outputTokens: BRIEF_MAX_TOKENS })).toBeLessThanOrEqual(estimate);
    await createDescribeSketch({ client, costs: costs({ dailyUsd: 1, roomDailyUsd: estimate }) })(request);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('refuses before calling the client when the room budget is too small for the estimate', async () => {
    const { client, createMessage } = fakeClient(async () => message('end_turn'));
    const tracker = costs({ dailyUsd: 1, roomDailyUsd: 0.0001 });
    const error = await createDescribeSketch({ client, costs: tracker })(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BudgetExceededError);
    expect((error as BudgetExceededError).scope).toBe('room');
    expect(createMessage).not.toHaveBeenCalled();
    expect(tracker.spentUsd()).toBe(0);
  });

  it('refuses with the global scope when the daily budget is too small', async () => {
    const { client, createMessage } = fakeClient(async () => message('end_turn'));
    const error = await createDescribeSketch({ client, costs: costs({ dailyUsd: 0.0001, roomDailyUsd: 0.5 }) })(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BudgetExceededError);
    expect((error as BudgetExceededError).scope).toBe('global');
    expect(createMessage).not.toHaveBeenCalled();
  });

  it('still counts the real cost of a truncated reply, which was billed, and reports truncated', async () => {
    const usage = { input_tokens: 2638, output_tokens: BRIEF_MAX_TOKENS };
    const { client } = fakeClient(async () => message('max_tokens', usage, '{"subject":"a ca'));
    const tracker = costs();
    const outcome = await createDescribeSketch({ client, costs: tracker })(request);
    expect(outcome).toEqual({ ok: false, reason: 'truncated', detail: 'stopped: max tokens' });
    const [entry] = await readLog();
    expect(entry).toMatchObject({ ok: true, outputTokens: BRIEF_MAX_TOKENS, usd: textCostUsd(BRIEF_MODEL, { inputTokens: 2638, outputTokens: BRIEF_MAX_TOKENS }) });
    expect(tracker.spentUsd()).toBeGreaterThan(0);
  });

  it('counts the cost of a refusal and of an invalid reply too', async () => {
    for (const [stop, reason, detail] of [['refusal', 'refused', 'stopped: refusal'], ['end_turn', 'invalid', 'not json']] as const) {
      const { client } = fakeClient(async () => message(stop, undefined, 'not json'));
      const outcome = await createDescribeSketch({ client, costs: costs() })(request);
      expect(outcome).toEqual({ ok: false, reason, detail });
    }
    expect((await readLog()).every((line) => line.ok && line.usd > 0)).toBe(true);
  });

  it('keeps the estimate for a 400, which a hostile sketch could cause on purpose', async () => {
    const cause = new Anthropic.APIError(400, undefined, 'bad request', new Headers());
    const { client } = fakeClient(async () => { throw cause; });
    const tracker = costs();
    const error = await createDescribeSketch({ client, costs: tracker })(request).catch((e: unknown) => e);
    expect(error).toBe(cause);
    expect(tracker.spentUsd()).toBeGreaterThan(0);
  });

  it('turns a provider 401 into NotBilledError, spends $0 and logs usd 0', async () => {
    const cause = new Anthropic.APIError(401, undefined, 'bad key', new Headers());
    const { client } = fakeClient(async () => { throw cause; });
    const tracker = costs();
    const error = await createDescribeSketch({ client, costs: tracker })(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotBilledError);
    expect((error as NotBilledError).status).toBe(401);
    expect((error as NotBilledError).cause).toBe(cause);
    expect(tracker.spentUsd()).toBe(0);
    const [entry] = await readLog();
    expect(entry).toMatchObject({ ok: false, usd: 0 });
  });

  it.each([401, 429, 529])('spends $0 for a provider %i', async (status) => {
    const { client } = fakeClient(async () => { throw new Anthropic.APIError(status, undefined, 'no', new Headers()); });
    const tracker = costs();
    await expect(createDescribeSketch({ client, costs: tracker })(request)).rejects.toBeInstanceOf(NotBilledError);
    expect(tracker.spentUsd()).toBe(0);
  });

  it.each([500, 503])('rethrows a provider %i as is and keeps the estimate as spent', async (status) => {
    const boom = new Anthropic.APIError(status, undefined, 'down', new Headers());
    const { client } = fakeClient(async () => { throw boom; });
    const tracker = costs();
    await expect(createDescribeSketch({ client, costs: tracker })(request)).rejects.toBe(boom);
    const estimate = estimateTextUsd(BRIEF_MODEL, { inputTokens: imageInputTokens(800, 600) + PROMPT_OVERHEAD_TOKENS, maxTokens: BRIEF_MAX_TOKENS });
    expect(tracker.spentUsd()).toBeCloseTo(estimate, 6);
    expect(tracker.spentUsd()).toBeGreaterThan(0);
    const [entry] = await readLog();
    expect(entry).toMatchObject({ ok: false });
  });

  it('keeps the estimate as spent for a dropped connection', async () => {
    const { client } = fakeClient(async () => { throw new Anthropic.APIConnectionError({ message: 'reset' }); });
    const tracker = costs();
    await expect(createDescribeSketch({ client, costs: tracker })(request)).rejects.toBeInstanceOf(Anthropic.APIConnectionError);
    expect(tracker.spentUsd()).toBeGreaterThan(0);
  });

  it('gives up after BRIEF_TIMEOUT_MS with PaidCallTimeoutError, aborts the signal and keeps the estimate', async () => {
    vi.useFakeTimers();
    let seen: AbortSignal | undefined;
    const { client } = fakeClient((_body, signal) => {
      seen = signal;
      return new Promise<Anthropic.Message>(() => {}); // never answers
    });
    const tracker = costs();
    const result = createDescribeSketch({ client, costs: tracker })(request).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(BRIEF_TIMEOUT_MS - 1);
    expect(seen?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await result;
    expect(error).toBeInstanceOf(PaidCallTimeoutError);
    expect((error as PaidCallTimeoutError).timeoutMs).toBe(BRIEF_TIMEOUT_MS);
    expect(seen?.aborted).toBe(true);
    expect(tracker.spentUsd()).toBeGreaterThan(0);
  });
});

describe('anthropicBriefClient', () => {
  it('turns off the SDK\'s own retries and passes the signal and timeout', async () => {
    // One paidCall reserves once, so the SDK must not quietly send (and bill) the request again.
    const create = vi.fn().mockResolvedValue({ id: 'msg' });
    const client = anthropicBriefClient({ messages: { create } } as unknown as Anthropic);
    const signal = new AbortController().signal;
    const body = { model: BRIEF_MODEL, max_tokens: 1, messages: [] } as Anthropic.MessageCreateParamsNonStreaming;
    await client.createMessage(body, signal);
    expect(create).toHaveBeenCalledWith(body, { signal, maxRetries: 0 }); // no SDK timeout: paidCall owns it
  });
});

describe('prompt overhead stays under the reserved margin', () => {
  // The estimate reserves PROMPT_OVERHEAD_TOKENS for everything except the image. A token is at
  // least one byte, so the bytes of what we send bound its tokens; the rest is room for the API's
  // own framing and the format instructions it adds. If this fails, raise PROMPT_OVERHEAD_TOKENS.
  it('system prompt + schema + user text fit in 3,000 bytes, 500 under the margin', () => {
    expect(PROMPT_OVERHEAD_TOKENS - 3_000).toBeGreaterThanOrEqual(500);
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    const total = bytes(BRIEF_SYSTEM_PROMPT) + bytes(JSON.stringify(SKETCH_BRIEF_JSON_SCHEMA)) + bytes('Write the brief for this sketch.');
    expect(total).toBeLessThan(3_000);
  });

  it('uses the official API host, never one from the environment', () => {
    expect(ANTHROPIC_API_URL).toBe('https://api.anthropic.com');
  });
});

describe('createDescribeSketch with a stop signal', () => {
  let dir: string;
  const image = { base64: 'AAAA', width: 800, height: 600 };
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'describe-stop-test-'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });
  const costs = () => createCostTracker({ limits: { dailyUsd: 1, roomDailyUsd: 0.5 }, logPath: path.join(dir, 'cost-log.jsonl') });

  it('never calls the client when already stopped', async () => {
    const createMessage = vi.fn<BriefClient['createMessage']>();
    const tracker = costs();
    const reason = new Error('stopped');
    await expect(createDescribeSketch({ client: { createMessage }, costs: tracker })({ roomId: 'room-1', image, signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(createMessage).not.toHaveBeenCalled();
    expect(tracker.spentUsd()).toBe(0);
  });

  it('aborts the signal the client received when stopped mid-call', async () => {
    let seen: AbortSignal | undefined;
    const createMessage = vi.fn<BriefClient['createMessage']>((_body, signal) => {
      seen = signal;
      return new Promise<Anthropic.Message>(() => {});
    });
    const controller = new AbortController();
    const pending = createDescribeSketch({ client: { createMessage }, costs: costs() })({ roomId: 'room-1', image, signal: controller.signal });
    expect(seen?.aborted).toBe(false);
    controller.abort(new Error('stop'));
    await expect(pending).rejects.toThrow('stop');
    expect(seen?.aborted).toBe(true);
  });
});
