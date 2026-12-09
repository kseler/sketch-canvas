// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrushStrokes } from './BrushStrokes';

// jsdom has no canvas drawing, no ResizeObserver and no real animation frames: stand-ins that record
// what the component asks for.
const disconnect = vi.fn();
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect = disconnect;
    },
  );
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 7));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  disconnect.mockClear();
});

const motion = (reduced: boolean) =>
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: reduced }) as MediaQueryList));

describe('BrushStrokes', () => {
  it('is decoration only: hidden from screen readers', () => {
    motion(false);
    const { container } = render(<BrushStrokes />);
    expect(container.querySelector('canvas')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('starts drawing, and stops (frame and resize watcher) when the landing page goes away', () => {
    motion(false);
    const { unmount } = render(<BrushStrokes />);
    expect(requestAnimationFrame).toHaveBeenCalled();
    unmount();
    expect(cancelAnimationFrame).toHaveBeenCalledWith(7);
    expect(disconnect).toHaveBeenCalled();
  });

  it('draws nothing for people who ask for reduced motion', () => {
    motion(true);
    render(<BrushStrokes />);
    expect(requestAnimationFrame).not.toHaveBeenCalled();
  });
});
