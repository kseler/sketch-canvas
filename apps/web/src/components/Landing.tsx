import { ArrowRight, ArrowUpRight, Pencil, Sparkles, Spline, Users } from 'lucide-react';
import type { CSSProperties } from 'react';
import { useNewRoom } from '../hooks/useNewRoom';
import { BrushStrokes } from './BrushStrokes';
import styles from './Landing.module.css';

// Real results from the evals (apps/server/evals): the sketch as Generate sends it, and the picture
// the app made from it (Claude's brief, then the image model at the low tier). In public/showcase.
const EXAMPLES = [
  { name: 'bridge', subject: 'a bridge over a river', caption: 'A walk by the river' },
  { name: 'house', subject: 'a house', caption: 'Home sweet home' },
  { name: 'cat', subject: 'a cat', caption: 'A furry friend' },
] as const;

const REPO = 'https://github.com/kseler/sketch-canvas';

// What the bare address shows (no room in the URL): what the app does, a few real examples, and the
// one button that makes a room. Invite links (#room) skip it and open their room.
export function Landing() {
  const newRoom = useNewRoom();
  return (
    <div className={styles.page}>
      <BrushStrokes />
      <header className={styles.header}>
        <span className={styles.brand}>
          <span className={styles.logo} aria-hidden="true">
            <Spline size={20} />
          </span>
          Sketch Canvas
        </span>
        <a href={REPO} className={styles.headerLink} target="_blank">
          GitHub <ArrowUpRight size={14} aria-hidden="true" />
        </a>
      </header>

      <main className={styles.main}>
        <section className={styles.hero}>
          <p className={styles.eyebrow}>Your imagination. Reimagined.</p>
          <h1 className={styles.title}>Great things start with a scribble.</h1>
          <p className={styles.lead}>
            Draw anything. Create together. Turn even the simplest sketches into something extraordinary with AI.
          </p>
          <button type="button" className={styles.start} onClick={newRoom.start} disabled={newRoom.starting}>
            <Pencil size={18} aria-hidden="true" />
            {newRoom.starting ? 'Starting...' : 'Start drawing'}
            <ArrowRight size={18} aria-hidden="true" />
          </button>
          <p className={styles.note} role="status">
            {newRoom.failed ? 'Could not start a room. Try again.' : 'This opens a new room. Share its link to draw together.'}
          </p>
        </section>

        <section className={styles.gallery} aria-label="Examples">
          {EXAMPLES.map(({ name, subject, caption }, i) => (
            // --i staggers the entrance: each card's sketch, then its picture (Landing.module.css).
            <figure key={name} className={styles.example} style={{ '--i': i } as CSSProperties}>
              <div className={styles.card}>
                <div className={styles.labels} aria-hidden="true">
                  <span>Sketch</span>
                  <span className={styles.aiLabel}>
                    <Sparkles size={12} /> AI generated
                  </span>
                </div>
                <div className={styles.pair}>
                  <img
                    src={`/showcase/${name}-sketch.png`}
                    alt={`Sketch: ${subject}`}
                    className={`${styles.image} ${styles.sketch}`}
                    width={800}
                    height={600}
                  />
                  <img
                    src={`/showcase/${name}-picture.jpg`}
                    alt={`Picture generated from the sketch: ${subject}`}
                    className={`${styles.image} ${styles.picture}`}
                    width={800}
                    height={600}
                  />
                  <span className={styles.arrow} aria-hidden="true">
                    <ArrowRight size={14} />
                  </span>
                </div>
              </div>
              <figcaption className={styles.caption}>{caption}</figcaption>
            </figure>
          ))}
        </section>

        <ul className={styles.features}>
          <li>
            <Pencil size={16} aria-hidden="true" /> Sketch freely
          </li>
          <li>
            <Users size={16} aria-hidden="true" /> Collaborate live
          </li>
          <li>
            <Sparkles size={16} aria-hidden="true" /> Create with AI
          </li>
        </ul>
      </main>

      <footer className={styles.footer}>
        <span>Sketch Canvas</span>
        <span>Made for imagination.</span>
      </footer>
    </div>
  );
}
