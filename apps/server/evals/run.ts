import { appendFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { BudgetExceededError } from '../src/budget';
import { createCostTracker, NotBilledError } from '../src/cost';
import { createDescribeSketchForKey, type SketchImage } from '../src/describeSketch';
import { createPictureCallsForKey, IMAGE_SIZE, type ImageTier } from '../src/generateImage';
import { buildImagePrompt } from '../src/imagePrompt';
import { addToJobCost, emptyJobCost, measureJobCost } from '../src/jobCost';
import { createJudgeForKey } from '../src/judge';
import { readPngInfo } from '../src/png';
import {
  agreement,
  chartSvg,
  GENERIC_PROMPT,
  paired,
  parseResults,
  pending,
  pickForHand,
  summarize,
  totalUsd,
  type HumanScore,
  type ResultLine,
  type Setup,
} from './evalLib';

// The eval run (pnpm --filter @sketch/server eval). Every paid call goes through paidCall with the
// eval's own log and cap (evals/cost-log.jsonl, EVAL_BUDGET_USD, default $2), so the app's budget is
// untouched. Like the app's, the cap is per UTC day: every run that day shares it, and a run that
// goes past midnight UTC starts a fresh one. Each finished sketch × setup is appended to results.jsonl at once, so a crash loses at
// most the call in flight, and --resume does only what is missing.
//
//   pnpm --filter @sketch/server eval --sketches <dir>   a new run of every sketch in <dir> (default evals/sketches)
//   pnpm --filter @sketch/server eval --limit 1          a new run of the first sketch only (a cheap try)
//   pnpm --filter @sketch/server eval --resume <run>     finish a run (paths are relative to apps/server)
//   ... --resume <run> --retry-failed                    also do failed items again (they cost again)
//   pnpm --filter @sketch/server eval --hand <run>       write human-scores.json to fill in (10 pictures)
//   pnpm --filter @sketch/server eval --agreement <run>  compare your scores with the judge's

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The sketches are not in the repo: --sketches <folder>, or evals/sketches/ (gitignored) by default.
const DEFAULT_SKETCHES = path.join(HERE, 'sketches');
const RUNS = path.join(HERE, 'runs');
const ROOM = 'eval'; // the "room" the eval's paid calls are counted under

const TIERS: Record<Setup, ImageTier> = { A: 'low', B: 'low', C: 'medium' };

function errorName(error: unknown): string {
  if (error instanceof NotBilledError) return `NotBilledError (HTTP ${error.status})`;
  return error instanceof Error ? error.name : typeof error;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    if (i === -1) return undefined;
    const value = args[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`${name} needs a value.`);
    return value;
  };

  const handRun = flag('--hand');
  if (handRun !== undefined) return writeHandTemplate(path.resolve(handRun));
  const agreementRun = flag('--agreement');
  if (agreementRun !== undefined) return printAgreement(path.resolve(agreementRun));

  try {
    loadEnvFile(path.join(HERE, '../../../.env'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const anthropicKey = process.env.ANTHROPIC_API_KEY?.trim();
  const imageKey = process.env.IMAGE_API_KEY?.trim();
  if (!anthropicKey || !imageKey) throw new Error('The eval needs ANTHROPIC_API_KEY and IMAGE_API_KEY in .env.');
  const budget = Number(process.env.EVAL_BUDGET_USD ?? 2);
  if (!(budget > 0 && budget <= 10)) throw new Error('EVAL_BUDGET_USD must be a number of dollars between 0 and 10.');

  const costs = createCostTracker({
    limits: { dailyUsd: budget, roomDailyUsd: budget },
    logPath: path.join(HERE, 'cost-log.jsonl'),
    onEntry: addToJobCost,
  });
  await costs.loadToday();
  const describe = createDescribeSketchForKey(anthropicKey, costs);
  const judge = createJudgeForKey(anthropicKey, costs);
  const { checkContent, generateImage } = createPictureCallsForKey(imageKey, costs);

  const resume = flag('--resume');
  const runDir = resume ? path.resolve(resume) : path.join(RUNS, new Date().toISOString().replace(/[:.]/g, '-'));
  await mkdir(path.join(runDir, 'pictures'), { recursive: true });
  const resultsPath = path.join(runDir, 'results.jsonl');
  let lines = parseResults(await readFile(resultsPath, 'utf8').catch(() => ''));
  // --retry-failed: failed lines go to failed.jsonl (kept for the record) and are done again. A C whose
  // B is retried is retried too, so it uses the new brief.
  if (args.includes('--retry-failed')) {
    const retryB = new Set(lines.filter((l) => l.setup === 'B' && !l.ok).map((l) => l.sketch));
    const failed = lines.filter((l) => !l.ok || (l.setup === 'C' && retryB.has(l.sketch)));
    lines = lines.filter((l) => !failed.includes(l));
    if (failed.length > 0) await appendFile(path.join(runDir, 'failed.jsonl'), failed.map((l) => `${JSON.stringify(l)}\n`).join(''));
    // Written to a temporary file, then renamed over: a crash mid-write can't empty the results.
    await writeFile(`${resultsPath}.tmp`, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
    await rename(`${resultsPath}.tmp`, resultsPath);
    console.log(`retrying ${failed.length} failed item(s)`);
  }

  const limitFlag = flag('--limit');
  const limit = limitFlag === undefined ? Infinity : Number(limitFlag);
  if (!(Number.isInteger(limit) || limit === Infinity) || limit < 1) throw new Error('--limit needs a whole number of sketches.');
  const sketchDir = path.resolve(flag('--sketches') ?? DEFAULT_SKETCHES);
  const sketches = (await readdir(sketchDir)).filter((name) => name.endsWith('.png')).sort().slice(0, limit);
  const todo = pending(sketches, lines);
  console.log(`run: ${runDir}\n${sketches.length} sketches, ${todo.length} to do, eval budget $${budget} (spent today $${costs.spentUsd().toFixed(4)})`);

  // Runs one step of a line and writes what its paid calls cost and how long it took into the
  // line, also when it throws: a call that failed after being billed still counts (at its estimate).
  async function step<T>(line: ResultLine, name: 'brief' | 'image' | 'judge', work: () => Promise<T>): Promise<T> {
    const cost = emptyJobCost();
    const started = performance.now();
    try {
      return await measureJobCost(cost, work);
    } finally {
      line.usd[name] = cost.usd;
      line.latencyMs[name] = Math.round(performance.now() - started);
      if (cost.estimated) line.estimated = true;
    }
  }

  for (const { sketch, setup } of todo) {
    const png = await readFile(path.join(sketchDir, sketch));
    const info = readPngInfo(png);
    if (!info) throw new Error(`${sketch} is not a PNG.`);
    const sketchImage: SketchImage = { base64: png.toString('base64'), width: info.width, height: info.height };
    const line: ResultLine = { sketch, setup, ok: false, usd: { brief: 0, image: 0, judge: 0 }, latencyMs: {} };
    try {
      // The prompt, and for A the sketch itself.
      let prompt: string;
      if (setup === 'A') {
        prompt = GENERIC_PROMPT;
      } else if (setup === 'B') {
        const brief = await step(line, 'brief', () => describe({ roomId: ROOM, image: sketchImage }));
        if (!brief.ok) throw Object.assign(new Error(), { name: `brief ${brief.reason} (${brief.detail})` });
        line.subject = brief.brief.subject;
        prompt = buildImagePrompt(brief.brief);
        await checkContent(prompt); // the app's moderation step, free
      } else {
        // C: B's brief and prompt, so only the tier differs. Its cost is B's (paid once).
        const b = lines.find((other) => other.sketch === sketch && other.setup === 'B');
        if (!b?.prompt) throw Object.assign(new Error(), { name: 'no brief from B' });
        prompt = b.prompt;
        line.subject = b.subject;
        line.usd.brief = b.usd.brief;
        line.latencyMs.brief = b.latencyMs.brief;
      }
      line.prompt = prompt;

      const image = await step(line, 'image', () =>
        generateImage({ roomId: ROOM, prompt, tier: TIERS[setup], ...(setup === 'A' ? { image: png } : {}) }),
      );
      const file = `pictures/${sketch.replace(/\.png$/, '')}-${setup}.png`;
      await writeFile(path.join(runDir, file), image.png);
      line.picture = file;

      const verdict = await step(line, 'judge', () =>
        judge({
          roomId: ROOM,
          sketch: sketchImage,
          picture: { base64: Buffer.from(image.png).toString('base64'), width: image.width, height: image.height },
        }),
      );
      if (!verdict.ok) throw Object.assign(new Error(), { name: `judge ${verdict.reason}` });
      const { reason, ...scores } = verdict.scores;
      line.scores = scores;
      line.judgeReason = reason;
      line.ok = true;
    } catch (error) {
      line.error = errorName(error);
      if (error instanceof BudgetExceededError) {
        console.log(`stopped: the eval budget ($${budget}) is used up. Finish later with --resume.`);
        break; // no line: --resume does it (a brief already paid for here is redone, a fraction of a cent)
      }
    }
    lines.push(line);
    await appendFile(resultsPath, `${JSON.stringify(line)}\n`);
    const score = line.scores ? ` scores ${line.scores.layout}/${line.scores.subject}/${line.scores.flaws}` : '';
    const spent = line.usd.image + line.usd.judge + (setup === 'C' ? 0 : line.usd.brief); // C's brief is B's
    console.log(`${sketch} ${setup}: ${line.ok ? 'ok' : `failed (${line.error})`}${score} $${spent.toFixed(4)}`);
  }

  await writeSummary(runDir, lines);
}

async function writeSummary(runDir: string, lines: ResultLine[]): Promise<void> {
  const setups = summarize(lines);
  const summary = { size: IMAGE_SIZE, sketches: new Set(lines.map((l) => l.sketch)).size, totalUsd: totalUsd(lines), setups, paired: paired(lines) };
  await writeFile(path.join(runDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  await writeFile(path.join(runDir, 'chart.svg'), chartSvg(setups));
  console.table(
    setups.map((s) => ({
      setup: s.label,
      pictures: s.pictures,
      failed: s.failed,
      score: s.score?.toFixed(2),
      layout: s.layout?.toFixed(2),
      subject: s.subject?.toFixed(2),
      flaws: s.flaws?.toFixed(2),
      '$/picture': s.usdPerPicture?.toFixed(4),
      's/picture': s.secondsPerPicture?.toFixed(1),
    })),
  );
  const p = summary.paired;
  const diff = (d: number | null) => (d === null ? '-' : `${d >= 0 ? '+' : ''}${d.toFixed(2)}`);
  console.log(`paired over ${p.sketches} sketches judged in all three setups: B-A ${diff(p.bMinusA)}, C-B ${diff(p.cMinusB)}`);
  console.log(`total spent in this run (judge included): $${summary.totalUsd.toFixed(4)}`);
}

async function writeHandTemplate(runDir: string): Promise<void> {
  const lines = parseResults(await readFile(path.join(runDir, 'results.jsonl'), 'utf8'));
  const template: HumanScore[] = pickForHand(lines).map((line) => ({
    sketch: line.sketch,
    setup: line.setup,
    sketchFile: path.join('sketches', line.sketch),
    picture: path.join(path.relative(HERE, runDir), line.picture ?? ''),
    layout: null,
    subject: null,
    flaws: null,
  }));
  const out = path.join(runDir, 'human-scores.json');
  await writeFile(out, `${JSON.stringify(template, null, 2)}\n`);
  console.log(`Fill in 1-5 for each layout, subject and flaws in ${out} (open the sketch and the picture side by side), then run --agreement.`);
}

async function printAgreement(runDir: string): Promise<void> {
  const lines = parseResults(await readFile(path.join(runDir, 'results.jsonl'), 'utf8'));
  const hand = JSON.parse(await readFile(path.join(runDir, 'human-scores.json'), 'utf8')) as HumanScore[]; // our own template
  const a = agreement(lines, hand);
  await writeFile(path.join(runDir, 'agreement.json'), `${JSON.stringify(a, null, 2)}\n`);
  console.log(a);
}

await main();
