// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';

// jsdom can't draw on a canvas; the brush strokes just don't run here.
beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  history.replaceState(null, '', '/');
});

describe('App without a room in the URL', () => {
  it.each([
    ['no hash', '/'],
    ['an id that cannot be a room', '/#BAD id!'],
  ])('shows the landing page for %s, and makes no room', (_label, url) => {
    history.replaceState(null, '', url);
    render(<App />);
    expect(screen.getByRole('button', { name: 'Start drawing' })).toBeTruthy();
    expect(screen.queryByRole('toolbar', { name: 'Drawing tools' })).toBeNull();
    expect(location.hash).toBe('');
  });
});
