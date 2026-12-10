import {
  Eraser,
  Maximize,
  Minimize,
  Minus,
  MoveUpRight,
  Pencil,
  Plus,
  Redo2,
  Square,
  Trash2,
  Type,
  Undo2,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useFullscreen } from '../hooks/useFullscreen';
import type { UndoState } from '../hooks/useUndo';
import { COLOR_NAMES, COLORS, SIZES, stepSize, type Size } from '../lib/tools';
import type { Tool } from '../types';
import { IconButton, SOON } from './ui/Button';
import styles from './Toolbar.module.css';

type Props = {
  tool: Tool;
  color: string;
  size: Size;
  onTool: (tool: Tool) => void;
  onColor: (color: string) => void;
  onSize: (size: Size) => void;
  onClear: () => void;
  undo: UndoState;
  // Result and Generate (TopBar's GenerateActions): shown here only on phones, where the top bar
  // has no room for them.
  actions?: ReactNode;
};

const ICON = 20;

// The floating bar under the canvas. Text, rectangle and arrow are in the design but not built yet:
// shown, disabled, and left out on narrow windows. On phones it is a sheet across the bottom in three
// rows: colors; tools, line size, undo and redo; clear, fullscreen, and Result and Generate.
export function Toolbar({ tool, color, size, onTool, onColor, onSize, onClear, undo, actions }: Props) {
  const fullscreen = useFullscreen();
  // Picking a color means you want to draw, so it switches back to the pen.
  const pickColor = (c: string) => {
    onColor(c);
    onTool('pen');
  };
  // The last color chosen in the picker, shown on its swatch. Null until one is picked.
  const [custom, setCustom] = useState<string | null>(null);
  const customSelected = tool === 'pen' && custom !== null && color === custom && !COLORS.includes(color);

  return (
    <div className={styles.bar} role="toolbar" aria-label="Drawing tools">
      <div className={`${styles.group} ${styles.tools}`}>
        <IconButton label="Pen" aria-pressed={tool === 'pen'} onClick={() => onTool('pen')}>
          <Pencil size={ICON} />
        </IconButton>
        <IconButton label="Eraser" aria-pressed={tool === 'eraser'} onClick={() => onTool('eraser')}>
          <Eraser size={ICON} />
        </IconButton>
        <IconButton label={`Text (${SOON.toLowerCase()})`} disabled className={styles.placeholder}>
          <Type size={ICON} />
        </IconButton>
        <IconButton label={`Rectangle (${SOON.toLowerCase()})`} disabled className={styles.placeholder}>
          <Square size={ICON} />
        </IconButton>
        <IconButton label={`Arrow (${SOON.toLowerCase()})`} disabled className={styles.placeholder}>
          <MoveUpRight size={ICON} />
        </IconButton>
      </div>

      <div className={styles.separator} aria-hidden="true" />

      <div className={styles.stepper} role="group" aria-label="Line size">
        <IconButton label="Thinner" onClick={() => onSize(stepSize(size, -1))} disabled={size === SIZES[0]}>
          <Minus size={18} />
        </IconButton>
        <output className={styles.size} aria-live="polite" aria-label={`Size ${size}`}>
          {size}
        </output>
        <IconButton label="Thicker" onClick={() => onSize(stepSize(size, 1))} disabled={size === SIZES[SIZES.length - 1]}>
          <Plus size={18} />
        </IconButton>
      </div>

      <div className={styles.separator} aria-hidden="true" />

      <div className={`${styles.group} ${styles.colors}`} role="group" aria-label="Colors">
        {COLORS.map((c) => {
          const selected = tool === 'pen' && c === color;
          return (
            <button
              key={c}
              type="button"
              className={styles.swatch}
              style={{ background: c }}
              aria-label={COLOR_NAMES[c] ?? c}
              title={COLOR_NAMES[c] ?? c}
              aria-pressed={selected}
              onClick={() => pickColor(c)}
            />
          );
        })}
        {/* Any other color: the browser's own color picker, behind a swatch showing the last pick. */}
        <label
          className={`${styles.swatch} ${styles.picker}`}
          style={custom ? { background: custom } : undefined}
          title="Pick any color"
          data-selected={customSelected}
        >
          <input
            type="color"
            className={styles.pickerInput}
            aria-label="Pick any color"
            value={custom ?? '#7048e8'}
            onChange={(e) => {
              // Always #rrggbb: browsers give a color input no other value.
              const c = e.target.value.toLowerCase();
              setCustom(c);
              pickColor(c);
            }}
          />
        </label>
      </div>

      <div className={styles.separator} aria-hidden="true" />

      <div className={`${styles.group} ${styles.history}`}>
        <IconButton label="Undo" title="Undo (Ctrl+Z)" onClick={undo.undo} disabled={!undo.canUndo}>
          <Undo2 size={ICON} />
        </IconButton>
        <IconButton label="Redo" title="Redo (Ctrl+Shift+Z)" onClick={undo.redo} disabled={!undo.canRedo}>
          <Redo2 size={ICON} />
        </IconButton>
      </div>

      <div className={styles.separator} aria-hidden="true" />

      <div className={`${styles.group} ${styles.canvasActions}`}>
        <IconButton label="Clear the canvas" onClick={onClear}>
          <Trash2 size={ICON} />
        </IconButton>
        <div className={styles.separator} aria-hidden="true" />
        <IconButton
          label={fullscreen.fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
          onClick={fullscreen.toggle}
          disabled={!fullscreen.supported}
        >
          {fullscreen.fullscreen ? <Minimize size={ICON} /> : <Maximize size={ICON} />}
        </IconButton>
      </div>

      {actions && <div className={styles.phoneActions}>{actions}</div>}
      {/* The lines between the rows on phones. */}
      <div className={`${styles.rowLine} ${styles.lineAfterColors}`} aria-hidden="true" />
      <div className={`${styles.rowLine} ${styles.lineAfterTools}`} aria-hidden="true" />
    </div>
  );
}
