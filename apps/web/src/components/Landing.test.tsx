// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBotToken } from '../lib/botCheck';
import { isValidRoomId } from '../lib/roomId';
import { Landing } from './Landing';

vi.mock('../lib/botCheck', () => ({ getBotToken: vi.fn() }));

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
  it('makes a room only when Start drawing is clicked', async () => {
    vi.mocked(getBotToken).mockResolvedValue(null);
    history.replaceState(null, '', location.pathname);
    render(<Landing />);
    expect(location.hash).toBe('');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Start drawing' })));
    expect(isValidRoomId(location.hash.slice(1))).toBe(true);
  });

  it('says so, and stays, when the room could not be started', async () => {
    vi.mocked(getBotToken).mockRejectedValue(new Error('failed'));
    history.replaceState(null, '', location.pathname);
    render(<Landing />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Start drawing' })));
    expect(location.hash).toBe('');
    expect(screen.getByText('Could not start a room. Try again.')).toBeTruthy();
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
