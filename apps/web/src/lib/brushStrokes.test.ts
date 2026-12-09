import { describe, expect, it } from 'vitest';
import { DRAW_MS, drawnPoints, FADE_MS, HOLD_MS, LIFE_MS, makeStroke, strokeState, taper } from './brushStrokes';

// A repeatable "random": the same sequence every run.
function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

describe('makeStroke', () => {
  const W = 1440;
  const H = 860;

  it('starts just outside an edge and reaches into the page', () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const stroke = makeStroke(W, H, 0, seeded(seed));
      const middle = stroke.bristles[3]!.points;
      const start = middle[0]!;
      const end = middle[middle.length - 1]!;
      const outside = start.x <= 0 || start.x >= W || start.y <= 0 || start.y >= H;
      expect(outside).toBe(true);
      expect(Math.hypot(end.x - start.x, end.y - start.y)).toBeGreaterThan(Math.min(W, H) * 0.3);
    }
  });

  it('is drawn as several thin bristles, each with its own opacity', () => {
    const stroke = makeStroke(W, H, 123, seeded(7));
    expect(stroke.born).toBe(123);
    expect(stroke.bristles.length).toBeGreaterThan(3);
    for (const b of stroke.bristles) {
      expect(b.points.length).toBeGreaterThan(10);
      expect(b.alpha).toBeGreaterThan(0);
      expect(b.alpha).toBeLessThanOrEqual(1);
      expect(b.width).toBeGreaterThan(0);
    }
  });

  it('brings the bristles together at both ends (the brush tapers)', () => {
    const { bristles } = makeStroke(W, H, 0, seeded(3));
    const spreadAt = (i: number) => {
      const xs = bristles.map((b) => b.points[i]!);
      return Math.max(...xs.map((p) => Math.hypot(p.x - xs[0]!.x, p.y - xs[0]!.y)));
    };
    const last = bristles[0]!.points.length - 1;
    expect(spreadAt(0)).toBeLessThan(0.01);
    expect(spreadAt(last)).toBeLessThan(0.01);
    expect(spreadAt(Math.round(last / 2))).toBeGreaterThan(5);
  });
});

describe('taper', () => {
  it('is 0 at the ends, 1 in the middle, and stays within 0..1', () => {
    expect(taper(0)).toBeCloseTo(0);
    expect(taper(1)).toBeCloseTo(0);
    expect(taper(0.5)).toBeCloseTo(1);
    expect(taper(-1)).toBe(0);
    expect(taper(2)).toBeCloseTo(0);
  });
});

describe('strokeState', () => {
  it('draws the stroke over DRAW_MS, holds it, then fades it out by LIFE_MS', () => {
    expect(strokeState(0)).toEqual({ drawn: 0, opacity: 1 });
    expect(strokeState(DRAW_MS / 2).drawn).toBeGreaterThan(0.5); // eases out: fast first
    // ...but gently: the last tenth of the time still covers a fair share, no crawl at the end.
    expect(1 - strokeState(DRAW_MS * 0.9).drawn).toBeGreaterThan(0.01);
    expect(strokeState(DRAW_MS)).toEqual({ drawn: 1, opacity: 1 });
    expect(strokeState(DRAW_MS + HOLD_MS).opacity).toBe(1);
    expect(strokeState(DRAW_MS + HOLD_MS + FADE_MS / 2).opacity).toBeCloseTo(0.5);
    expect(strokeState(LIFE_MS).opacity).toBe(0);
    expect(strokeState(LIFE_MS * 2).opacity).toBe(0);
  });
});

describe('drawnPoints', () => {
  const line = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 20, y: 0 },
  ];

  it('ends part of the way into the next segment, so the tip glides', () => {
    expect(drawnPoints(line, 0.25)).toEqual([
      { x: 0, y: 0 },
      { x: 5, y: 0 },
    ]);
    expect(drawnPoints(line, 0.75)).toEqual([
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 15, y: 0 },
    ]);
  });

  it('returns the whole bristle once drawn, and just the start before', () => {
    expect(drawnPoints(line, 1)).toEqual(line);
    expect(drawnPoints(line, 0)).toEqual([{ x: 0, y: 0 }]);
  });
});
