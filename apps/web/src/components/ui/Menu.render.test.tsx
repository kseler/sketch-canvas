// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Menu, placeMenu } from './Menu';

const originalWidth = window.innerWidth;
beforeEach(() => {
  window.innerWidth = 1000;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 300, right: 400, bottom: 50, width: 100 } as DOMRect);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.innerWidth = originalWidth;
});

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

const resizeTo = (width: number, height: number) =>
  act(() => {
    window.innerWidth = width;
    window.innerHeight = height;
    window.dispatchEvent(new Event('resize'));
  });
const panel = () => screen.getByRole('group', { name: 'More' });

describe('Menu resize', () => {
  it('stays open when only the height changes (a phone keyboard opening must not lose typed text)', () => {
    render(menu(false));
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    const before = panel().style.left;
    resizeTo(1000, 300);
    expect(panel().style.left).toBe(before);
    expect(screen.getByText('Menu content')).toBeTruthy();
  });

  it('stays open when the width changes, and places the panel again for the new width', () => {
    render(menu(false));
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(panel().style.left).toBe(`${placeMenu({ left: 300, right: 400, bottom: 50 }, 1000).left}px`);
    resizeTo(300, 800);
    const expected = placeMenu({ left: 300, right: 400, bottom: 50 }, 300);
    expect(panel().style.left).toBe(`${expected.left}px`);
    expect(panel().style.width).toBe(`${expected.width}px`);
  });

  it('closes when the button is hidden at the new width (no box to hang the panel from)', () => {
    render(menu(false));
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 0, bottom: 0, width: 0 } as DOMRect);
    resizeTo(300, 800);
    expect(screen.queryByRole('group')).toBeNull();
  });
});

describe('Menu Escape', () => {
  it('closes and moves focus back to the button when focus was inside the panel', () => {
    render(
      <Menu label="More">
        <input aria-label="Name" />
      </Menu>,
    );
    const button = screen.getByRole('button', { name: 'More' });
    fireEvent.click(button);
    screen.getByLabelText('Name').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('group')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('closes on Escape without grabbing focus when focus was elsewhere', () => {
    render(
      <>
        <input aria-label="Other" />
        {menu(false)}
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    const other = screen.getByLabelText('Other');
    other.focus();
    fireEvent.keyDown(other, { key: 'Escape' });
    expect(screen.queryByRole('group')).toBeNull();
    expect(document.activeElement).toBe(other);
  });
});
