// Bot checks with Cloudflare Turnstile (the server side is apps/server/src/botCheck.ts). Before a new
// room or a Generate, the page asks Turnstile for a token and sends it along; the server checks it
// with Cloudflare. The challenge is usually invisible; Turnstile shows a checkbox (bottom of the
// screen) only when it isn't sure. With the checks off on the server (no keys, e.g. in
// development), nothing is loaded and every call here answers null.
import { reportProblem } from './report';

export type BotAction = 'room' | 'generate';

const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
// Long enough to tick a checkbox; a challenge that never finishes must not hang the button.
const TOKEN_TIMEOUT_MS = 60_000;

type Turnstile = {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  remove(widgetId: string): void;
};
declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

// The public site key from the server (GET /api/config), or null when the checks are off. Asked once;
// a failed answer is asked again next time.
let siteKey: Promise<string | null> | null = null;
export function turnstileSiteKey(): Promise<string | null> {
  siteKey ??= fetch('/api/config')
    .then((res) => (res.ok ? (res.json() as Promise<unknown>) : Promise.reject(new Error(`HTTP ${res.status}`))))
    .then((body) => {
      const key = (body as { turnstileSiteKey?: unknown } | null)?.turnstileSiteKey;
      return typeof key === 'string' && /^[\w-]{1,100}$/.test(key) ? key : null;
    })
    .catch((error: unknown) => {
      siteKey = null;
      throw error;
    });
  return siteKey;
}

let script: Promise<Turnstile> | null = null;
function loadTurnstile(): Promise<Turnstile> {
  script ??= new Promise<Turnstile>((resolve, reject) => {
    const el = document.createElement('script');
    el.src = SCRIPT_URL;
    el.async = true;
    // Blocked (an ad blocker, a strict network) or broken: reported, so it shows on the server.
    const failed = () => {
      script = null; // try again next time
      el.remove(); // a retry adds a fresh one
      reportProblem('turnstile-blocked');
      reject(new Error('Turnstile did not load'));
    };
    el.onload = () => (window.turnstile ? resolve(window.turnstile) : failed());
    el.onerror = failed;
    document.head.append(el);
  });
  return script;
}

// A token for one action, or null when the checks are off. Rejects if the challenge fails, times
// out or can't load: the caller says "try again".
export async function getBotToken(action: BotAction): Promise<string | null> {
  const key = await turnstileSiteKey();
  if (key === null) return null;
  const turnstile = await loadTurnstile();
  // Where Turnstile draws its checkbox if it needs one; removed again with the widget.
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:1000';
  document.body.append(box);
  let widget: string | null = null;
  try {
    return await new Promise<string>((resolve, reject) => {
      // A failed, expired or unfinished challenge: reported (once per page load), then rejected.
      const fail = (message: string) => {
        reportProblem('turnstile-failed');
        reject(new Error(message));
      };
      const timer = setTimeout(() => fail('Bot check timed out'), TOKEN_TIMEOUT_MS);
      const done = (fn: () => void) => {
        clearTimeout(timer);
        fn();
      };
      try {
        widget = turnstile.render(box, {
          sitekey: key,
          action,
          appearance: 'interaction-only',
          callback: (token: string) => done(() => resolve(token)),
          'error-callback': () => done(() => fail('Bot check failed')),
          'expired-callback': () => done(() => fail('Bot check expired')),
        });
      } catch {
        // Turnstile refused to start (a bad key, a half-loaded script): fail now, and stop the
        // timer so it can't send a second, false report a minute later.
        done(() => fail('Bot check failed'));
      }
    });
  } finally {
    if (widget !== null) turnstile.remove(widget);
    box.remove();
  }
}
