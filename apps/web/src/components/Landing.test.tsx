// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isValidRoomId } from '../lib/roomId';
import { Landing } from './Landing';

// jsdom can't draw on a canvas; the brush strokes just don't run here.
beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  history.replaceState(null, '', '#');
});

describe('Landing', () => {
  it('makes a room only when Start drawing is clicked', () => {
    history.replaceState(null, '', location.pathname);
    render(<Landing />);
    expect(location.hash).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Start drawing' }));
    expect(isValidRoomId(location.hash.slice(1))).toBe(true);
  });

  it('shows each example as a sketch and the picture made from it, from the bundled files', () => {
    render(<Landing />);
    const sources = screen.getAllByRole('img').map((img) => img.getAttribute('src'));
    expect(sources).toEqual([
      '/showcase/bridge-sketch.png',
      '/showcase/bridge-picture.jpg',
      '/showcase/house-sketch.png',
      '/showcase/house-picture.jpg',
      '/showcase/cat-sketch.png',
      '/showcase/cat-picture.jpg',
    ]);
  });
});
