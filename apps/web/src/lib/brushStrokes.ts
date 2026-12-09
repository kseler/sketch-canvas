// The landing page's background: soft white brush strokes that sweep in from the edges, then fade
// (components/BrushStrokes.tsx draws them). Pure maths here, so it can be tested without a canvas.
//
// A stroke is one smooth curve (a cubic Bézier from a point on an edge into the page), drawn as a few
// thin "bristles" side by side. Each bristle follows the curve a little off its centre and has its
// own opacity, which gives the streaky look of a dry brush. The stroke is widest in the middle and
// tapers at both ends.

export type Point = { x: number; y: number };
export type Bristle = { points: Point[]; width: number; alpha: number };
export type Stroke = { bristles: Bristle[]; born: number };

// Timing (ms): how long the brush takes to draw the stroke, how long it stays, how long it fades.
export const DRAW_MS = 1600;
export const HOLD_MS = 1200;
export const FADE_MS = 3200;
export const LIFE_MS = DRAW_MS + HOLD_MS + FADE_MS;

const SAMPLES = 64;
const BRISTLES = 7;

// `random` returns a number in [0, 1), like Math.random (tests pass their own).
export function makeStroke(width: number, height: number, born: number, random: () => number = Math.random): Stroke {
  const between = (a: number, b: number) => a + (b - a) * random();
  const size = Math.min(width, height);

  // Start just outside one of the four edges, so the brush sweeps in.
  const side = Math.floor(random() * 4);
  const margin = size * 0.05;
  const start: Point =
    side === 0
      ? { x: between(0, width), y: -margin }
      : side === 1
        ? { x: width + margin, y: between(0, height) }
        : side === 2
          ? { x: between(0, width), y: height + margin }
          : { x: -margin, y: between(0, height) };

  // Head roughly towards the middle, give or take 50°, for 45-90% of the page's smaller side.
  const toCentre = Math.atan2(height / 2 - start.y, width / 2 - start.x);
  const angle = toCentre + between(-0.87, 0.87);
  const length = size * between(0.45, 0.9);
  const end: Point = { x: start.x + Math.cos(angle) * length, y: start.y + Math.sin(angle) * length };

  // Two control points pushed sideways in opposite directions: a gentle S-curve.
  const normal = { x: -Math.sin(angle), y: Math.cos(angle) };
  const bend = length * between(0.12, 0.3) * (random() < 0.5 ? -1 : 1);
  const c1 = along(start, end, 0.33, normal, bend);
  const c2 = along(start, end, 0.66, normal, -bend * between(0.3, 1));

  const strokeWidth = size * between(0.018, 0.045);
  const bristles: Bristle[] = [];
  for (let b = 0; b < BRISTLES; b += 1) {
    // Spread across the brush's width, each slightly uneven.
    const offset = ((b + 0.5) / BRISTLES - 0.5) * strokeWidth + between(-0.08, 0.08) * strokeWidth;
    const points: Point[] = [];
    for (let i = 0; i <= SAMPLES; i += 1) {
      const t = i / SAMPLES;
      const p = bezier(start, c1, c2, end, t);
      const n = bezierNormal(start, c1, c2, end, t);
      const spread = offset * taper(t);
      points.push({ x: p.x + n.x * spread, y: p.y + n.y * spread });
    }
    bristles.push({ points, width: (strokeWidth / BRISTLES) * between(1.2, 2.2), alpha: between(0.35, 1) });
  }
  return { bristles, born };
}

// How wide the brush is along the stroke (0..1): thin at both ends, full in the middle.
export function taper(t: number): number {
  return Math.sin(Math.PI * Math.min(1, Math.max(0, t))) ** 0.6;
}

// How much of the stroke is drawn (0..1) and how opaque it is (0..1), `age` ms after it started.
export function strokeState(age: number): { drawn: number; opacity: number } {
  // Eases out gently (sine): the brush slows a little at the end, without crawling to a stop.
  const drawn = age >= DRAW_MS ? 1 : Math.sin((Math.max(0, age) / DRAW_MS) * (Math.PI / 2));
  const fading = age - DRAW_MS - HOLD_MS;
  const opacity = fading <= 0 ? 1 : Math.max(0, 1 - fading / FADE_MS);
  return { drawn, opacity };
}

// The points of a bristle drawn so far: whole samples, then the tip part of the way into the next
// one, so the end glides instead of jumping from sample to sample.
export function drawnPoints(points: Point[], drawn: number): Point[] {
  const exact = Math.min(1, Math.max(0, drawn)) * (points.length - 1);
  const whole = Math.floor(exact);
  const part = points.slice(0, whole + 1);
  const from = points[whole];
  const to = points[whole + 1];
  const frac = exact - whole;
  if (from && to && frac > 0) part.push({ x: from.x + (to.x - from.x) * frac, y: from.y + (to.y - from.y) * frac });
  return part;
}

function along(a: Point, b: Point, t: number, normal: Point, push: number): Point {
  return { x: a.x + (b.x - a.x) * t + normal.x * push, y: a.y + (b.y - a.y) * t + normal.y * push };
}

function bezier(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return { x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y };
}

// The unit normal of the curve at t (perpendicular to its direction).
function bezierNormal(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const u = 1 - t;
  const dx = 3 * u * u * (p1.x - p0.x) + 6 * u * t * (p2.x - p1.x) + 3 * t * t * (p3.x - p2.x);
  const dy = 3 * u * u * (p1.y - p0.y) + 6 * u * t * (p2.y - p1.y) + 3 * t * t * (p3.y - p2.y);
  const len = Math.hypot(dx, dy) || 1;
  return { x: -dy / len, y: dx / len };
}
