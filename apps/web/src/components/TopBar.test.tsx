// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Connection } from '../sync/room';
import { GenerateActions, TopBar } from './TopBar';

afterEach(cleanup);

const bar = (closed: boolean, resultShown = false, connection: Connection = 'online') =>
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
      connection={connection}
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

describe('TopBar connection', () => {
  it('shows the head count when online, outside the announced status (joins and leaves are not read out)', () => {
    bar(false, false, 'online');
    expect(screen.getByText('0 online')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it.each([
    ['connecting', 'Connecting...'],
    ['reconnecting', 'Reconnecting...'],
  ] as const)('says %s instead of the head count, so nobody draws alone without knowing', (connection, text) => {
    bar(false, false, connection);
    expect(screen.getByRole('status').textContent).toBe(text);
  });

  it('keeps the head count in a closed room (the notice says what happened)', () => {
    bar(true, false, 'reconnecting');
    expect(screen.getByText('0 online')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('');
  });
});

describe('GenerateActions (in the top bar, and in the toolbar on phones)', () => {
  const result = (shown: boolean) => ({ shown, busy: false, unseen: false, onOpen: () => {} });

  it('shows Generate, and Result only once there is one', () => {
    const { rerender } = render(<GenerateActions result={result(false)} onGenerate={() => {}} canGenerate closed={false} />);
    expect(screen.queryByRole('button', { name: 'Result' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Generate' }).disabled).toBe(false);
    rerender(<GenerateActions result={result(true)} onGenerate={() => {}} canGenerate closed={false} />);
    expect(screen.getByRole('button', { name: 'Result' })).toBeTruthy();
  });

  it('turns both off in a closed room', () => {
    render(<GenerateActions result={result(true)} onGenerate={() => {}} canGenerate closed />);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Generate' }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Result' }).disabled).toBe(true);
  });
});
