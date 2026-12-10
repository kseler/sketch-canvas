// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { DOT_LENGTH } from '../lib/points';
import { MAX_STROKE_COORDS } from '../lib/strokes';
import type { Awareness } from '../sync/room';
import type { Stroke } from '../types';
import { Canvas } from './Canvas';

// Konva needs a real canvas, which jsdom does not have. The Stage becomes a plain element whose
// pointer props the tests call directly; the other Konva parts render nothing.
type Handler = (e: unknown) => void;
const stage = vi.hoisted(() => {
  const props: Record<string, unknown> = {};
  return { props };
});
vi.mock('react-konva', () => ({
  Stage: ({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) => {
    stage.props = props;
    return <div data-testid="stage">{children}</div>;
  },
  Layer: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Rect: () => null,
}));
vi.mock('./CursorsLayer', () => ({ CursorsLayer: () => null }));
vi.mock('./LiveStrokes', () => ({ LiveStrokes: () => null }));
vi.mock('./StrokeLine', () => ({ StrokeLine: () => null }));
// A size big enough that the canvas is shown at scale 1.
vi.mock('../hooks/useElementSize', () => ({ useElementSize: () => [{ current: null }, { width: 2000, height: 2000 }] }));

type Ev = { pointerId?: number; button?: number; isPrimary?: boolean; pointerType?: string };
// What Konva hands to the handlers: the DOM event plus a target that knows the pointer position.
function ev(x: number, y: number, { pointerId = 1, button = 0, isPrimary = true, pointerType = 'mouse' }: Ev = {}) {
  return { evt: { pointerId, button, isPrimary, pointerType }, target: { getStage: () => ({ getRelativePointerPosition: () => ({ x, y }), scaleX: () => 1 }) } };
}
const fire = (name: string, e: unknown) => act(() => (stage.props[name] as Handler)(e));

let awareness: Awareness;
let setLocalState: ReturnType<typeof vi.fn>;
let strokes: Y.Array<Stroke>;
const lastLive = () => (setLocalState.mock.calls.at(-1)?.[0] as { drawing: unknown } | undefined)?.drawing;

function mount(props: { tool?: 'pen' | 'eraser'; color?: string; width?: number } = {}) {
  render(<Canvas strokes={strokes} awareness={awareness} tool={props.tool ?? 'pen'} color={props.color ?? '#123456'} width={props.width ?? 4} />);
}

beforeEach(() => {
  setLocalState = vi.fn();
  awareness = { getLocalState: () => ({ user: 'me' }), setLocalState } as unknown as Awareness;
  strokes = new Y.Doc().getArray<Stroke>('strokes');
});
afterEach(cleanup);

describe('Canvas drawing', () => {
  it('pushes a finished stroke with its kind, tool, color and width', () => {
    mount({ tool: 'eraser', color: '#abcdef', width: 12 });
    fire('onPointerDown', ev(10, 10));
    fire('onPointerMove', ev(50, 60));
    fire('onPointerUp', ev(50, 60));
    expect(strokes.toArray()).toEqual([
      { kind: 'stroke', id: expect.any(String), tool: 'eraser', color: '#abcdef', width: 12, points: [10, 10, 50, 60] },
    ]);
  });

  it('turns a tap (press and release without moving) into a dot: [x, y, x + DOT_LENGTH, y]', () => {
    mount();
    fire('onPointerDown', ev(30, 40));
    fire('onPointerUp', ev(30, 40));
    expect(strokes.toArray().map((s) => s.points)).toEqual([[30, 40, 30 + DOT_LENGTH, 40]]);
  });

  it('ends the stroke exactly where the pen lifted, even when the last move was too close to keep', () => {
    mount();
    fire('onPointerDown', ev(0, 0));
    fire('onPointerMove', ev(100, 0));
    fire('onPointerMove', ev(100.5, 0)); // closer than the distance filter: dropped from the stroke
    fire('onPointerUp', ev(100.5, 0));
    expect(strokes.toArray()[0]!.points).toEqual([0, 0, 100, 0, 100.5, 0]);
  });

  it('clears the live copy others see when the stroke is finished', () => {
    mount();
    fire('onPointerDown', ev(1, 1));
    fire('onPointerUp', ev(1, 1));
    expect(lastLive()).toBeNull();
  });

  it('drops the stroke on pointercancel (the browser took the gesture over) and clears the live copy', () => {
    mount();
    fire('onPointerDown', ev(0, 0));
    fire('onPointerMove', ev(40, 40));
    fire('onPointerCancel', ev(40, 40));
    expect(strokes.length).toBe(0);
    expect(lastLive()).toBe(null);
    // Nothing is open any more: further moves draw nothing.
    fire('onPointerMove', ev(90, 90));
    fire('onPointerUp', ev(90, 90));
    expect(strokes.length).toBe(0);
  });

  it('keeps a pen stroke when a palm (a primary touch) lands meanwhile', () => {
    mount();
    fire('onPointerDown', ev(0, 0, { pointerType: 'pen' }));
    fire('onPointerMove', ev(40, 40, { pointerType: 'pen' }));
    fire('onPointerDown', ev(200, 200, { pointerId: 9, pointerType: 'touch' })); // the palm
    fire('onPointerMove', ev(80, 80, { pointerType: 'pen' }));
    fire('onPointerUp', ev(80, 80, { pointerType: 'pen' }));
    expect(strokes.toArray().map((s) => s.points)).toEqual([[0, 0, 40, 40, 80, 80]]);
  });

  it('shows a dot for a held tap right away, to this tab and to others', async () => {
    mount();
    fire('onPointerDown', ev(10, 20));
    // The live copy goes out through useLivePresence's throttle.
    await vi.waitFor(() => expect((lastLive() as { points: number[] } | undefined)?.points).toEqual([10, 20, 10 + DOT_LENGTH, 20]));
  });

  it('finishes the stroke when the pointer leaves the canvas, and hides the cursor', () => {
    mount();
    fire('onPointerDown', ev(0, 0));
    fire('onPointerMove', ev(40, 40));
    fire('onPointerLeave', ev(40, 40));
    expect(strokes.toArray().map((s) => s.points)).toEqual([[0, 0, 40, 40]]);
    expect(setLocalState).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: null }));
  });

  it('draws nothing when only hovering', () => {
    mount();
    fire('onPointerMove', ev(40, 40));
    fire('onPointerUp', ev(40, 40));
    expect(strokes.length).toBe(0);
  });
});

describe('Canvas which presses start a stroke', () => {
  it.each([
    ['a right-click (its release is swallowed by the context menu)', { button: 2 }],
    ['the middle button', { button: 1 }],
    ['a non-primary pointer (a second finger)', { isPrimary: false }],
  ])('ignores %s', (_label, change) => {
    mount();
    fire('onPointerDown', ev(10, 10, change));
    fire('onPointerMove', ev(80, 80, change));
    fire('onPointerUp', ev(80, 80, change));
    expect(strokes.length).toBe(0);
    expect(setLocalState).not.toHaveBeenCalledWith(expect.objectContaining({ drawing: expect.anything() }));
  });
});

describe('Canvas with several pointers', () => {
  it('ignores move, up and leave from another pointer while a stroke is being drawn', () => {
    mount();
    fire('onPointerDown', ev(0, 0, { pointerId: 1 }));
    fire('onPointerMove', ev(500, 500, { pointerId: 2 })); // a second finger does not bend the stroke
    fire('onPointerUp', ev(500, 500, { pointerId: 2 }));
    fire('onPointerLeave', ev(500, 500, { pointerId: 2 }));
    expect(strokes.length).toBe(0);
    fire('onPointerMove', ev(40, 40, { pointerId: 1 }));
    fire('onPointerUp', ev(40, 40, { pointerId: 1 }));
    expect(strokes.toArray().map((s) => s.points)).toEqual([[0, 0, 40, 40]]);
  });

  it('ignores a cancel from another pointer too', () => {
    mount();
    fire('onPointerDown', ev(0, 0, { pointerId: 1 }));
    fire('onPointerCancel', ev(5, 5, { pointerId: 2 }));
    expect(strokes.length).toBe(0);
  });

  it('finishes a stroke whose release was lost when a new main press arrives, then starts a new one', () => {
    mount();
    fire('onPointerDown', ev(0, 0, { pointerId: 1 }));
    fire('onPointerMove', ev(40, 40, { pointerId: 1 }));
    // No pointerup for pointer 1. A new press (another pointer id) arrives.
    fire('onPointerDown', ev(200, 200, { pointerId: 2 }));
    expect(strokes.toArray().map((s) => s.points)).toEqual([[0, 0, 40, 40]]);
    fire('onPointerMove', ev(260, 200, { pointerId: 2 }));
    fire('onPointerUp', ev(260, 200, { pointerId: 2 }));
    expect(strokes.toArray().map((s) => s.points)).toEqual([[0, 0, 40, 40], [200, 200, 260, 200]]);
  });
});

describe('Canvas stroke length limit', () => {
  it('stops extending a stroke at MAX_STROKE_COORDS', () => {
    mount();
    fire('onPointerDown', ev(0, 0));
    // 10 canvas units apart, so the distance filter keeps every point.
    for (let i = 1; i <= MAX_STROKE_COORDS / 2 + 50; i++) fire('onPointerMove', ev(i * 10, 0));
    fire('onPointerUp', ev(-1, -1)); // lifting without a move: no extra point either
    const points = strokes.toArray()[0]!.points;
    expect(points.length).toBe(MAX_STROKE_COORDS);
  });
});
