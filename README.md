# Sketch Canvas

A multiplayer drawing canvas that turns a sketch into an AI image. Friends draw together in a room;
when someone clicks Generate, a vision model writes a structured brief of the sketch, and the brief
becomes the prompt for an image model. Everyone in the room sees the picture.

Built as an AI engineering project: structured outputs, context engineering, cost control, evals
and guardrails.

**Live: [sketch-canvas.fly.dev](https://sketch-canvas.fly.dev)**: start a room and share its link to draw together.

<!-- Screenshot: the landing page (purple, example cards, a brush stroke or two visible). Save as
     docs/screenshots/landing.png. -->
![Sketch Canvas landing page with example sketches and their pictures](docs/screenshots/landing.png)

<!-- Screenshot 1: the app with a blank canvas (top bar, toolbar, empty paper). Save as
     docs/screenshots/canvas.png. -->
![Sketch Canvas with a blank canvas](docs/screenshots/canvas.png)

<!-- Screenshot 2: something drawn, with the result panel open next to it. Save as
     docs/screenshots/result.png. -->
![A sketch with the generated picture in the result panel](docs/screenshots/result.png)


## Run it

Needs Node 26 (see `.nvmrc`) and pnpm.

```bash
pnpm install
cp .env.example .env
pnpm dev
```

- Web: http://localhost:5173 (the landing page; Start drawing opens a new room, and its link opens
  the same room in another browser)
- Server: http://localhost:1234 (Yjs sync over WebSocket, plus `/api/*`)
- Metrics: http://127.0.0.1:9091/metrics (see Telemetry below)

The canvas works without any keys. For Generate, fill in `.env` at the repo root:

| Variable | What it does |
| --- | --- |
| `ANTHROPIC_API_KEY` | The sketch brief (Claude Haiku). Without it, Generate answers 503. |
| `IMAGE_API_KEY` | OpenAI key for the content check and the picture. Without it, Generate stops after the brief. |
| `DAILY_BUDGET_USD` | Spending cap for the whole server per UTC day (default $2). |
| `ROOM_BUDGET_USD` | Spending cap for one room per UTC day (default $0.50). |
| `ALLOWED_ORIGINS` | Pages allowed to call the API, comma-separated (default `http://localhost:5173`). |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile bot checks for new rooms and Generate. Both or neither; off without them. |
| `LANGSMITH_TRACING`, `LANGSMITH_API_KEY`, `LANGSMITH_ENDPOINT`, ... | LangSmith tracing of each Generate job (off by default; details in `.env.example`). |
| `METRICS_PORT` | Port of the `/metrics` page (default 9091, `0` turns it off). |
| `CLIENT_IP_HEADER` | Behind a proxy (Fly.io: `fly-client-ip`), the header that holds the client's address. Leave empty otherwise. |

Keys stay on the server and are never sent to the browser. Clicking Generate with real keys spends
real money (about $0.018 per picture at the dev tier).

## What works now

- **Landing page:** opening the address shows a few sketches next to the pictures made from them;
  a room is only created when someone clicks Start drawing.
- **Drawing:** pen and eraser, seven colors plus a picker for any color, five line sizes, undo and
  redo (Ctrl+Z, Ctrl+Shift+Z; each person undoes only their own strokes), clear, fullscreen. Text
  and shapes are in the toolbar but not built yet (shown disabled).
- **Multiplayer:** shared rooms by link (up to 5 people), live strokes while they are drawn,
  cursors and names, people counted once even with several tabs open. Each room gets a name, which
  anyone in it can change from the ⋯ menu.
- **Rooms close:** after an hour without drawing, or a day after they opened. Everyone in the room
  is told which, the room's pictures are deleted from the server, and the last picture can still be
  downloaded from the notice.
- **Generate:** exports the sketch as PNG (a blank or fully erased sketch is never sent) and sends
  it to the server, which answers at once and runs the rest as a job everyone in the room sees:
  1. checks the PNG and the request (size, origin, one generation per room at a time, at most 8
     on the server);
  2. asks Claude Haiku for a brief (subject, style, mood, palette, composition),
     validated with a JSON schema and zod, with any words from the sketch filtered;
  3. builds the image prompt from the brief and runs it through OpenAI's free moderation check,
     which fails closed;
  4. generates the picture with OpenAI's image model at the cheapest tier;
  5. stores the PNG on the server and adds a small record to the room's shared Yjs document, so
     every tab gets it.

  If any step fails, nothing after it runs and no picture is shared. Pictures stay with their room
  across server restarts.
- **Result panel:** the person who clicked Generate sees it open next to the canvas with a loading
  animation, then the picture (Regenerate, Download). Everyone else gets a dot on the top bar's
  Result button. While the panel is open the canvas can't be drawn on, and on narrower screens it
  slides aside.
- **Stop:** while a picture is being made, the person who clicked Generate can stop it. The server
  cuts off the AI call in progress, frees the room at once and drops a picture that arrives anyway.
  It saves money only before the picture call starts (the first few seconds); a picture call
  already under way may still be billed, and stays counted against the caps. After any job ends
  (done, failed or stopped), the room waits 10 s before the next one, so Generate → Stop can't
  loop at full speed.
- **Cache:** clicking Generate again on a sketch that hasn't changed, while the room still shows
  its picture, ends at once with no AI call and no cost. The key is a hash of the room, the exact
  sketch PNG, a hash of our prompts and the image model, size and tier, so editing a prompt or
  changing the model never brings back an old picture. Regenerate skips the cache. It lives in
  server memory and starts empty after a restart.
- **Cost control:** every paid call goes through one wrapper (`paidCall` in
  `apps/server/src/cost.ts`) that reserves the estimated cost against the daily caps before the
  call and logs the real cost to `apps/server/data/cost-log.jsonl` (`DATA_DIR` when deployed)
  after it. Today's total is rebuilt from that log on startup, so a restart doesn't reset the caps.
- **Abuse limits:** the server limits connections, new rooms, messages and room size per address
  and per room, and Generate to 20 pictures an hour per address, on top of the money caps.
- **Bot checks:** with Turnstile keys set, starting a room and each Generate first pass a
  Cloudflare Turnstile check, usually invisible. A new room is created by the server, which hands
  the tab a signed pass for it; links to rooms that already exist keep working without one.
- **Tracing:** with LangSmith on, each Generate job is one trace, with a run for the content
  check, the brief and the picture, each paid call's cost, and how the job ended (done, stopped, or
  the reason it failed). Sketches and pictures are left out unless asked for.
- **Telemetry:** a `/metrics` page (Prometheus text, on its own port) counts rooms, connections,
  refusals by reason, jobs by outcome, new pictures, today's spending, and problems the browser
  reports (server unreachable, bot check blocked, page errors). Failures also go to the server log,
  at most 20 lines a minute per kind.

## Layout

```
apps/web      React + Konva canvas, Yjs client, result panel; CSS Modules + src/styles/tokens.css
apps/server   Hono HTTP, Yjs WebSocket sync, generate pipeline, cost wrapper and log
.claude/      Claude Code agents and the pre-commit hook
CLAUDE.md     project rules that Claude Code follows
```

Generated pictures are stored in `apps/server/data/images` (gitignored; `DATA_DIR/images` when deployed).

## Deployment

It runs on Fly.io as one always-on machine that serves the page, the API and the rooms from one
address (`Dockerfile`, `fly.toml`). One machine on purpose: rooms, the result cache and today's
budget live in that server's memory. The cost log and the pictures live on a Fly volume, keys are
Fly secrets, and Fly charts the `/metrics` page without making it public.

## Checks

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

`pnpm lint` is type-aware ESLint (typescript-eslint, React hooks). It also enforces the money and key
rules: only the AI wrappers may import an AI SDK, and the web app may not read a key-like `VITE_`
variable. CI runs all four on every PR and push to main, then checks the built web bundle for keys.
New logic gets tests next to its source (`foo.ts` → `foo.test.ts`, Vitest).

## Working with Claude Code

`CLAUDE.md` holds the rules Claude Code follows here: keys stay on the server, every model output
is validated with zod, and every paid call goes through the cost wrapper.

Agents in `.claude/agents/`:

- **reviewer**: read-only review of the latest changes for bugs, security problems, cost leaks
  and missing tests, grouped by severity. Run it at the end of each phase and before merging.
- **security-reviewer**: narrower read-only review for anything touching untrusted input, the
  WebSocket server, the generate endpoint or secrets.
- **test-writer**: drafts Vitest tests for existing code; writes only test files and reports bugs
  instead of fixing them.

In Claude Code, for example:

> Use the reviewer agent on my latest changes.

A hook (`.claude/hooks/check-before-commit.sh`) runs lint, typecheck and tests before Claude Code
commits.

## Evals

21 sketches through three setups, scored by an AI judge and checked by hand: the brief beats
sending the sketch straight to the image model, and the low image tier is as good as medium for
72% less. The hand check also showed the judge overrating one setup by over a point, which is the
next thing to fix. Details, numbers and how to run it: [apps/server/evals/README.md](apps/server/evals/README.md).

## Next (planned)

- Fix the eval judge's rubric ("is it a finished picture?") and rerun.
- Draft-then-final generation.
- Later: text, shapes and a select tool.
