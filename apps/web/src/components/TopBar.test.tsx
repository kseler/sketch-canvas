// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { TopBar } from './TopBar';

afterEach(cleanup);

const bar = (closed: boolean, resultShown = false) =>
  render(
    <TopBar
      roomName="abc123"
      roomMeta={null}
      people={[]}
      onRename={() => {}}
      onGenerate={() => {}}
      canGenerate
      result={{ shown: resultShown, busy: false, unseen: false, onOpen: () => {} }}
      closed={closed}
    />,
  );
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

describe('TopBar in a room the server closed (expired, full...)', () => {
  it('turns off Copy link, Generate and the menu, and keeps Create room as the way on', () => {
    bar(true);
    expect(button('Copy link').disabled).toBe(true);
    expect(button('Generate').disabled).toBe(true);
    expect(button('More').disabled).toBe(true);
    expect(button('Create room').disabled).toBe(false);
  });

  it('turns off the Result button too (the panel is under the notice)', () => {
    bar(true, true);
    expect(button('Result').disabled).toBe(true);
  });

  it('leaves them on in an open room', () => {
    bar(false);
    expect(button('Copy link').disabled).toBe(false);
    expect(button('Generate').disabled).toBe(false);
    expect(button('More').disabled).toBe(false);
  });

  it('leaves the Result button on in an open room', () => {
    bar(false, true);
    expect(button('Result').disabled).toBe(false);
  });
});
