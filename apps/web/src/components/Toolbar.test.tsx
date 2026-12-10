// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UndoState } from '../hooks/useUndo';
import { SIZES, type Size } from '../lib/tools';
import type { Tool } from '../types';
import { Toolbar } from './Toolbar';

afterEach(cleanup);

function setup(over: { tool?: Tool; size?: Size; undo?: Partial<UndoState> } = {}) {
  const props = {
    tool: over.tool ?? 'eraser',
    color: '#111111',
    size: over.size ?? 4,
    onTool: vi.fn(),
    onColor: vi.fn(),
    onSize: vi.fn(),
    onClear: vi.fn(),
    undo: { canUndo: false, canRedo: false, undo: vi.fn(), redo: vi.fn(), ...over.undo },
  };
  render(<Toolbar {...props} />);
  return props;
}

describe('Toolbar', () => {
  it('has no Select button', () => {
    setup();
    expect(screen.queryByRole('button', { name: /select/i })).toBeNull();
  });

  it('Thicker and Thinner step the size through 2, 4, 6, 8, 10', () => {
    expect([...SIZES]).toEqual([2, 4, 6, 8, 10]);
    const p = setup({ size: 4 });
    fireEvent.click(screen.getByRole('button', { name: 'Thicker' }));
    expect(p.onSize).toHaveBeenLastCalledWith(6);
    fireEvent.click(screen.getByRole('button', { name: 'Thinner' }));
    expect(p.onSize).toHaveBeenLastCalledWith(2);
  });

  it('disables Thinner at the smallest size and Thicker at the largest', () => {
    cleanup();
    setup({ size: 2 });
    expect((screen.getByRole<HTMLButtonElement>('button', { name: 'Thinner' })).disabled).toBe(true);
    cleanup();
    setup({ size: 10 });
    expect((screen.getByRole<HTMLButtonElement>('button', { name: 'Thicker' })).disabled).toBe(true);
  });

  it('the color picker passes the picked color in lowercase and switches to the pen', () => {
    const p = setup({ tool: 'eraser' });
    const input = screen.getByLabelText<HTMLInputElement>('Pick any color');
    expect(input.type).toBe('color');
    fireEvent.change(input, { target: { value: '#AABBCC' } });
    expect(p.onColor).toHaveBeenCalledWith('#aabbcc');
    expect(p.onTool).toHaveBeenCalledWith('pen');
  });

  it('a preset swatch also switches to the pen', () => {
    const p = setup({ tool: 'eraser' });
    fireEvent.click(screen.getByRole('button', { name: 'Red' }));
    expect(p.onColor).toHaveBeenCalledWith('#e03131');
    expect(p.onTool).toHaveBeenCalledWith('pen');
  });

  it('Undo and Redo are disabled when there is nothing to undo or redo', () => {
    const p = setup();
    const undo = screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' });
    const redo = screen.getByRole<HTMLButtonElement>('button', { name: 'Redo' });
    expect(undo.disabled).toBe(true);
    expect(redo.disabled).toBe(true);
    fireEvent.click(undo);
    fireEvent.click(redo);
    expect(p.undo.undo).not.toHaveBeenCalled();
    expect(p.undo.redo).not.toHaveBeenCalled();
  });

  it('Undo and Redo call their handlers when available', () => {
    const p = setup({ undo: { canUndo: true, canRedo: true } });
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(p.undo.undo).toHaveBeenCalledTimes(1);
    expect(p.undo.redo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
    expect(p.undo.redo).toHaveBeenCalledTimes(1);
  });

  it('enables Undo while Redo stays disabled when only canUndo is true', () => {
    setup({ undo: { canUndo: true } });
    expect((screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' })).disabled).toBe(false);
    expect((screen.getByRole<HTMLButtonElement>('button', { name: 'Redo' })).disabled).toBe(true);
  });
});

describe('Toolbar on phones: Result and Generate', () => {
  const base = {
    tool: 'pen' as Tool,
    color: '#111111',
    size: 4 as Size,
    onTool: vi.fn(),
    onColor: vi.fn(),
    onSize: vi.fn(),
    onClear: vi.fn(),
    undo: { canUndo: false, canRedo: false, undo: vi.fn(), redo: vi.fn() },
  };

  it('shows the actions it is given (TopBar hides its own copy on phones)', () => {
    const onGenerate = vi.fn();
    render(<Toolbar {...base} actions={<button onClick={onGenerate}>Generate</button>} />);
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    expect(onGenerate).toHaveBeenCalled();
  });

  it('shows no actions when none are given', () => {
    render(<Toolbar {...base} />);
    expect(screen.queryByRole('button', { name: 'Generate' })).toBeNull();
  });
});
