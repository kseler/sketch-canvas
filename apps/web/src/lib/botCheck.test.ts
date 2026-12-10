// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reportProblem = vi.hoisted(() => vi.fn());
vi.mock('./report', () => ({ reportProblem }));

// The module keeps the site key and the loaded script between calls: a fresh copy per test.
async function load() {
  vi.resetModules();
  return import('./botCheck');
}
const config = (siteKey: string | null) => vi.fn(async () => new Response(JSON.stringify({ turnstileSiteKey: siteKey })));

// Stands in for Cloudflare's script: "loads" as soon as it is added, then calls back as told.
function fakeTurnstile(outcome: 'token' | 'error') {
  const remove = vi.fn();
  const render = vi.fn((_box: HTMLElement, options: Record<string, (value?: string) => void>) => {
    queueMicrotask(() => (outcome === 'token' ? options.callback!('tok-123') : options['error-callback']!()));
    return 'widget-1';
  });
  vi.spyOn(document.head, 'append').mockImplementation((el) => {
    window.turnstile = { render, remove };
    queueMicrotask(() => (el as HTMLScriptElement).onload?.(new Event('load')));
  });
  return { render, remove };
}

beforeEach(() => {
  reportProblem.mockClear();
  delete window.turnstile;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('getBotToken', () => {
  it('loads nothing and answers null when the checks are off on the server', async () => {
    vi.stubGlobal('fetch', config(null));
    const append = vi.spyOn(document.head, 'append');
    const { getBotToken } = await load();
    expect(await getBotToken('room')).toBeNull();
    expect(append).not.toHaveBeenCalled();
  });

  it("runs the challenge with the site key and the action, and cleans up after it", async () => {
    vi.stubGlobal('fetch', config('site-key'));
    const t = fakeTurnstile('token');
    const { getBotToken } = await load();
    expect(await getBotToken('generate')).toBe('tok-123');
    expect(t.render).toHaveBeenCalledWith(expect.any(HTMLElement), expect.objectContaining({ sitekey: 'site-key', action: 'generate', appearance: 'interaction-only' }));
    expect(t.remove).toHaveBeenCalledWith('widget-1');
    expect(document.body.children).toHaveLength(0); // the box for the checkbox is gone too
  });

  it('rejects when the challenge fails, and still cleans up', async () => {
    vi.stubGlobal('fetch', config('site-key'));
    const t = fakeTurnstile('error');
    const { getBotToken } = await load();
    await expect(getBotToken('room')).rejects.toThrow();
    expect(t.remove).toHaveBeenCalled();
    expect(document.body.children).toHaveLength(0);
  });

  it('rejects when the server cannot say whether checks are on, and asks again next time', async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('offline')).mockResolvedValue(new Response(JSON.stringify({ turnstileSiteKey: null })));
    vi.stubGlobal('fetch', fetchMock);
    const { getBotToken } = await load();
    await expect(getBotToken('room')).rejects.toThrow();
    expect(await getBotToken('room')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('ignores a site key that does not look like one', async () => {
    vi.stubGlobal('fetch', config('<script>'));
    const { getBotToken } = await load();
    expect(await getBotToken('room')).toBeNull();
  });
});

describe('getBotToken problem reports', () => {
  afterEach(() => vi.useRealTimers());

  it('reports nothing when the challenge passes, or when the checks are off', async () => {
    vi.stubGlobal('fetch', config('site-key'));
    fakeTurnstile('token');
    const { getBotToken } = await load();
    await getBotToken('room');
    vi.stubGlobal('fetch', config(null));
    expect(await (await load()).getBotToken('room')).toBeNull();
    expect(reportProblem).not.toHaveBeenCalled();
  });

  it('reports turnstile-blocked when the script cannot be loaded (an ad blocker), and rejects', async () => {
    vi.stubGlobal('fetch', config('site-key'));
    vi.spyOn(document.head, 'append').mockImplementation((el) => {
      queueMicrotask(() => (el as HTMLScriptElement).onerror?.(new Event('error')));
    });
    const { getBotToken } = await load();
    await expect(getBotToken('room')).rejects.toThrow('Turnstile did not load');
    expect(reportProblem.mock.calls).toEqual([['turnstile-blocked']]);
    expect(document.body.children).toHaveLength(0);
  });

  it('reports turnstile-blocked when the script loads but gives no turnstile object', async () => {
    vi.stubGlobal('fetch', config('site-key'));
    vi.spyOn(document.head, 'append').mockImplementation((el) => {
      queueMicrotask(() => (el as HTMLScriptElement).onload?.(new Event('load')));
    });
    const { getBotToken } = await load();
    await expect(getBotToken('room')).rejects.toThrow('Turnstile did not load');
    expect(reportProblem.mock.calls).toEqual([['turnstile-blocked']]);
  });

  it('tries the script again on the next call after it failed to load', async () => {
    vi.stubGlobal('fetch', config('site-key'));
    const append = vi.spyOn(document.head, 'append').mockImplementation((el) => {
      queueMicrotask(() => (el as HTMLScriptElement).onerror?.(new Event('error')));
    });
    const { getBotToken } = await load();
    await expect(getBotToken('room')).rejects.toThrow();
    await expect(getBotToken('room')).rejects.toThrow();
    expect(append).toHaveBeenCalledTimes(2);
  });

  it('reports turnstile-failed when the challenge errors', async () => {
    vi.stubGlobal('fetch', config('site-key'));
    fakeTurnstile('error');
    const { getBotToken } = await load();
    await expect(getBotToken('room')).rejects.toThrow('Bot check failed');
    expect(reportProblem.mock.calls).toEqual([['turnstile-failed']]);
  });

  it('reports turnstile-failed when the token expires before it is used', async () => {
    vi.stubGlobal('fetch', config('site-key'));
    const render = vi.fn((_box: HTMLElement, options: Record<string, () => void>) => {
      queueMicrotask(() => options['expired-callback']!());
      return 'w';
    });
    vi.spyOn(document.head, 'append').mockImplementation((el) => {
      window.turnstile = { render, remove: vi.fn() };
      queueMicrotask(() => (el as HTMLScriptElement).onload?.(new Event('load')));
    });
    const { getBotToken } = await load();
    await expect(getBotToken('room')).rejects.toThrow('Bot check expired');
    expect(reportProblem.mock.calls).toEqual([['turnstile-failed']]);
  });

  it('reports turnstile-failed when the challenge never finishes, and cleans up', async () => {
    vi.stubGlobal('fetch', config('site-key'));
    const remove = vi.fn();
    vi.spyOn(document.head, 'append').mockImplementation((el) => {
      window.turnstile = { render: () => 'w', remove };
      queueMicrotask(() => (el as HTMLScriptElement).onload?.(new Event('load')));
    });
    const { getBotToken } = await load();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = expect(getBotToken('room')).rejects.toThrow('Bot check timed out');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await result;
    expect(reportProblem.mock.calls).toEqual([['turnstile-failed']]);
    expect(remove).toHaveBeenCalledWith('w');
  });

  it('rejects at once when turnstile.render throws, reports once, and a later timer adds no second report', async () => {
    vi.stubGlobal('fetch', config('site-key'));
    const remove = vi.fn();
    vi.spyOn(document.head, 'append').mockImplementation((el) => {
      window.turnstile = {
        render: () => {
          throw new Error('bad key');
        },
        remove,
      };
      queueMicrotask(() => (el as HTMLScriptElement).onload?.(new Event('load')));
    });
    const { getBotToken } = await load();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // No timers advanced yet: the rejection must not wait for the 60 s timeout.
    await expect(getBotToken('room')).rejects.toThrow('Bot check failed');
    expect(reportProblem.mock.calls).toEqual([['turnstile-failed']]);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(reportProblem.mock.calls).toEqual([['turnstile-failed']]);
    expect(remove).not.toHaveBeenCalled(); // no widget was created
    expect(document.body.children).toHaveLength(0);
  });

  it('removes a script element that failed to load from <head>, and adds a new one on retry', async () => {
    vi.stubGlobal('fetch', config('site-key'));
    const scripts = () => document.head.querySelectorAll('script');
    const before = scripts().length;
    const { getBotToken } = await load();
    const first = getBotToken('room');
    await vi.waitFor(() => expect(scripts().length).toBe(before + 1));
    const el = scripts()[before]!;
    el.onerror?.(new Event('error'));
    await expect(first).rejects.toThrow('Turnstile did not load');
    expect(scripts().length).toBe(before);
    expect(document.head.contains(el)).toBe(false);

    const second = getBotToken('room');
    await vi.waitFor(() => expect(scripts().length).toBe(before + 1));
    const retry = scripts()[before]!;
    expect(retry).not.toBe(el);
    retry.onerror?.(new Event('error'));
    await expect(second).rejects.toThrow();
    expect(scripts().length).toBe(before);
  });
});
