import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTelemetry, EVENTS, LOG_PER_MINUTE, NO_TELEMETRY, readMetricsPort, serveMetrics, type Telemetry } from './telemetry';

function setup() {
  let time = 1_000_000;
  const lines: string[] = [];
  const telemetry = createTelemetry({ log: (line) => lines.push(line), now: () => time });
  return { telemetry, lines, advance: (ms: number) => (time += ms) };
}

const metricLines = (text: string) => text.split('\n').filter((line) => line && !line.startsWith('#'));

describe('createTelemetry event', () => {
  it('counts an event with a label under its own series in the metrics page', () => {
    const { telemetry } = setup();
    telemetry.event('generate_refused', 'too-large');
    telemetry.event('generate_refused', 'too-large');
    telemetry.event('generate_refused', 'room-busy');
    const page = telemetry.render();
    expect(page).toContain('sketch_generate_refused_total{reason="too-large"} 2\n');
    expect(page).toContain('sketch_generate_refused_total{reason="room-busy"} 1\n');
  });

  it('counts an event without a label as one plain number', () => {
    const { telemetry } = setup();
    telemetry.event('picture_made');
    telemetry.event('picture_made');
    expect(telemetry.render()).toContain('sketch_picture_made_total 2\n');
  });

  it('ignores a label for an event that has none, so a caller cannot add series', () => {
    const { telemetry } = setup();
    telemetry.event('picture_made', 'whatever');
    const page = telemetry.render();
    expect(page).toContain('sketch_picture_made_total 1\n');
    expect(page).not.toContain('whatever');
  });

  it('counts an event that needs a label but got none under "other"', () => {
    const { telemetry } = setup();
    telemetry.event('job');
    expect(telemetry.render()).toContain('sketch_job_total{outcome="other"} 1\n');
  });

  it.each([
    ['uppercase letters', 'Too-Large'],
    ['a space', 'too large'],
    ['an underscore', 'too_large'],
    ['a quote, as in a label-breaking attack', 'x"} 999\nsketch_evil 1'],
    ['a newline', 'a\nb'],
    ['an empty string', ''],
    ['a value over 40 characters', 'a'.repeat(41)],
    ['a non-ASCII letter', 'café'],
  ])('replaces a label value with %s by "other"', (_label, value) => {
    const { telemetry } = setup();
    telemetry.event('client_problem', value);
    const page = telemetry.render();
    expect(page).toContain('sketch_client_problem_total{reason="other"} 1\n');
    expect(page).not.toContain('evil');
    expect(metricLines(page).every((line) => /^sketch_[a-z_]+(\{[a-z]+="[a-z0-9-]+"\})? \d+(\.\d+)?$/.test(line))).toBe(true);
  });

  it('keeps a label value of exactly 40 characters and of 1 character', () => {
    const { telemetry } = setup();
    telemetry.event('client_problem', 'a'.repeat(40));
    telemetry.event('client_problem', '7');
    const page = telemetry.render();
    expect(page).toContain(`reason="${'a'.repeat(40)}"`);
    expect(page).toContain('reason="7"');
  });

  it('keeps the number of series bounded however many different bad values come in', () => {
    const { telemetry } = setup();
    for (let i = 0; i < 500; i += 1) telemetry.event('client_problem', `Bad Value ${i}`);
    expect(metricLines(telemetry.render()).filter((line) => line.startsWith('sketch_client_problem_total'))).toEqual([
      'sketch_client_problem_total{reason="other"} 500',
    ]);
  });
});

describe('createTelemetry event never throws', () => {
  it('counts the event and carries on when the log itself throws', () => {
    const telemetry = createTelemetry({
      log: () => {
        throw new Error('disk full');
      },
    });
    expect(() => telemetry.event('server_error')).not.toThrow();
    expect(() => telemetry.event('job', 'ai-error', 'room-1')).not.toThrow();
    expect(telemetry.render()).toContain('sketch_server_error_total 1\n');
  });
});

describe('createTelemetry logging', () => {
  it('logs a failure with its name and label, and the room when given', () => {
    const { telemetry, lines } = setup();
    telemetry.event('job', 'budget-room', 'room-1');
    telemetry.event('server_error');
    expect(lines).toEqual(['event job outcome=budget-room room=room-1', 'event server_error']);
  });

  it.each([
    ['job', 'done'],
    ['job', 'stopped'],
    ['room_start', 'created'],
  ] as const)('counts but does not log %s %s, which is not a failure', (name, label) => {
    const { telemetry, lines } = setup();
    telemetry.event(name, label, 'room-1');
    expect(lines).toEqual([]);
    expect(telemetry.render()).toContain(`{${EVENTS[name].label}="${label}"} 1\n`);
  });

  it.each([
    ['room_created', undefined],
    ['room_expired', 'idle'],
    ['connection_opened', undefined],
    ['connection_dropped', undefined],
    ['picture_made', undefined],
  ] as const)('counts %s without logging it (the event is not for the log)', (name, label) => {
    const { telemetry, lines } = setup();
    telemetry.event(name, label);
    expect(lines).toEqual([]);
  });

  it('logs the first LOG_PER_MINUTE lines of one kind in a minute, then none', () => {
    const { telemetry, lines } = setup();
    for (let i = 0; i < LOG_PER_MINUTE + 30; i += 1) telemetry.event('client_problem', 'js-error');
    expect(lines).toHaveLength(LOG_PER_MINUTE);
    expect(telemetry.render()).toContain(`sketch_client_problem_total{reason="js-error"} ${LOG_PER_MINUTE + 30}\n`);
  });

  it('logs the last allowed line at the limit and skips the one after it', () => {
    const { telemetry, lines } = setup();
    for (let i = 0; i < LOG_PER_MINUTE - 1; i += 1) telemetry.event('server_error');
    expect(lines).toHaveLength(LOG_PER_MINUTE - 1);
    telemetry.event('server_error');
    expect(lines).toHaveLength(LOG_PER_MINUTE);
    telemetry.event('server_error');
    expect(lines).toHaveLength(LOG_PER_MINUTE);
  });

  it('limits each name and label on its own: a flood of one does not hide another', () => {
    const { telemetry, lines } = setup();
    for (let i = 0; i < LOG_PER_MINUTE + 5; i += 1) telemetry.event('client_problem', 'js-error');
    telemetry.event('client_problem', 'reconnect-loop');
    telemetry.event('job', 'ai-error', 'room-1');
    expect(lines).toContain('event client_problem reason=reconnect-loop');
    expect(lines).toContain('event job outcome=ai-error room=room-1');
  });

  it('says how many lines it held back when the next minute starts, then logs again', () => {
    const { telemetry, lines, advance } = setup();
    for (let i = 0; i < LOG_PER_MINUTE + 7; i += 1) telemetry.event('client_problem', 'js-error');
    lines.length = 0;
    advance(60_000);
    telemetry.event('client_problem', 'js-error');
    expect(lines).toEqual(['event client_problem reason=js-error: 7 more in the last minute (not logged)', 'event client_problem reason=js-error']);
  });

  it('does not start a new window until a full minute has passed', () => {
    const { telemetry, lines, advance } = setup();
    for (let i = 0; i < LOG_PER_MINUTE; i += 1) telemetry.event('server_error');
    advance(59_999);
    telemetry.event('server_error');
    expect(lines).toHaveLength(LOG_PER_MINUTE);
    advance(1);
    telemetry.event('server_error');
    expect(lines).toHaveLength(LOG_PER_MINUTE + 2); // the "1 more" line, then this one
    expect(lines.at(-2)).toBe('event server_error: 1 more in the last minute (not logged)');
  });

  it('writes no "more" line when nothing was held back', () => {
    const { telemetry, lines, advance } = setup();
    telemetry.event('server_error');
    advance(120_000);
    telemetry.event('server_error');
    expect(lines).toEqual(['event server_error', 'event server_error']);
  });

  it('counts quiet outcomes without using up the log allowance of the failures', () => {
    const { telemetry, lines } = setup();
    for (let i = 0; i < 100; i += 1) telemetry.event('job', 'done', 'room-1');
    telemetry.event('job', 'ai-error', 'room-1');
    expect(lines).toEqual(['event job outcome=ai-error room=room-1']);
  });
});

describe('createTelemetry render', () => {
  it('shows every counter with a TYPE line, and plain counters at 0 before any event', () => {
    const page = setup().telemetry.render();
    for (const name of Object.keys(EVENTS)) expect(page).toContain(`# TYPE sketch_${name}_total counter\n`);
    expect(page).toContain('sketch_room_created_total 0\n');
    expect(page).toContain('sketch_connection_opened_total 0\n');
    // A labelled counter has no series until it has a value.
    expect(page).not.toMatch(/^sketch_job_total/m);
    expect(page.endsWith('\n')).toBe(true);
  });

  it('does not mix a counter with another whose name starts the same way', () => {
    const { telemetry } = setup();
    telemetry.event('connection_cut', 'too-much-data');
    telemetry.event('connection_opened');
    const page = telemetry.render();
    expect(page).toContain('sketch_connection_cut_total{reason="too-much-data"} 1\n');
    expect(page).toContain('sketch_connection_opened_total 1\n');
    expect(page).toContain('sketch_connection_dropped_total 0\n');
  });

  it('adds gauges after the counters, with a TYPE line each', () => {
    const { telemetry } = setup();
    const page = telemetry.render({ rooms_in_memory: 3, spent_today_usd: 0.25 });
    expect(page).toContain('# TYPE sketch_rooms_in_memory gauge\nsketch_rooms_in_memory 3\n');
    expect(page).toContain('sketch_spent_today_usd 0.25\n');
    expect(page.indexOf('sketch_rooms_in_memory')).toBeGreaterThan(page.indexOf('sketch_server_error_total'));
  });

  it.each([
    ['NaN', 'a', Number.NaN],
    ['Infinity', 'a', Number.POSITIVE_INFINITY],
    ['a name with uppercase', 'Bad', 1],
    ['a name with a space and a line break', 'a b\nsketch_evil', 1],
    ['an empty name', '', 1],
    ['a name over 60 characters', 'a'.repeat(61), 1],
  ])('leaves out a gauge with %s', (_label, name, value) => {
    const page = setup().telemetry.render({ [name]: value, fine: 2 });
    expect(page).toContain('sketch_fine 2\n');
    expect(page).not.toContain('evil');
    expect(page).not.toMatch(/NaN|Infinity/);
    expect(page).not.toContain(`sketch_${name} `);
  });

  it('accepts a gauge name of exactly 60 characters', () => {
    const name = 'a'.repeat(60);
    expect(setup().telemetry.render({ [name]: 1 })).toContain(`sketch_${name} 1\n`);
  });
});

describe('NO_TELEMETRY', () => {
  it('takes events and renders nothing', () => {
    NO_TELEMETRY.event('job', 'done', 'room-1');
    expect(NO_TELEMETRY.render({ a: 1 })).toBe('');
  });
});

describe('readMetricsPort', () => {
  it.each([
    ['nothing set', {}, 9091],
    ['an empty value', { METRICS_PORT: '' }, 9091],
    ['only spaces', { METRICS_PORT: '   ' }, 9091],
    ['a port', { METRICS_PORT: '9100' }, 9100],
    ['a port with spaces around it', { METRICS_PORT: ' 9100 ' }, 9100],
    ['the lowest port', { METRICS_PORT: '1' }, 1],
    ['the highest port', { METRICS_PORT: '65535' }, 65_535],
  ])('reads %s', (_label, env, expected) => {
    expect(readMetricsPort(env)).toBe(expected);
  });

  it.each([['0'], ['00'], ['00000']])('turns metrics off for %s', (value) => {
    expect(readMetricsPort({ METRICS_PORT: value })).toBeNull();
  });

  it.each([['65536'], ['100000'], ['-1'], ['abc'], ['9091x'], ['1.5'], ['1e3'], ['0x10'], ['+80'], ['NaN'], ['Infinity']])('throws for %s', (value) => {
    expect(() => readMetricsPort({ METRICS_PORT: value })).toThrow(/METRICS_PORT/);
  });
});

describe('serveMetrics', () => {
  const servers: Array<ReturnType<typeof serveMetrics>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  });

  async function start(telemetry: Telemetry, gauges: () => Record<string, number> = () => ({})): Promise<string> {
    const server = serveMetrics(telemetry, gauges, 0, '127.0.0.1');
    servers.push(server);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('answers GET /metrics with the counters and the gauges read at that moment, as Prometheus text', async () => {
    const telemetry = createTelemetry({ log: () => {} });
    telemetry.event('picture_made');
    let rooms = 1;
    const base = await start(telemetry, () => ({ rooms_in_memory: rooms }));
    const first = await fetch(`${base}/metrics`);
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
    const text = await first.text();
    expect(text).toContain('sketch_picture_made_total 1\n');
    expect(text).toContain('sketch_rooms_in_memory 1\n');
    rooms = 4;
    expect(await (await fetch(`${base}/metrics`)).text()).toContain('sketch_rooms_in_memory 4\n');
  });

  it.each([
    ['another path', 'GET', '/'],
    ['a path under metrics', 'GET', '/metrics/extra'],
    ['a query on the metrics path', 'GET', '/metrics?x=1'],
    ['the other case', 'GET', '/Metrics'],
    ['POST to /metrics', 'POST', '/metrics'],
    ['DELETE to /metrics', 'DELETE', '/metrics'],
  ])('answers 404 with no body for %s', async (_label, method, path) => {
    const base = await start(createTelemetry({ log: () => {} }));
    const res = await fetch(`${base}${path}`, { method });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('');
  });

  it('answers a bare 500 when rendering throws, without the error text', async () => {
    const broken: Telemetry = { event: () => {}, render: () => { throw new Error('SECRET internals'); } };
    const res = await fetch(`${await start(broken)}/metrics`);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('SECRET');
  });

  it('answers a bare 500 when reading the gauges throws', async () => {
    const res = await fetch(`${await start(createTelemetry({ log: () => {} }), () => { throw new Error('x'); })}/metrics`);
    expect(res.status).toBe(500);
  });
});
