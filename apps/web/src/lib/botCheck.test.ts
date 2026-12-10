// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
