// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { ResultPanel } from './ResultPanel';

// jsdom has no ResizeObserver; the dot grid uses one to fit the frame (hooks/useElementSize.ts).
globalThis.ResizeObserver ??= class {
  observe() {}
  disconnect() {}
  unobserve() {}
};

const props = () => ({
  open: true,
  images: new Y.Doc().getArray<unknown>('images'),
  busy: false,
  status: '',
  failed: false,
  canRegenerate: true,
  onRegenerate: vi.fn(),
  onClose: vi.fn(),
});

afterEach(cleanup);

describe('ResultPanel actions', () => {
  it('shows Stop instead of Regenerate while busy with onStop, and Stop calls onStop only', () => {
    const onStop = vi.fn();
    const p = props();
    render(<ResultPanel {...p} busy onStop={onStop} />);
    expect(screen.queryByRole('button', { name: /Regenerate|Try again/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(p.onRegenerate).not.toHaveBeenCalled();
  });

  it('shows Regenerate, not Stop, while busy without onStop (a tab that did not start the job)', () => {
    render(<ResultPanel {...props()} busy canRegenerate={false} />);
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Regenerate/ }).disabled).toBe(true);
  });

  it('shows Regenerate, not Stop, when not busy even if onStop is set (a stale handler)', () => {
    const p = props();
    render(<ResultPanel {...p} onStop={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Regenerate/ }));
    expect(p.onRegenerate).toHaveBeenCalledTimes(1);
  });

  it('labels the button Try again after a failure', () => {
    render(<ResultPanel {...props()} failed />);
    expect(screen.getByRole('button', { name: /Try again/ })).toBeTruthy();
  });
});

describe('ResultPanel cost meter', () => {
  it('shows the room budget as a bar with a percentage, and no dollars', () => {
    render(<ResultPanel {...props()} budgetUsed={11} />);
    expect(screen.getByText('11% used')).toBeTruthy();
    expect(screen.queryByText(/\$/)).toBeNull();
    const bar = screen.getByRole('progressbar', { name: /Room budget today/ });
    expect(bar.getAttribute('aria-valuenow')).toBe('11');
  });

  it('hides it while a job runs', () => {
    render(<ResultPanel {...props()} busy budgetUsed={11} />);
    expect(screen.queryByRole('progressbar')).toBeNull();
  });
});
