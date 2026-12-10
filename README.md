# Sketch Canvas

A multiplayer drawing canvas that turns a sketch into an AI image. Friends draw together in a room;
when someone clicks Generate, a vision model writes a structured brief of the sketch, and the brief
becomes the prompt for an image model. Everyone in the room sees the picture.

Built as an AI engineering project: structured outputs, context engineering, cost control, evals
and guardrails.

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

- Web: http://localhost:5173 (the URL gets a room hash; open it in two browsers to draw together)
- Server: http://localhost:1234 (Yjs sync over WebSocket, plus `/api/*`)

The canvas works without any keys. For Generate, fill in `.env` at the repo root:

| Variable | What it does |
| --- | --- |
| `ANTHROPIC_API_KEY` | The sketch brief (Claude Haiku). Without it, Generate answers 503. |
| `IMAGE_API_KEY` | OpenAI key for the content check and the picture. Without it, Generate stops after the brief. |
| `DAILY_BUDGET_USD` | Spending cap for the whole server per UTC day (default $2). |
| `ROOM_BUDGET_USD` | Spending cap for one room per UTC day (default $0.50). |
| `ALLOWED_ORIGINS` | Pages allowed to call the API, comma-separated (default `http://localhost:5173`). |

Keys stay on the server and are never sent to the browser. Clicking Generate with real keys spends
real money (about $0.018 per picture at the dev tier).

## What works now

- **Drawing:** pen and eraser, seven colors, three line sizes, clear, fullscreen. Select, text,
  shapes, more colors, undo and redo are in the toolbar but not built yet (shown disabled).
- **Multiplayer:** shared rooms by link, live strokes while they are drawn, cursors and names,
  people counted once even with several tabs open.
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
  Result button. While the panel is open, the canvas slides aside and can't be drawn on.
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

## Layout

```
apps/web      React + Konva canvas, Yjs client, result panel; CSS Modules + src/styles/tokens.css
apps/server   Hono HTTP, Yjs WebSocket sync, generate pipeline, cost wrapper and log
.claude/      Claude Code agents and the pre-commit hook
CLAUDE.md     project rules that Claude Code follows
```

Generated pictures are stored in `apps/server/data/images` (gitignored; `DATA_DIR/images` when deployed).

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
- Later: undo and redo, text, shapes and a select tool.
