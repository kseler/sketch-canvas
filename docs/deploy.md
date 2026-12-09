# Deploying to Fly.io

One Fly Machine runs one Node process. It serves the web page, the API (`/api/...`) and the shared
rooms (WebSocket) from one address. It must stay **exactly one machine, always on**: rooms, the
result cache and today's budget live in that process's memory. The cost log, the picture log and
the pictures live on a Fly volume mounted at `/data` (`DATA_DIR`).

Files: [`Dockerfile`](../Dockerfile), [`docker-start.sh`](../docker-start.sh),
[`.dockerignore`](../.dockerignore), [`fly.toml`](../fly.toml).

## What it costs (Fly's prices, checked Dec 8, 2026)

| Item | Price |
|---|---|
| Machine `shared-cpu-1x`, 1 GB, always on | $6.70/month in the cheapest regions (iad, ewr); $7.73 in fra |
| Volume, 1 GB | $0.15/month |
| Volume snapshots (daily, kept 5 days) | first 10 GB free |
| Outbound data, Europe / North America | $0.02/GB |
| Shared IPv4 + IPv6 for `*.fly.dev` | free (a dedicated IPv4 is $2/month and not needed) |

About **$7 to $8 a month**, plus the AI calls, which the app's own caps limit ($2/day by default).
New accounts get a $5 monthly usage allowance once a card is added. Why 1 GB: a full room (5 MiB of
drawing) takes about 6 MB of heap and 9 MB of memory in all (measured), and the server allows 60
rooms, about 560 MB when every one is full. `NODE_OPTIONS` caps Node's heap at 768 MB so an
overload stops the server cleanly (Fly restarts it) instead of the machine.
Outbound data is the one cost the app doesn't cap: set a billing alert in Fly's dashboard.

## Before the first deploy (once)

1. Install `flyctl` and sign in:
   ```bash
   brew install flyctl
   ```
   ```bash
   fly auth login
   ```
2. Pick an app name (it becomes `https://<name>.fly.dev`) and put it in `fly.toml` in two places:
   `app` and `ALLOWED_ORIGINS`. Pick the region nearest your players (`primary_region`;
   `fly platform regions` lists them).
3. Create the app and its volume (same region as `primary_region`):
   ```bash
   fly apps create <name>
   ```
   ```bash
   fly volumes create sketch_data --region fra --size 1
   ```
   It warns that one volume has no copy on another machine and asks to confirm: answer yes. One
   machine is the design; Fly's daily snapshots are the backup.
4. Make **new production API keys**, each with its own hard spend limit at the provider (Anthropic
   console, OpenAI dashboard), separate from the development keys. Then set them as secrets. They
   are stored encrypted by Fly and given to the server as environment variables; they never go in
   `fly.toml` or the repo:
   ```bash
   fly secrets set ANTHROPIC_API_KEY=... IMAGE_API_KEY=...
   ```
5. Optional, LangSmith tracing (pictures are not sent unless `LANGSMITH_TRACE_IMAGES=true`):
   ```bash
   fly secrets set LANGSMITH_TRACING=true LANGSMITH_API_KEY=... LANGSMITH_ENDPOINT=https://api.smith.langchain.com LANGSMITH_AGENT_ID=sketch-canvas-agent LANGSMITH_AGENT_ENVIRONMENT=production
   ```
   `LANGSMITH_ENDPOINT` is required and must match your LangSmith account's region (ours is US).
   What is sent: each Generate job's brief text, room and job ids, model names, token counts and
   costs.
6. Optional, other budgets than the defaults ($2/day in total, $0.50/day per room):
   ```bash
   fly secrets set DAILY_BUDGET_USD=2.00 ROOM_BUDGET_USD=0.50
   ```

## Deploy

```bash
fly deploy
```

Fly builds the image on its own builders (no Docker needed locally), starts the machine and waits
for `GET /api/health`. Check that exactly one machine runs:

```bash
fly status
```

If it shows more than one (for example after `fly launch`), scale back:

```bash
fly scale count 1
```

## Smoke test

1. Open `https://<name>.fly.dev` in two browsers (or one normal and one private window), join the
   same room, draw in one and watch it appear in the other.
2. Click Generate once (about $0.018). The picture shows in both.
3. Logs: `fly logs` should show `data: /data`, `server listening ... (serving the web app)` and the
   budget line. With tracing on, the job appears in LangSmith.
4. Restart and check the picture survives: `fly machine restart <id>` (the id is in `fly status`),
   then reload the room.
5. **Before sharing the link**, check that nobody can fake their address (the per-address limits
   trust the `fly-client-ip` header, and Fly's docs don't say outright that the proxy replaces a
   header the client sends):
   ```bash
   cd apps/server && pnpm exec tsx scripts/checkClientIp.ts https://<name>.fly.dev
   ```
   It must print `Safe`. If it prints `NOT SAFE`, don't share the link: the per-address limits can
   be dodged (the daily money caps still hold). Your own address can't open rooms for about a
   minute afterwards.
6. Two more checks of things Fly's docs don't spell out: `fly ssh console -C "which setpriv"` prints a
   path (the start script needs it; if it were missing the machine wouldn't start at all), and
   `fly ssh console -C "ls -ld /data /data/images"` shows them owned by `node`.

## Later deploys

`fly deploy` again. The machine restarts: open tabs reconnect on their own and send their drawing
back, pictures and today's spending come back from `/data`, the result cache starts empty.

## Good to know

- Logs: `fly logs`. A shell in the machine: `fly ssh console`.
- The server trusts the `fly-client-ip` header for its per-address limits (`CLIENT_IP_HEADER` in
  `fly.toml`). Fly's proxy sets it. Never set `CLIENT_IP_HEADER` on a server reached directly:
  anyone could send the header.
- The page's Content Security Policy allows connections to `'self'`, which covers the room's
  `wss://` connection in current browsers. Very old Safari or Firefox versions would refuse it.
- Backups: Fly takes a daily snapshot of the volume and keeps it 5 days
  (`fly volumes snapshots list <volume id>`).
- Rotating a key: `fly secrets set` with the new value restarts the machine with it.
