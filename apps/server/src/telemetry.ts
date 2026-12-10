import { createServer, type Server } from 'node:http';

// What the server counts, for the /metrics page (Prometheus text, read by Fly's metrics scraper)
// and for the log. Every event has a fixed name and one label (`reason`, `outcome` or `result`)
// whose values come from our own code, so the number of series stays small. Failures also write
// one log line, at most LOG_PER_MINUTE a minute per name and label, so a flood can't fill the log.

export const EVENTS = {
  // The room server (sync.ts).
  room_created: { label: null, log: false },
  room_expired: { label: 'reason', log: false },
  connection_opened: { label: null, log: false },
  // Refused before joining: why, as the close reason (room full, no room pass, bad origin...).
  connection_refused: { label: 'reason', log: true },
  // Closed by the server after joining (too much data).
  connection_cut: { label: 'reason', log: true },
  // A message the room server could not read (sync.ts). Logged at most LOG_PER_MINUTE a minute.
  bad_message: { label: null, log: true },
  // A socket that broke instead of closing (a network error, a tab killed). Not logged: a client
  // can cause these in a loop.
  connection_dropped: { label: null, log: false },
  // POST /api/rooms with bot checks on.
  room_start: { label: 'result', log: true },
  // POST /api/generate answered with an error before a job started.
  generate_refused: { label: 'reason', log: true },
  // A Generate job ended: done, stopped, or why it failed (generate.ts jobReason).
  job: { label: 'outcome', log: true },
  // A new picture was made and shared (cache hits don't count).
  picture_made: { label: null, log: false },
  // Something only the browser saw (POST /api/client-events).
  client_problem: { label: 'reason', log: true },
  // A route threw (app.onError).
  server_error: { label: null, log: true },
} as const;
export type EventName = keyof typeof EVENTS;

// Outcomes that aren't failures: counted, not logged.
const QUIET = new Set(['done', 'created', 'stopped']);

// A label value we print as is: short, lowercase, digits and dashes. Anything else is "other".
const LABEL = /^[a-z0-9-]{1,40}$/;
export const LOG_PER_MINUTE = 20;
const MINUTE = 60_000;

export type Telemetry = {
  // Counts one event and, for a failure, logs it. `room`: the room id, for the log line only.
  event(name: EventName, label?: string, room?: string): void;
  // The /metrics page: every counter, then the gauges read right now.
  render(gauges?: Record<string, number>): string;
};

export const NO_TELEMETRY: Telemetry = { event: () => {}, render: () => '' };

// `log` and `now` are for tests.
export function createTelemetry({ log = console.warn, now = Date.now }: { log?: (line: string) => void; now?: () => number } = {}): Telemetry {
  const counts = new Map<string, number>();
  const logged = new Map<string, { since: number; lines: number; skipped: number }>();

  function writeLog(key: string, line: string): void {
    const at = now();
    let window = logged.get(key);
    if (!window || at - window.since >= MINUTE) {
      if (window && window.skipped > 0) log(`${key}: ${window.skipped} more in the last minute (not logged)`);
      window = { since: at, lines: 0, skipped: 0 };
      logged.set(key, window);
    }
    if (window.lines >= LOG_PER_MINUTE) {
      window.skipped += 1;
      return;
    }
    window.lines += 1;
    log(line);
  }

  return {
    // Never throws: it runs inside the connection handler and a job's last steps, which must go on.
    event(name, label, room) {
      try {
        const spec = EVENTS[name];
        const value = spec.label === null ? null : label !== undefined && LABEL.test(label) ? label : 'other';
        const key = value === null ? `event ${name}` : `event ${name} ${spec.label}=${value}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
        if (!spec.log || (value !== null && QUIET.has(value))) return;
        writeLog(key, room ? `${key} room=${room}` : key);
      } catch {
        // Counting is only watching.
      }
    },
    render(gauges = {}) {
      const lines: string[] = [];
      for (const [name, spec] of Object.entries(EVENTS)) {
        const metric = `sketch_${name}_total`;
        lines.push(`# TYPE ${metric} counter`);
        const prefix = `event ${name}`;
        let any = false;
        for (const [key, count] of counts) {
          if (key === prefix) lines.push(`${metric} ${count}`);
          else if (key.startsWith(`${prefix} `)) {
            const value = key.slice(key.indexOf('=') + 1);
            lines.push(`${metric}{${spec.label}="${value}"} ${count}`);
          } else continue;
          any = true;
        }
        // A counter with no events yet still shows, at 0, so a dashboard has a line from the start.
        if (!any && spec.label === null) lines.push(`${metric} 0`);
      }
      for (const [name, value] of Object.entries(gauges)) {
        if (!/^[a-z_]{1,60}$/.test(name) || !Number.isFinite(value)) continue;
        lines.push(`# TYPE sketch_${name} gauge`, `sketch_${name} ${value}`);
      }
      return `${lines.join('\n')}\n`;
    },
  };
}

// METRICS_PORT: the /metrics page's port. Default 9091; 0 turns the page off.
export function readMetricsPort(env: Record<string, string | undefined>): number | null {
  const raw = env.METRICS_PORT?.trim() || '9091';
  const port = Number(raw);
  if (!/^\d{1,5}$/.test(raw) || port > 65_535) throw new Error('METRICS_PORT must be a port number (0 turns metrics off).');
  return port === 0 ? null : port;
}

// The /metrics page on its own port, apart from the public one: on Fly only the metrics scraper (on
// the private network) reaches it, because fly.toml exposes only the app's port. Anything but
// GET /metrics is 404.
export function serveMetrics(telemetry: Telemetry, gauges: () => Record<string, number>, port: number, host: string): Server {
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    let body: string;
    try {
      body = telemetry.render(gauges());
    } catch {
      res.writeHead(500).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }).end(body);
  });
  server.on('error', (error) => console.error(`metrics: could not serve (${error.name})`));
  server.listen(port, host);
  return server;
}
