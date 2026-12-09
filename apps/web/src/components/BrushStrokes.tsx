import { useEffect, useRef } from 'react';
import { drawnPoints, LIFE_MS, makeStroke, strokeState, type Stroke } from '../lib/brushStrokes';
import styles from './BrushStrokes.module.css';

// At most this many strokes at once; a new one every 0.9-2.2 s.
const MAX_STROKES = 6;
const SPAWN_MIN_MS = 900;
const SPAWN_MAX_MS = 2200;
// The brush's white at full strength: soft, so the text in front stays easy to read.
const STROKE_ALPHA = 0.16;

// The landing page's moving background (lib/brushStrokes.ts): white brush strokes sweep in from the
// edges and fade, behind the content. Decoration only: hidden from screen readers, and not drawn at
// all for people who ask for reduced motion. requestAnimationFrame stops while the tab is hidden.
export function BrushStrokes() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    let strokes: Stroke[] = [];
    let nextSpawn = 0;
    let frame = 0;
    let width = 0;
    let height = 0;

    // One canvas pixel per CSS pixel, also on high-resolution screens: the strokes are soft and faint,
    // so more pixels add nothing but work (a 2x canvas on a big monitor is ~13 million pixels a frame).
    const resize = () => {
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      canvas.width = width;
      canvas.height = height;
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);

    const draw = (now: number) => {
      if (now >= nextSpawn && strokes.length < MAX_STROKES && width > 0) {
        strokes.push(makeStroke(width, height, now));
        nextSpawn = now + SPAWN_MIN_MS + Math.random() * (SPAWN_MAX_MS - SPAWN_MIN_MS);
      }
      strokes = strokes.filter((s) => now - s.born < LIFE_MS);

      ctx.clearRect(0, 0, width, height);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const stroke of strokes) {
        const { drawn, opacity } = strokeState(now - stroke.born);
        for (const bristle of stroke.bristles) {
          const points = drawnPoints(bristle.points, drawn);
          if (points.length < 2) continue;
          ctx.globalAlpha = STROKE_ALPHA * opacity * bristle.alpha;
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = bristle.width;
          ctx.beginPath();
          ctx.moveTo(points[0]!.x, points[0]!.y);
          for (const p of points.slice(1)) ctx.lineTo(p.x, p.y);
          ctx.stroke();
        }
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);

  return <canvas ref={canvasRef} className={styles.canvas} aria-hidden="true" />;
}
