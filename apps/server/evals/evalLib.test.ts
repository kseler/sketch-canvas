import { describe, expect, it } from 'vitest';
import { agreement, chartSvg, overall, paired, parseResults, pending, pickForHand, summarize, totalUsd, type ResultLine, type Setup } from './evalLib';

const line = (sketch: string, setup: Setup, over: Partial<ResultLine> = {}): ResultLine => ({
  sketch,
  setup,
  ok: true,
  picture: `pictures/${sketch}-${setup}.png`,
  usd: { brief: setup === 'A' ? 0 : 0.0002, image: setup === 'C' ? 0.03 : 0.0175, judge: 0.006 },
  latencyMs: { brief: setup === 'A' ? undefined : 2000, image: 5000, judge: 4000 },
  scores: { layout: 4, subject: 4, flaws: 4 },
  ...over,
});

describe('parseResults', () => {
  it('reads one line per result and skips a torn last line', () => {
    const text = `${JSON.stringify(line('a.png', 'A'))}\n${JSON.stringify(line('a.png', 'B'))}\n{"sketch":"a.png","se`;
    expect(parseResults(text).map((l) => l.setup)).toEqual(['A', 'B']);
  });
});

describe('pending', () => {
  it('lists every sketch × setup in order A, B, C, minus what is done (ok or failed)', () => {
    const done = [line('a.png', 'A'), line('a.png', 'B', { ok: false })];
    expect(pending(['a.png', 'b.png'], done)).toEqual([
      { sketch: 'a.png', setup: 'C' },
      { sketch: 'b.png', setup: 'A' },
      { sketch: 'b.png', setup: 'B' },
      { sketch: 'b.png', setup: 'C' },
    ]);
  });
});

describe('summarize', () => {
  it('averages scores, cost (brief + image) and time per setup, and counts failures', () => {
    const lines = [
      line('a.png', 'A', { scores: { layout: 2, subject: 3, flaws: 4 } }),
      line('b.png', 'A', { ok: false, picture: undefined, scores: undefined, error: 'ImageBlockedError' }),
      line('a.png', 'B', { scores: { layout: 5, subject: 5, flaws: 2 } }),
      line('b.png', 'B', { scores: { layout: 3, subject: 3, flaws: 4 } }),
    ];
    const [a, b, c] = summarize(lines);
    expect(a).toMatchObject({ setup: 'A', pictures: 1, failed: 1, score: 3, usdPerPicture: 0.0175, secondsPerPicture: 5 });
    expect(b).toMatchObject({ pictures: 2, failed: 0, layout: 4, subject: 4, flaws: 3, secondsPerPicture: 7 });
    expect(b?.usdPerPicture).toBeCloseTo(0.0177, 10);
    expect(c).toMatchObject({ pictures: 0, score: null, usdPerPicture: null });
  });

  it('counts a picture whose judging failed in cost but not in score', () => {
    const [a] = summarize([line('a.png', 'A', { ok: false, scores: undefined, error: 'judge invalid' })]);
    expect(a).toMatchObject({ pictures: 1, failed: 1, score: null, usdPerPicture: 0.0175 });
  });
});

describe('totalUsd', () => {
  it("adds everything spent, counting C's reused brief only once (on B)", () => {
    expect(totalUsd([line('a.png', 'B'), line('a.png', 'C')])).toBeCloseTo(0.0002 + 0.0175 + 0.006 + 0.03 + 0.006, 10);
  });
});

describe('paired', () => {
  it('compares only sketches judged in all three setups', () => {
    const s = (n: number) => ({ layout: n, subject: n, flaws: n });
    const lines = [
      line('a.png', 'A', { scores: s(3) }),
      line('a.png', 'B', { scores: s(4) }),
      line('a.png', 'C', { scores: s(4) }),
      line('b.png', 'A', { scores: s(1) }),
      line('b.png', 'B', { scores: s(5) }),
      line('b.png', 'C', { ok: false, scores: undefined }),
    ];
    expect(paired(lines)).toEqual({ sketches: 1, bMinusA: 1, cMinusB: 0 });
    expect(paired([])).toEqual({ sketches: 0, bMinusA: null, cMinusB: null });
  });
});

describe('overall', () => {
  it('is the mean of the three scores', () => {
    expect(overall({ layout: 3, subject: 4, flaws: 5 })).toBe(4);
  });
});

describe('pickForHand', () => {
  const lines = ['a', 'b', 'c', 'd', 'e'].flatMap((s) => (['A', 'B', 'C'] as const).map((setup) => line(`${s}.png`, setup)));

  it('picks the asked number of judged pictures, spread over the setups, the same every time', () => {
    const picked = pickForHand(lines, 10);
    expect(picked).toHaveLength(10);
    const per = (setup: Setup) => picked.filter((l) => l.setup === setup).length;
    expect([per('A'), per('B'), per('C')]).toEqual([4, 3, 3]);
    expect(pickForHand([...lines].reverse(), 10)).toEqual(picked);
  });

  it('skips pictures the judge did not score', () => {
    expect(pickForHand([line('a.png', 'A', { scores: undefined })], 10)).toEqual([]);
  });
});

describe('agreement', () => {
  it('reports the mean absolute difference, the share within 1 point and the bias', () => {
    const lines = [line('a.png', 'A', { scores: { layout: 5, subject: 4, flaws: 3 } })];
    const hand = [{ sketch: 'a.png', setup: 'A' as const, layout: 3, subject: 4, flaws: 4 }];
    expect(agreement(lines, hand)).toEqual({ compared: 3, meanAbsDiff: 1, within1: 2 / 3, judgeMinusHand: (2 + 0 - 1) / 3 });
  });

  it('ignores scores left empty and pictures the judge did not score', () => {
    const lines = [line('a.png', 'A'), line('b.png', 'A', { scores: undefined })];
    const hand = [
      { sketch: 'a.png', setup: 'A' as const, layout: null, subject: 4, flaws: null },
      { sketch: 'b.png', setup: 'A' as const, layout: 1, subject: 1, flaws: 1 },
    ];
    expect(agreement(lines, hand)).toMatchObject({ compared: 1, meanAbsDiff: 0 });
  });
});

describe('chartSvg', () => {
  it('draws one labelled dot per setup with a score, and a legend', () => {
    const svg = chartSvg(summarize([line('a.png', 'A'), line('a.png', 'B')]));
    expect(svg.match(/<circle [^>]*r="7"/g)).toHaveLength(2);
    expect(svg).toContain('>A 4.00<');
    expect(svg).toContain('C: brief to image, medium'); // legend lists every setup
  });

  it('escapes text', () => {
    expect(chartSvg([], 'a < b & c')).toContain('a &lt; b &amp; c');
  });
});
