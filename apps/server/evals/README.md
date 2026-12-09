# Evals

Two questions: does Claude's brief make better pictures than sending the sketch straight to the image
model, and is the low image tier good enough?

## How it works

21 hand-drawn sketches (800×600 PNGs, the same export the app sends; kept out of the repo except the
three shown on the landing page, apps/web/public/showcase; passed with `--sketches <folder>`, default
`evals/sketches/`, which is gitignored) go through three setups:

| Setup | What happens | Image tier |
| --- | --- | --- |
| A: sketch to image | the sketch itself goes to OpenAI's image model (edit endpoint) with a fixed generic prompt; no Claude | low |
| B: brief to image | the app today: Claude Haiku writes a brief, it becomes the image prompt, moderation, then the image model | low |
| C: brief to image | B's brief and prompt, word for word; only the tier changes | medium |

Claude Sonnet 5.5 judges every picture against its sketch, without knowing the setup, and scores it
1–5 on layout (same composition), subject (shows what the sketch shows) and flaws (5 = none). Its
answer is checked with zod. Then 10 pictures are scored by hand to check the judge.

Every paid call goes through `paidCall` with the eval's own log and cap (`EVAL_BUDGET_USD`, default
$2 a day), separate from the app's budget.

```bash
pnpm --filter @sketch/server eval --sketches <folder>              # a new run (about $1.90 for 21)
pnpm --filter @sketch/server eval --sketches <folder> --limit 1    # try one sketch first
pnpm --filter @sketch/server eval --sketches <folder> --resume evals/runs/<run>   # finish a run (add --retry-failed to redo failures)
pnpm --filter @sketch/server eval --hand evals/runs/<run>          # pick 10 pictures to score by hand
pnpm --filter @sketch/server eval --agreement evals/runs/<run>     # compare your scores with the judge's
```

Each run folder has `results.jsonl` (one line per sketch and setup: brief, prompt, cost, time,
scores, the judge's reason), `summary.json`, `chart.svg`, and the hand check. The sketches and the
pictures (about 50 MB a run) are not committed. Paths are relative to `apps/server`.

## Results: run of 2026-12-05

63 pictures, none failed, $1.88 in all (judge included).

| Setup | Judge score | Layout | Subject | Flaws | Cost per picture | Time per picture |
| --- | --- | --- | --- | --- | --- | --- |
| A: sketch to image, low | 4.56 | 4.71 | 4.62 | 4.33 | $0.0232 | 4.7 s |
| B: brief to image, low | 4.38 | 3.71 | 4.57 | 4.86 | $0.0178 | 6.0 s |
| C: brief to image, medium | 4.40 | 4.05 | 4.38 | 4.76 | $0.0307 | 6.8 s |

![Cost per picture against the judge's score](runs/2026-12-05T17-49-48-147Z/chart.svg)

**Read the chart with care: the judge was wrong about A.** By the judge, A is best. Checked by hand
(10 pictures, 30 scores), the judge was on average 0.6 points more generous than a person, only 73%
of its scores were within 1 point, and nearly all of the gap was on A:

| Setup | Judge | By hand |
| --- | --- | --- |
| A | 4.50 | 3.25 |
| B | 4.44 | 4.56 |
| C | 4.11 | 3.67 |

By eye, A is a flop: it keeps the sketch's shapes almost line for line (so "layout" scores high) but
doesn't turn them into a finished picture, except when the sketch is only words. The rubric never
asks whether the result looks like a finished picture, so the judge rewarded copying.

**Conclusions**

- **Keep B, the app as it is.** The brief is worth it: without it the picture is a traced sketch.
- **Keep the low tier.** Medium costs 72% more and scored about the same (+0.02 by the judge; by
  hand neither B nor C is consistently better).
- **The judge needs a fix before its numbers count on their own:** a "finished picture" criterion in
  the rubric, then a rerun and a new hand check.

## Next

- Add the "finished picture" criterion, rerun, and check the judge against hand scores again.
- Try a fourth setup: the sketch and the brief together, which might keep the layout and the polish.
