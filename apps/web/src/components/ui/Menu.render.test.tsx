// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Menu } from './Menu';

afterEach(cleanup);

const menu = (disabled: boolean) => (
  <Menu label="More" disabled={disabled}>
    <p>Menu content</p>
  </Menu>
);

describe('Menu disabled', () => {
  it('hides a panel that was open and turns the button off (the room closed meanwhile)', () => {
    const { rerender } = render(menu(false));
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByText('Menu content')).toBeTruthy();
    rerender(menu(true));
    expect(screen.queryByText('Menu content')).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'More' }).disabled).toBe(true);
  });
});
