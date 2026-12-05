import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCostTracker, NotBilledError, type CostEntry } from './cost';
import type { BriefClient } from './describeSketch';
import { createJudge, JUDGE_JSON_SCHEMA, JUDGE_MAX_TOKENS, JUDGE_MODEL, JUDGE_SYSTEM_PROMPT, readJudgement } from './judge';
import { textCostUsd } from './pricing';

const SCORES = { reason: 'Same cat on a hill, sky added.', layout: 5, subject: 4, flaws: 5 };
type Reply = Parameters<typeof readJudgement>[0];
const reply = (stop_reason: string, text = JSON.stringify(SCORES)): Reply =>
  ({ stop_reason, content: [{ type: 'text', text, citations: null }] }) as unknown as Reply; // cast: stop_reason is a closed union
const message = (stop_reason: string, text?: string) =>
  ({ ...reply(stop_reason, text), usage: { input_tokens: 2500, output_tokens: 90 } }) as unknown as Anthropic.Message; // cast: a fake with only what is read

describe('readJudgement', () => {
  it('returns the scores of a valid reply', () => {
    expect(readJudgement(reply('end_turn'))).toEqual({ ok: true, scores: SCORES });
  });

  it.each([
    ['a score above 5', { ...SCORES, layout: 6 }],
    ['a score below 1', { ...SCORES, flaws: 0 }],
    ['a fraction', { ...SCORES, subject: 3.5 }],
    ['a missing score', { reason: 'x', layout: 3, subject: 3 }],
    ['an empty reason', { ...SCORES, reason: '  ' }],
  ])('reports %s as invalid', (_name, value) => {
    expect(readJudgement(reply('end_turn', JSON.stringify(value)))).toEqual({ ok: false, reason: 'invalid' });
  });

  it('reports text that is not JSON as invalid, a refusal as refused and max_tokens as truncated', () => {
    expect(readJudgement(reply('end_turn', 'Looks great!'))).toEqual({ ok: false, reason: 'invalid' });
    expect(readJudgement(reply('refusal'))).toEqual({ ok: false, reason: 'refused' });
    expect(readJudgement(reply('max_tokens'))).toEqual({ ok: false, reason: 'truncated' });
  });
});

describe('createJudge', () => {
  let dir: string;
  let logPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'judge-test-'));
    logPath = path.join(dir, 'cost-log.jsonl');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const sketch = { base64: 'U0tFVENI', width: 800, height: 600 };
  const picture = { base64: 'UElDVFVSRQ==', width: 1024, height: 768 };
  function setup(createMessage: BriefClient['createMessage']) {
    const client = { createMessage: vi.fn(createMessage) };
    const costs = createCostTracker({ limits: { dailyUsd: 2, roomDailyUsd: 2 }, logPath });
    return { client, costs, judge: createJudge({ client, costs }) };
  }

  it('sends the sketch, then the picture, to Sonnet with the rubric, the schema and thinking off', async () => {
    const s = setup(async () => message('end_turn'));
    expect(await s.judge({ roomId: 'eval', sketch, picture })).toEqual({ ok: true, scores: SCORES });
    const [body] = s.client.createMessage.mock.calls[0]!;
    expect(body).toMatchObject({
      model: JUDGE_MODEL,
      max_tokens: JUDGE_MAX_TOKENS,
      thinking: { type: 'between_tools' },
      system: JUDGE_SYSTEM_PROMPT,
      output_config: { format: { type: 'json_schema', schema: JUDGE_JSON_SCHEMA } },
    });
    const content = body.messages[0]!.content as Array<{ type: string; source?: { data: string } }>;
    expect(content.filter((part) => part.type === 'image').map((part) => part.source?.data)).toEqual([sketch.base64, picture.base64]);
  });

  it('goes through paidCall and logs the real cost', async () => {
    const s = setup(async () => message('end_turn'));
    await s.judge({ roomId: 'eval', sketch, picture });
    const [entry] = (await readFile(logPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as CostEntry);
    expect(entry).toMatchObject({ model: JUDGE_MODEL, roomId: 'eval', inputTokens: 2500, outputTokens: 90, ok: true });
    expect(entry?.usd).toBeCloseTo(textCostUsd(JUDGE_MODEL, { inputTokens: 2500, outputTokens: 90 }), 10);
  });

  it('counts an unusable reply (it was billed) and reports it as invalid', async () => {
    const s = setup(async () => message('end_turn', '{"layout": 9}'));
    expect(await s.judge({ roomId: 'eval', sketch, picture })).toEqual({ ok: false, reason: 'invalid' });
    expect(s.costs.spentUsd()).toBeGreaterThan(0);
  });

  it('turns a rate limit into NotBilledError, counting nothing', async () => {
    const s = setup(() => Promise.reject(new Anthropic.APIError(429, undefined, 'slow down', new Headers())));
    await expect(s.judge({ roomId: 'eval', sketch, picture })).rejects.toBeInstanceOf(NotBilledError);
    expect(s.costs.spentUsd()).toBe(0);
  });
});
