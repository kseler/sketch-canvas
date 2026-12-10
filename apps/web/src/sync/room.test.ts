// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { reportProblem, FakeProvider } = vi.hoisted(() => {
  // A stand-in for y-websocket's provider: only what room.ts uses. Tests fire its events by hand.
  class FakeProvider {
    static last: FakeProvider;
    handlers = new Map<string, Array<(arg: never) => void>>();
    awareness = {};
    shouldConnect = true;
    wsconnected = false;
    synced = false;
    disconnect = vi.fn();
    destroy = vi.fn();
    constructor(..._args: unknown[]) {
      FakeProvider.last = this;
    }
    on(event: string, handler: (arg: never) => void) {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    }
    emit(event: string, arg: unknown) {
      this.handlers.get(event)?.forEach((handler) => handler(arg as never));
    }
  }
  return { reportProblem: vi.fn(), FakeProvider };
});
vi.mock('../lib/report', () => ({ reportProblem }));
vi.mock('y-websocket', () => ({ WebsocketProvider: FakeProvider }));

import { DROPS_BEFORE_REPORT, joinRoom, UNREACHABLE_AFTER_MS, type Room } from './room';

let room: Room | undefined;
const join = () => (room = joinRoom('room-abc'));
const connected = () => FakeProvider.last.emit('status', { status: 'connected' });
const lost = (code = 1006) => FakeProvider.last.emit('connection-close', { code });

beforeEach(() => {
  vi.useFakeTimers();
  reportProblem.mockClear();
});
afterEach(() => {
  room?.destroy();
  room = undefined;
  vi.useRealTimers();
});

describe('joinRoom: ws-unreachable', () => {
  it('reports once when no connection was made UNREACHABLE_AFTER_MS after joining', () => {
    join();
    vi.advanceTimersByTime(UNREACHABLE_AFTER_MS - 1);
    expect(reportProblem).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(reportProblem.mock.calls).toEqual([['ws-unreachable']]);
  });

  it('does not report when the connection was made in time', () => {
    join();
    connected();
    vi.advanceTimersByTime(UNREACHABLE_AFTER_MS * 2);
    expect(reportProblem).not.toHaveBeenCalled();
  });

  it('still reports when the status only moves between connecting and disconnected', () => {
    join();
    FakeProvider.last.emit('status', { status: 'connecting' });
    FakeProvider.last.emit('status', { status: 'disconnected' });
    vi.advanceTimersByTime(UNREACHABLE_AFTER_MS);
    expect(reportProblem).toHaveBeenCalledWith('ws-unreachable');
  });

  it('does not report when the server closed the room on purpose (it did answer)', () => {
    join();
    lost(4001); // room full
    vi.advanceTimersByTime(UNREACHABLE_AFTER_MS);
    expect(reportProblem).not.toHaveBeenCalled();
  });

  it('does not report after the room is destroyed (the timer is cleared)', () => {
    join().destroy();
    vi.advanceTimersByTime(UNREACHABLE_AFTER_MS * 2);
    expect(reportProblem).not.toHaveBeenCalled();
  });
});

describe('joinRoom: reconnect-loop', () => {
  it('reports once at DROPS_BEFORE_REPORT unexpected closes after having connected, and not before', () => {
    join();
    connected();
    for (let i = 0; i < DROPS_BEFORE_REPORT - 1; i += 1) lost();
    expect(reportProblem).not.toHaveBeenCalled();
    lost();
    expect(reportProblem.mock.calls).toEqual([['reconnect-loop']]);
    lost();
    lost();
    expect(reportProblem).toHaveBeenCalledTimes(1); // the counter has passed the mark: no more calls from here
  });

  it('counts only consecutive losses: a successful connection in between starts the count again', () => {
    join();
    connected();
    for (let i = 0; i < DROPS_BEFORE_REPORT - 1; i += 1) lost();
    connected();
    for (let i = 0; i < DROPS_BEFORE_REPORT - 1; i += 1) lost();
    expect(reportProblem).not.toHaveBeenCalled();
  });

  it('does not count closes before the first connection (that is ws-unreachable, not a loop)', () => {
    join();
    for (let i = 0; i < DROPS_BEFORE_REPORT * 2; i += 1) lost();
    expect(reportProblem).not.toHaveBeenCalledWith('reconnect-loop');
  });

  it('does not count a close the server chose (our own 4xxx codes, or 1009 too big)', () => {
    join();
    connected();
    for (let i = 0; i < DROPS_BEFORE_REPORT * 2; i += 1) lost(4003);
    expect(reportProblem).not.toHaveBeenCalled();
  });

  it('does not count closes after the server closed the room for good', () => {
    join();
    connected();
    lost(4006);
    for (let i = 0; i < DROPS_BEFORE_REPORT * 2; i += 1) lost();
    expect(reportProblem).not.toHaveBeenCalled();
  });

  it('counts a normal close without a code like any unexpected close', () => {
    join();
    connected();
    for (let i = 0; i < DROPS_BEFORE_REPORT; i += 1) FakeProvider.last.emit('connection-close', null);
    expect(reportProblem.mock.calls).toEqual([['reconnect-loop']]);
  });
});

describe('joinRoom: server closes still work', () => {
  it('records why the server closed the room, tells listeners and stops reconnecting', async () => {
    join();
    const listener = vi.fn();
    room!.subscribeClosed(listener);
    lost(4001);
    expect(room!.closed()).toMatchObject({ newRoomHelps: true });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(FakeProvider.last.shouldConnect).toBe(false);
    await Promise.resolve();
    expect(FakeProvider.last.disconnect).toHaveBeenCalled();
  });
});

describe('joinRoom: connection', () => {
  const provider = () => FakeProvider.last;
  const online = () => {
    provider().wsconnected = true;
    provider().emit('status', { status: 'connected' });
    provider().synced = true;
    provider().emit('sync', true);
  };
  const offline = () => {
    provider().wsconnected = false;
    provider().synced = false;
    provider().emit('status', { status: 'disconnected' });
  };

  it('is connecting until the first sync, even once the socket is open', () => {
    join();
    expect(room?.connection()).toBe('connecting');
    provider().wsconnected = true;
    provider().emit('status', { status: 'connected' });
    expect(room?.connection()).toBe('connecting');
    provider().synced = true;
    provider().emit('sync', true);
    expect(room?.connection()).toBe('online');
  });

  it('goes reconnecting when the connection drops, and online again only once synced again', () => {
    join();
    online();
    offline();
    expect(room?.connection()).toBe('reconnecting');
    provider().wsconnected = true;
    provider().emit('status', { status: 'connected' });
    expect(room?.connection()).toBe('reconnecting');
    provider().synced = true;
    provider().emit('sync', true);
    expect(room?.connection()).toBe('online');
  });

  it('tells subscribers about each change, and only about changes', () => {
    join();
    const listener = vi.fn();
    room?.subscribeClosed(listener);
    online();
    offline();
    offline();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
