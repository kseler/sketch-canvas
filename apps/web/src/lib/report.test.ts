// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reportProblem, reportUncaughtErrors, resetReports, type ClientProblem } from './report';

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetReports();
  fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('reportProblem', () => {
  it('posts the reason, and only the reason, as JSON with keepalive so it survives a closing page', () => {
    reportProblem('ws-unreachable');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/client-events');
    expect(init.method).toBe('POST');
    expect(init.keepalive).toBe(true);
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body as string)).toEqual({ reason: 'ws-unreachable' });
  });

  it('sends each reason once per page load, however often it happens', () => {
    for (let i = 0; i < 10; i += 1) reportProblem('js-error');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends different reasons separately', () => {
    const reasons: ClientProblem[] = ['ws-unreachable', 'reconnect-loop', 'turnstile-blocked', 'turnstile-failed', 'js-error'];
    reasons.forEach(reportProblem);
    reasons.forEach(reportProblem);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).reason)).toEqual(reasons);
  });

  it('does not send a reason again after a failed send (the report is lost, not retried in a loop)', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'));
    reportProblem('js-error');
    await Promise.resolve();
    reportProblem('js-error');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('swallows a rejected request: no unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    fetchMock.mockRejectedValue(new TypeError('offline'));
    expect(() => reportProblem('js-error')).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('never throws, even when fetch throws at once', () => {
    fetchMock.mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => reportProblem('turnstile-blocked')).not.toThrow();
  });
});

describe('reportUncaughtErrors', () => {
  const sentReasons = () => fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).reason);

  it('reports js-error for a window error event that carries an Error', () => {
    const target = new EventTarget() as unknown as Window;
    reportUncaughtErrors(target);
    const event = new Event('error') as Event & { error: unknown };
    event.error = new TypeError('boom');
    target.dispatchEvent(event);
    expect(sentReasons()).toEqual(['js-error']);
  });

  it.each([
    ['no error object (another site\'s script)', undefined],
    ['a string', 'Script error.'],
    ['a plain object', { message: 'x' }],
    ['null', null],
  ])('ignores an error event with %s', (_label, error) => {
    const target = new EventTarget() as unknown as Window;
    reportUncaughtErrors(target);
    const event = new Event('error') as Event & { error: unknown };
    event.error = error;
    target.dispatchEvent(event);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports js-error for an unhandled promise rejection, whatever it was rejected with', () => {
    const target = new EventTarget() as unknown as Window;
    reportUncaughtErrors(target);
    target.dispatchEvent(new Event('unhandledrejection'));
    expect(sentReasons()).toEqual(['js-error']);
  });

  it('sends one report however many errors follow', () => {
    const target = new EventTarget() as unknown as Window;
    reportUncaughtErrors(target);
    for (let i = 0; i < 5; i += 1) target.dispatchEvent(new Event('unhandledrejection'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('listens on the real window by default', () => {
    reportUncaughtErrors();
    const event = new ErrorEvent('error', { error: new Error('x') });
    window.dispatchEvent(event);
    expect(sentReasons()).toEqual(['js-error']);
  });
});
