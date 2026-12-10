// After a deploy: checks that Fly's proxy replaces a Fly-Client-IP header sent by the client. The
// server's per-address limits trust that header (CLIENT_IP_HEADER), so if a client could set it,
// every per-address limit could be dodged by sending a new made-up address each time.
//
// How: it opens connections, each claiming a different address, in parallel batches so all of them
// land within the server's one-minute window (one at a time, over the internet, they would take
// minutes and never hit the limit). The server allows 60 connection attempts per address a minute. If the proxy puts our real address in the
// header, attempt 61 is refused ("too many connections"); if our made-up addresses got through,
// none hits the limit. With bot checks on, each attempt is refused as "room not open" (the made-up
// room has no room pass), but only after it was counted, so the test works the same.
// Cost: none. Your own address can't open rooms for about a minute afterwards, and the test room
// expires after an hour.
//
// Usage (from apps/server): pnpm exec tsx scripts/checkClientIp.ts https://<name>.fly.dev
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { CLOSE, SYNC_LIMITS } from '../src/sync';

type Result = 'accepted' | number | 'error';
// Attempts sent at once.
const BATCH = 10;

// One connection: 'accepted' once the server sends its first message, or the close code.
function attempt(url: string, origin: string, fakeIp: string): Promise<Result> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: { Origin: origin, 'Fly-Client-IP': fakeIp } });
    ws.once('message', () => {
      ws.close();
      resolve('accepted');
    });
    ws.once('close', (code) => resolve(code));
    ws.once('error', () => resolve('error'));
  });
}

async function main(): Promise<void> {
  const page = new URL(process.argv[2] ?? '');
  // http only for trying the script against a local server.
  if (page.protocol !== 'https:' && page.protocol !== 'http:') throw new Error('Give the app address, e.g. https://sketch-canvas.fly.dev');
  const room = `ipcheck-${randomBytes(4).toString('hex')}`;
  const url = `${page.protocol === 'https:' ? 'wss' : 'ws'}://${page.host}/${room}`;
  const attempts = SYNC_LIMITS.attemptsPerIpPerMinute + 1;
  const started = Date.now();
  const results: Result[] = [];
  for (let first = 1; first <= attempts; first += BATCH) {
    const batch = Array.from({ length: Math.min(BATCH, attempts - first + 1) }, (_, i) => first + i);
    results.push(...(await Promise.all(batch.map((n) => attempt(url, page.origin, `10.99.${Math.floor(n / 256)}.${n % 256}`)))));
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  if (results.includes(CLOSE.tooManyFromIp.code)) {
    // (Also what a server without CLIENT_IP_HEADER would say; fly.toml sets it, and the server
    // warns at start on Fly when it is missing.)
    console.log(`Safe: the server refused after its limit (${attempts} attempts in ${seconds} s), so it saw one address for all of them.`);
    return;
  }
  // Joined, or refused with one of the server's own codes (no room pass, room full...): the attempt
  // was counted first either way. Anything else (a network error) makes the result unknown.
  const other = results.find((r) => r !== 'accepted' && !(typeof r === 'number' && r >= 4000 && r < 4100));
  if (other !== undefined || seconds >= 55) {
    const why = other !== undefined ? `an attempt ended with ${String(other)}` : `the attempts took ${seconds} s, too long for a one-minute limit`;
    console.log(`Inconclusive: ${why}. Wait a minute and run it again.`);
    process.exitCode = 1;
    return;
  }
  console.log(`NOT SAFE: none of the ${attempts} attempts (in ${seconds} s) hit the limit, so the made-up addresses got through.`);
  console.log('Do not share the link yet: the per-address limits would not hold.');
  process.exitCode = 1;
}

await main();
