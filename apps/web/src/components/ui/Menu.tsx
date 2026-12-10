import { MoreHorizontal } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { IconButton } from './Button';
import styles from './Menu.module.css';

const WIDTH = 280;
const EDGE = 8; // keep this far from the window's edges
const GAP = 8; // between the button and the panel

type Place = { top: number; left: number; width: number };

// Where the panel goes: under the button, its right edge lined up with the button's, moved in to
// stay on screen at either edge, and never wider than the window.
export function placeMenu(button: Pick<DOMRect, 'left' | 'right' | 'bottom'>, windowWidth: number): Place {
  const width = Math.min(WIDTH, windowWidth - 2 * EDGE);
  const left = Math.min(Math.max(button.right - width, EDGE), windowWidth - EDGE - width);
  return { top: button.bottom + GAP, left, width };
}

// A "⋯" button that opens a small panel below it. Closes on a click outside or Escape (focus goes
// back to the button). When the window gets wider or narrower the panel moves with the button. Only
// the width counts: a phone's keyboard opening for the name field changes the height, and closing
// then would lose what was typed. `disabled` also hides a panel that was open.
export function Menu({ label, children, disabled = false }: { label: string; children: ReactNode; disabled?: boolean }) {
  const [place, setPlace] = useState<Place | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const open = place !== null && !disabled;

  useEffect(() => {
    if (!open) return;
    const close = () => setPlace(null);
    const onPointer = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) close();
    };
    // Capture phase, so the menu (on top) takes Escape before the result panel behind it does.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      // The focused field inside is about to go: keep the keyboard user's place on the button.
      if (root.current?.contains(document.activeElement)) button.current?.focus();
      close();
    };
    let width = window.innerWidth;
    const onResize = () => {
      if (window.innerWidth === width) return;
      width = window.innerWidth;
      const rect = button.current?.getBoundingClientRect();
      // A button hidden at the new width has no place to hang the panel from: close it.
      setPlace(rect && rect.width > 0 ? placeMenu(rect, width) : null);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  const toggle = () => {
    const rect = button.current?.getBoundingClientRect();
    setPlace(open || !rect ? null : placeMenu(rect, window.innerWidth));
  };

  return (
    <div ref={root}>
      <IconButton ref={button} label={label} round aria-expanded={open} onClick={toggle} disabled={disabled}>
        <MoreHorizontal size={20} />
      </IconButton>
      {open && place && (
        <div className={styles.panel} role="group" aria-label={label} style={{ top: place.top, left: place.left, width: place.width }}>
          {children}
        </div>
      )}
    </div>
  );
}
