import { existsSync } from 'node:fs';
import type { IncomingMessage, Server } from 'node:http';
import path from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import type { WebSocket } from 'ws';
import { docs, getYDoc } from 'y-websocket/bin/utils';
import { createApp } from './app';
import { createBotCheck, hostnamesOf, readBotCheckConfig } from './botCheck';
import { clientIpOf, readClientIpHeader } from './clientIp';
import { checkFlySetup, readAllowedOrigins, readBudgetLimits } from './config';
import { createCostTracker } from './cost';
import { BRIEF_MODEL, createDescribeSketchForKey } from './describeSketch';
import { createPictureCallsForKey, DEV_IMAGE_TIER, IMAGE_MODEL } from './generateImage';
import { createImageStore } from './imageStore';
import { addToJobCost } from './jobCost';
import { MODERATION_MODEL } from './moderation';
import { createMakePicture, type MakePicture } from './picture';
import type { ResultCache } from './resultCache';
import { createRoomCleanUp, createRoomExpiry, SWEEP_EVERY_MS } from './roomExpiry';
import { createRoomImages } from './roomImages';
import { createRoomJobs } from './roomJobs';
import { attachYjsSync, closeForExpiry, closeWith, isRoomOpen } from './sync';
import { createTelemetry, readMetricsPort, serveMetrics } from './telemetry';
import { createTracing, NO_TRACING, readTracingConfig } from './tracing';

// Keys and budget settings live in .env at the repo root (see .env.example). Node reads it
// itself, so no extra dependency. A missing file is fine; values may come from the real
// environment instead, and those win over the file.
try {
  loadEnvFile(fileURLToPath(new URL('../../../.env', import.meta.url)));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

// On Fly, refuse to start without the settings the public site needs (config.ts).
checkFlySetup(process.env);
const PORT = Number(process.env.PORT ?? 1234);
// How long a stopping server waits for the cost log lines of the jobs it stopped. Fly allows 5 s.
const SHUTDOWN_WAIT_MS = 1_000;
// Read before anything starts, so a bad value stops the server at once (telemetry.ts).
const metricsPort = readMetricsPort(process.env);

// Counters for /metrics and log lines for failures (telemetry.ts).
const telemetry = createTelemetry();

// What must survive a restart: the cost log (today's spending), the picture log and the pictures.
// DATA_DIR when deployed (a Fly volume); apps/server/data locally.
const DATA_DIR = path.resolve(process.env.DATA_DIR?.trim() || fileURLToPath(new URL('../data', import.meta.url)));
console.log(`data: ${DATA_DIR}`);
// The built web app, served by this server in production (the Docker image), so the page, the API
// and the rooms share one address. In development Vite serves the page; a leftover local build is
// not served, so localhost:1234 never shows a stale page.
const WEB_DIR = fileURLToPath(new URL('../../web/dist', import.meta.url));
const webDir = process.env.NODE_ENV === 'production' && existsSync(path.join(WEB_DIR, 'index.html')) ? WEB_DIR : undefined;

// LangSmith tracing (tracing.ts): off unless LANGSMITH_TRACING=true and LANGSMITH_API_KEY are set.
// The key is read here only and never logged.
const tracingConfig = readTracingConfig(process.env);
const tracing = tracingConfig
  ? createTracing(tracingConfig, { jobMetadata: { mode: 'generate', imageTier: DEV_IMAGE_TIER } })
  : NO_TRACING;
if (tracingConfig) {
  const where = 'agent' in tracingConfig.destination ? `agent ${tracingConfig.destination.agent.id}` : `project ${tracingConfig.destination.project}`;
  console.log(`tracing: LangSmith (${tracingConfig.endpoint}), ${where}, images ${tracingConfig.traceImages ? 'sent' : 'not sent'}`);
  if ('agent' in tracingConfig.destination && process.env.LANGSMITH_PROJECT) {
    console.warn('tracing: LANGSMITH_PROJECT is ignored because LANGSMITH_AGENT_ID is set.');
  }
}

// Stopping (a deploy, a restart, Ctrl+C): stop the running Generate jobs, so each cut-off paid call
// logs its estimate and today's total survives the restart (generate.ts), wait a moment for those
// log lines, send the last traces (at most 5 s), then stop as before: `once` removed this handler,
// so raising the signal again ends the process the default way (same exit code).
const shutdown = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    shutdown.abort();
    void new Promise((resolve) => setTimeout(resolve, SHUTDOWN_WAIT_MS))
      .then(() => tracing.flush(3_000)) // 1 s + 3 s: inside Fly's 5 s before it kills the machine
      .finally(() => process.kill(process.pid, signal));
  });
}

// Rebuild today's spending from the log before taking any request, so a restart doesn't reset
// the caps.
const limits = readBudgetLimits(process.env);
const costs = createCostTracker({
  limits,
  logPath: path.join(DATA_DIR, 'cost-log.jsonl'),
  // Each logged call goes on its trace run and into its job's cost meter. Neither throws.
  onEntry: (entry) => {
    tracing.recordCost(entry);
    addToJobCost(entry);
  },
});
const { skipped } = await costs.loadToday();
console.log(
  `budget: $${costs.spentUsd().toFixed(4)} of $${limits.dailyUsd.toFixed(2)} spent today` +
    ` (per room: $${limits.roomDailyUsd.toFixed(2)})` +
    (skipped > 0 ? `; skipped ${skipped} unreadable log line(s)` : ''),
);

// The key is only read here, on the server, and never logged (CLAUDE.md rule 1). Without it the
// canvas still works and Generate answers 503.
const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
const describeSketch = apiKey
  ? tracing.step('describe_sketch', { runType: 'llm', provider: 'anthropic', model: BRIEF_MODEL }, createDescribeSketchForKey(apiKey, costs))
  : undefined;
if (!describeSketch) console.warn('ANTHROPIC_API_KEY is not set: Generate is off.');
// The SDKs' debug logs print whole requests: every player's sketch (ANTHROPIC_LOG), every image
// prompt and picture (OPENAI_LOG). Fine for a quick local look, never for a server other people
// use. Fails closed: allowed only when NODE_ENV says development or test, so a deploy that forgot
// to set NODE_ENV refuses to start rather than logging sketches.
for (const name of ['ANTHROPIC_LOG', 'OPENAI_LOG']) {
  const sdkLog = process.env[name]?.trim().toLowerCase();
  if (sdkLog !== 'debug' && sdkLog !== 'info') continue;
  const env = process.env.NODE_ENV;
  if (env !== 'development' && env !== 'test') {
    throw new Error(`${name}=debug/info logs every request; allowed only with NODE_ENV=development or test.`);
  }
  console.warn(`${name}=${sdkLog}: the SDK will log request bodies, including sketches.`);
}

// Which picture belongs to which room, read back from data/room-images.jsonl, so a restart doesn't
// empty the rooms' picture panels. Read before the server takes connections.
const roomImages = createRoomImages({
  getDoc: getYDoc,
  isOpen: (roomId) => docs.has(roomId),
  logPath: path.join(DATA_DIR, 'room-images.jsonl'),
});
const pictures = await roomImages.load();
console.log(`pictures: ${pictures.loaded} known` + (pictures.skipped > 0 ? `; skipped ${pictures.skipped} unreadable log line(s)` : ''));
const jobs = createRoomJobs({ getDoc: getYDoc, isOpen: (roomId) => docs.has(roomId) });

// The image step needs the OpenAI key (IMAGE_API_KEY, Images + Moderations). Without it, Generate
// stops after the brief. The API host is pinned like Anthropic's; SDK retries are off per call.
const images = createImageStore(path.join(DATA_DIR, 'images'));
const imageKey = process.env.IMAGE_API_KEY?.trim();
let makePicture: MakePicture | undefined;
if (imageKey) {
  const calls = createPictureCallsForKey(imageKey, costs);
  makePicture = createMakePicture({
    checkContent: tracing.step('moderation', { runType: 'tool', provider: 'openai', model: MODERATION_MODEL }, calls.checkContent),
    generateImage: tracing.step('generate_image', { runType: 'llm', provider: 'openai', model: IMAGE_MODEL }, calls.generateImage),
    store: images,
    rooms: roomImages,
  });
} else {
  console.warn('IMAGE_API_KEY is not set: Generate stops after the brief.');
}

// Client addresses for the per-address limits: from the proxy's header when CLIENT_IP_HEADER says
// we're behind one (fly-client-ip on Fly.io), otherwise the socket's own address.
const ipHeader = readClientIpHeader(process.env);
// On Fly every request comes from Fly's proxy, so the header is required there (checkFlySetup).
const allowedOrigins = readAllowedOrigins(process.env);
// Turnstile bot checks for new rooms and Generate (botCheck.ts): on when both keys are set.
const botConfig = readBotCheckConfig(process.env);
const botCheck = botConfig ? { siteKey: botConfig.siteKey, check: createBotCheck({ secret: botConfig.secret, hostnames: hostnamesOf(allowedOrigins) }) } : undefined;
console.log(`bot checks: ${botCheck ? `Turnstile on, for ${hostnamesOf(allowedOrigins).join(', ')}` : 'off'}`);
// The result cache (resultCache.ts), made here so an expired room's entries can be dropped.
const cache: ResultCache = new Map();
// Rooms idle for an hour are closed and deleted (roomExpiry.ts).
const expiry = createRoomExpiry({
  docs,
  // y-websocket's connections are the ws sockets sync.ts handed it.
  close: (conn, why) => closeWith(conn as WebSocket, closeForExpiry(why)),
  cleanUp: createRoomCleanUp({ roomImages, images, cache }),
  knownRooms: () => roomImages.rooms(),
  onExpired: (why) => telemetry.event('room_expired', why),
});
setInterval(() => expiry.sweep(), SWEEP_EVERY_MS).unref();
const app = createApp({
  allowedOrigins,
  jobs,
  describeSketch,
  makePicture,
  latestPictureId: (roomId) => roomImages.latestId(roomId),
  cache,
  images,
  isRoomOpen,
  traceJob: tracing.job,
  webDir,
  roomSpend: (roomId) => ({ spentUsd: costs.spentUsd(roomId), budgetUsd: limits.roomDailyUsd }),
  botCheck,
  telemetry,
  shutdown: shutdown.signal,
  // @hono/node-server puts Node's request in c.env.incoming.
  clientIp: (c) =>
    clientIpOf(ipHeader, Object.fromEntries(c.req.raw.headers), (c.env as { incoming?: IncomingMessage } | undefined)?.incoming?.socket.remoteAddress),
});
const server = serve({ fetch: app.fetch, port: PORT }) as Server;

attachYjsSync(
  server,
  (roomId) => {
    roomImages.open(roomId);
    jobs.open(roomId);
  },
  {
    allowedOrigins,
    clientIp: (req) => clientIpOf(ipHeader, req.headers, req.socket.remoteAddress),
    expiryReason: (roomId) => expiry.expiryReason(roomId),
    telemetry,
    // With bot checks on, only a tab holding the room's pass (from POST /api/rooms) creates it.
    newRoomAllowed: botCheck
      ? (roomId, req) => botCheck.check.roomPassValid(new URL(req.url ?? '/', 'http://room').searchParams.get('pass'), roomId)
      : undefined,
  },
);

console.log(`server listening on http://localhost:${PORT}` + (webDir ? ' (serving the web app)' : ''));

// The /metrics page on its own port (METRICS_PORT, default 9091; 0 = off). On Fly it listens on
// every address so Fly's scraper reaches it over the private network; fly.toml doesn't expose the
// port, so it isn't public. Locally only this machine can open it.
if (metricsPort !== null) {
  const host = process.env.FLY_APP_NAME ? '::' : '127.0.0.1';
  serveMetrics(telemetry, roomGauges, metricsPort, host);
  console.log(`metrics: http://${process.env.FLY_APP_NAME ? `[${host}]` : host}:${metricsPort}/metrics`);
}

// What /metrics shows right now, next to the counters.
function roomGauges(): Record<string, number> {
  let withPeople = 0;
  let connections = 0;
  for (const doc of docs.values()) {
    connections += doc.conns.size;
    if (doc.conns.size > 0) withPeople += 1;
  }
  return {
    rooms_in_memory: docs.size,
    rooms_with_people: withPeople,
    connections,
    spent_today_usd: costs.spentUsd(),
    budget_today_usd: limits.dailyUsd,
  };
}
