import { describe, expect, it } from 'vitest';
import type { CostEntry } from './cost';
import { addToJobCost, emptyJobCost, measureJobCost } from './jobCost';

const entry = (usd: number, inputTokens?: number, outputTokens?: number, ok = true): CostEntry => ({
  ts: '2026-12-05T12:00:00.000Z',
  kind: 'vision',
  model: 'claude-haiku-5-5',
  roomId: 'room-1',
  inputTokens,
  outputTokens,
  usd,
  latencyMs: 100,
  cacheHit: false,
  ok,
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

describe('job cost', () => {
  it('adds every call made inside the job, across awaits', async () => {
    const cost = emptyJobCost();
    await measureJobCost(cost, async () => {
      addToJobCost(entry(0.0002, 1557, 150));
      await tick();
      addToJobCost(entry(0.0175, 128, 563));
    });
    expect(cost.usd).toBeCloseTo(0.0177, 10);
    expect(cost).toMatchObject({ inputTokens: 1685, outputTokens: 713, estimated: false });
  });

  it('counts a failed call by its estimate and marks the total as estimated', async () => {
    const cost = emptyJobCost();
    await measureJobCost(cost, async () => addToJobCost(entry(0.0316, undefined, undefined, false)));
    expect(cost).toEqual({ usd: 0.0316, inputTokens: 0, outputTokens: 0, estimated: true });
  });

  it('ignores a call made outside any job', () => {
    expect(() => addToJobCost(entry(1))).not.toThrow();
  });

  it('keeps two jobs running at the same time apart', async () => {
    const a = emptyJobCost();
    const b = emptyJobCost();
    await Promise.all([
      measureJobCost(a, async () => {
        await tick();
        addToJobCost(entry(1, 10, 1));
        await tick();
        addToJobCost(entry(2, 20, 2));
      }),
      measureJobCost(b, async () => {
        addToJobCost(entry(5, 50, 5));
        await tick();
      }),
    ]);
    expect(a).toEqual({ usd: 3, inputTokens: 30, outputTokens: 3, estimated: false });
    expect(b).toEqual({ usd: 5, inputTokens: 50, outputTokens: 5, estimated: false });
  });
});
