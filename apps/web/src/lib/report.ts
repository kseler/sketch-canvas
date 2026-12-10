// Problems only the browser sees, reported to the server's counters (POST /api/client-events, the
// server's telemetry.ts). Only a reason from this fixed list is sent: no message, no stack, no
// room id. Each reason at most once per page load, so a tab stuck in a loop sends one report.
// If the server itself can't be reached, the report is lost too: the server's own counters and
// logs are what show that.
export type ClientProblem = 'ws-unreachable' | 'reconnect-loop' | 'turnstile-blocked' | 'turnstile-failed' | 'js-error';

const sent = new Set<ClientProblem>();

export function reportProblem(reason: ClientProblem): void {
  if (sent.has(reason)) return;
  sent.add(reason);
  try {
    // keepalive: still sent if the page is closing.
    void fetch('/api/client-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // A report must never break the page.
  }
}

// Reports the page's own uncaught errors (React 19 reports render errors here too). Errors from
// other sites' scripts (Turnstile's) reach the page without an Error object and are left out.
export function reportUncaughtErrors(target: Window = window): void {
  target.addEventListener('error', (event) => {
    if (event.error instanceof Error) reportProblem('js-error');
  });
  target.addEventListener('unhandledrejection', () => reportProblem('js-error'));
}

// For tests: forget what was sent.
export function resetReports(): void {
  sent.clear();
}
