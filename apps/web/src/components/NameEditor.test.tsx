// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NameEditor } from './NameEditor';

afterEach(cleanup);

describe('NameEditor', () => {
  it('labels the button and the field "Your name" by default', () => {
    render(<NameEditor name="Blue Fox" onRename={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Your name: Blue Fox. Rename' }));
    expect(screen.getByLabelText('Your name')).toBeTruthy();
  });

  it('uses the label prop for the button and the field', () => {
    render(<NameEditor name="Sunny Harbor" label="Room name" onRename={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Room name: Sunny Harbor. Rename' }));
    expect(screen.getByLabelText('Room name')).toBeTruthy();
  });

  it('saves on Enter, cancels on Escape, and ignores an invisible name', () => {
    const onRename = vi.fn();
    render(<NameEditor name="Old" onRename={onRename} />);
    const open = () => fireEvent.click(screen.getByRole('button'));
    open();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'New' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(onRename).toHaveBeenCalledWith('New');
    open();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Nope' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(onRename).toHaveBeenCalledTimes(1);
    open();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '​' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(onRename).toHaveBeenCalledTimes(1);
  });
});
