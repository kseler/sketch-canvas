import { createHash } from 'node:crypto';

// The pure parts of the eval (run.ts does the calls and the files): which setups exist, what one
// result line holds, which work is still missing, the summary, how well the judge agrees with the
// hand scores, and the chart.

// A: no brief: the sketch's pixels go to the image model (edit endpoint) with a generic prompt, low.
//    So A vs B is "the image model sees the sketch" against "it reads Claude's text brief", not
//    "brief vs nothing": a higher A doesn't mean a brief hurts, it means sending the sketch helps.
// B: today's app: Claude Haiku brief → image prompt → low tier (text only, no sketch pixels).
// C: the same brief as B (reused, so only the tier differs) → medium tier.
export const SETUPS = ['A', 'B', 'C'] as const;
export type Setup = (typeof SETUPS)[number];
export const SETUP_LABELS: Record<Setup, string> = {
  A: 'A: sketch to image, low',
  B: 'B: brief to image, low',
  C: 'C: brief to image, medium',
};

export const GENERIC_PROMPT =
  'Turn this hand-drawn sketch into a finished, detailed illustration. Keep the same subjects, layout and any words written in it.';

export type Scores = { layout: number; subject: number; flaws: number };

// One sketch through one setup: one line of results.jsonl.
export type ResultLine = {
  sketch: string;
  setup: Setup;
  ok: boolean;
  // The error's name only (and a not-billed status), never a provider's message.
  error?: string;
  // From the brief (B, C): what Claude thought the sketch shows.
  subject?: string;
  prompt?: string;
  picture?: string;
  // What making the picture cost, as the app would pay it: the brief (B and C; C reuses B's, so the
  // money was spent once) plus the image. The judge is the eval's own cost.
  usd: { brief: number; image: number; judge: number };
  // A call failed or was cut off and counted at its reserved estimate: `usd` is an upper bound.
  estimated?: boolean;
  latencyMs: { brief?: number; image?: number; judge?: number };
  scores?: Scores;
  judgeReason?: string;
};

export const overall = (s: Scores): number => (s.layout + s.subject + s.flaws) / 3;
export const pictureUsd = (line: ResultLine): number => line.usd.brief + line.usd.image;

// Reads results.jsonl; a torn last line (a crash mid-write) is skipped.
export function parseResults(text: string): ResultLine[] {
  const lines: ResultLine[] = [];
  for (const row of text.split('\n')) {
    if (row.trim() === '') continue;
    try {
      lines.push(JSON.parse(row) as ResultLine); // our own file, written by run.ts
    } catch {
      // torn line
    }
  }
  return lines;
}

// What is still to do, in order: per sketch A, B, C (C needs B's brief). A line that exists, ok
// or failed, is done: resuming never pays twice for the same sketch and setup.
export function pending(sketches: readonly string[], done: readonly ResultLine[]): Array<{ sketch: string; setup: Setup }> {
  const have = new Set(done.map((line) => `${line.sketch}\n${line.setup}`));
  return sketches.flatMap((sketch) => SETUPS.filter((setup) => !have.has(`${sketch}\n${setup}`)).map((setup) => ({ sketch, setup })));
}

const mean = (values: number[]): number | null => (values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length);

export type SetupSummary = {
  setup: Setup;
  label: string;
  pictures: number;
  failed: number;
  // Averages over the judged pictures (null if none).
  score: number | null;
  layout: number | null;
  subject: number | null;
  flaws: number | null;
  // Average cost of one picture as the app would pay it (brief + image), over pictures made.
  usdPerPicture: number | null;
  // Average time to make one picture (brief + image), over pictures made.
  secondsPerPicture: number | null;
};

export function summarize(lines: readonly ResultLine[]): SetupSummary[] {
  return SETUPS.map((setup) => {
    const mine = lines.filter((line) => line.setup === setup);
    const made = mine.filter((line) => line.picture);
    const judged = mine.flatMap((line) => (line.scores ? [line.scores] : []));
    return {
      setup,
      label: SETUP_LABELS[setup],
      pictures: made.length,
      failed: mine.filter((line) => !line.ok).length,
      score: mean(judged.map(overall)),
      layout: mean(judged.map((s) => s.layout)),
      subject: mean(judged.map((s) => s.subject)),
      flaws: mean(judged.map((s) => s.flaws)),
      usdPerPicture: mean(made.map(pictureUsd)),
      secondsPerPicture: mean(made.map((line) => ((line.latencyMs.brief ?? 0) + (line.latencyMs.image ?? 0)) / 1000)),
    };
  });
}

// The fair comparison: only sketches judged in all three setups, so no setup's average comes from
// easier sketches because it failed on harder ones. Mean score differences (positive = the second
// setup scores higher than the first).
export function paired(lines: readonly ResultLine[]): { sketches: number; bMinusA: number | null; cMinusB: number | null } {
  const scoreOf = (sketch: string, setup: Setup) => lines.find((l) => l.sketch === sketch && l.setup === setup)?.scores;
  const complete = [...new Set(lines.map((l) => l.sketch))].flatMap((sketch) => {
    const [a, b, c] = SETUPS.map((setup) => scoreOf(sketch, setup));
    return a && b && c ? [{ a: overall(a), b: overall(b), c: overall(c) }] : [];
  });
  return {
    sketches: complete.length,
    bMinusA: mean(complete.map((s) => s.b - s.a)),
    cMinusB: mean(complete.map((s) => s.c - s.b)),
  };
}

// What the whole run spent, eval's own judge included.
export const totalUsd = (lines: readonly ResultLine[]): number =>
  // C's brief is B's, paid once: count it only on B.
  lines.reduce((sum, line) => sum + (line.setup === 'C' ? 0 : line.usd.brief) + line.usd.image + line.usd.judge, 0);

// ---- Checking the judge against hand scores ----

export type HumanScore = { sketch: string; setup: Setup; picture?: string; sketchFile?: string } & { [K in keyof Scores]: number | null };

// Which pictures to score by hand: `count` judged ones, spread over the setups, picked by a hash so
// the same run always gives the same list.
export function pickForHand(lines: readonly ResultLine[], count = 10): ResultLine[] {
  const key = (line: ResultLine) => createHash('sha256').update(`${line.sketch}\n${line.setup}`).digest('hex');
  const bySetup = SETUPS.map((setup) => lines.filter((line) => line.setup === setup && line.scores).sort((a, b) => key(a).localeCompare(key(b))));
  const picked: ResultLine[] = [];
  for (let i = 0; picked.length < count && bySetup.some((list) => i < list.length); i += 1) {
    // list[i] exists: checked in the same condition.
    for (const list of bySetup) if (picked.length < count && list[i]) picked.push(list[i]!);
  }
  return picked;
}

export type Agreement = { compared: number; meanAbsDiff: number | null; within1: number | null; judgeMinusHand: number | null };

// How far the judge is from your scores: average absolute difference per criterion score, the share
// within 1 point, and the bias (positive = the judge scores higher than you). Only scored items count.
export function agreement(lines: readonly ResultLine[], hand: readonly HumanScore[]): Agreement {
  const diffs: number[] = [];
  for (const h of hand) {
    const judged = lines.find((line) => line.sketch === h.sketch && line.setup === h.setup)?.scores;
    if (!judged) continue;
    for (const k of ['layout', 'subject', 'flaws'] as const) {
      const mine = h[k];
      if (typeof mine === 'number') diffs.push(judged[k] - mine);
    }
  }
  return {
    compared: diffs.length,
    meanAbsDiff: mean(diffs.map(Math.abs)),
    within1: diffs.length === 0 ? null : diffs.filter((d) => Math.abs(d) <= 1).length / diffs.length,
    judgeMinusHand: mean(diffs),
  };
}

// ---- The chart: cost per picture (x) against average score (y), one labelled dot per setup ----

// Categorical slots 1-3 of the dataviz reference palette, validated (light): blue, orange, aqua.
// Aqua is under 3:1 against the surface, so every dot carries a text label.
const COLORS: Record<Setup, string> = { A: '#2a78d6', B: '#eb6834', C: '#1baf7a' };

const escapeXml = (text: string) => text.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]!);

export function chartSvg(summary: readonly SetupSummary[], title = 'Cost per picture against quality'): string {
  const W = 640;
  const H = 400;
  const pad = { left: 64, right: 150, top: 48, bottom: 56 };
  const points = summary.filter((s): s is SetupSummary & { score: number; usdPerPicture: number } => s.score !== null && s.usdPerPicture !== null);
  const maxUsd = Math.max(0.01, ...points.map((p) => p.usdPerPicture)) * 1.2;
  const x = (usd: number) => pad.left + (usd / maxUsd) * (W - pad.left - pad.right);
  const y = (score: number) => H - pad.bottom - ((score - 1) / 4) * (H - pad.top - pad.bottom);
  const xTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * maxUsd);
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="system-ui, sans-serif" font-size="12">`,
    `<rect width="${W}" height="${H}" fill="#fcfcfb"/>`,
    `<text x="${pad.left}" y="28" font-size="15" font-weight="600" fill="#0b0b0b">${escapeXml(title)}</text>`,
    // Recessive grid and axes.
    ...[1, 2, 3, 4, 5].map(
      (s) =>
        `<line x1="${pad.left}" x2="${W - pad.right}" y1="${y(s)}" y2="${y(s)}" stroke="#e6e5e0"/><text x="${pad.left - 10}" y="${y(s) + 4}" text-anchor="end" fill="#52514e">${s}</text>`,
    ),
    ...xTicks.map(
      (usd) => `<text x="${x(usd)}" y="${H - pad.bottom + 20}" text-anchor="middle" fill="#52514e">$${usd.toFixed(3)}</text>`,
    ),
    `<text x="${(pad.left + W - pad.right) / 2}" y="${H - 12}" text-anchor="middle" fill="#52514e">Cost per picture (brief + image)</text>`,
    `<text transform="translate(18 ${(pad.top + H - pad.bottom) / 2}) rotate(-90)" text-anchor="middle" fill="#52514e">Average judge score (1-5)</text>`,
    // Legend (always there for more than one series), top right.
    ...summary.map(
      (s, i) =>
        `<circle cx="${W - pad.right + 24}" cy="${pad.top + 6 + i * 20}" r="5" fill="${COLORS[s.setup]}"/><text x="${W - pad.right + 36}" y="${pad.top + 10 + i * 20}" fill="#0b0b0b">${escapeXml(s.label)}</text>`,
    ),
    // Dots with a surface ring, labelled directly with the short name and score (the legend has the
    // full names; a long label would run into it).
    ...points.map(
      (p) =>
        `<circle cx="${x(p.usdPerPicture)}" cy="${y(p.score)}" r="7" fill="${COLORS[p.setup]}" stroke="#fcfcfb" stroke-width="2"><title>${escapeXml(p.label)}: score ${p.score.toFixed(2)}, $${p.usdPerPicture.toFixed(4)} per picture</title></circle>` +
        `<text x="${x(p.usdPerPicture) + 12}" y="${y(p.score) + 4}" fill="#0b0b0b">${p.setup} ${p.score.toFixed(2)}</text>`,
    ),
    '</svg>',
  ];
  return parts.join('\n');
}
