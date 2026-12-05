import { AsyncLocalStorage } from 'node:async_hooks';
import type { CostEntry } from './cost';

// What one Generate job has cost: the sum of its paid calls, as paidCall logged them. Feeds the
// cost meter. `estimated`: at least one call failed or was cut off (Stop, timeout), so its reserved
// estimate was counted instead of real usage: the total is an upper bound, not exact.
export type JobCost = { usd: number; inputTokens: number; outputTokens: number; estimated: boolean };

export const emptyJobCost = (): JobCost => ({ usd: 0, inputTokens: 0, outputTokens: 0, estimated: false });

// The job whose work is running right now. Node carries it through every await inside `run`, so
// a paid call deep in the pipeline adds to its own job without anything being passed down.
const current = new AsyncLocalStorage<JobCost>();

// Runs a job's work; every paid call made inside it is added to `cost`.
export function measureJobCost<T>(cost: JobCost, work: () => Promise<T>): Promise<T> {
  return current.run(cost, work);
}

// paidCall's onEntry: adds a call to the job it was made in. A call outside a job does nothing.
export function addToJobCost(entry: CostEntry): void {
  const cost = current.getStore();
  if (!cost) return;
  cost.usd += entry.usd;
  cost.inputTokens += entry.inputTokens ?? 0;
  cost.outputTokens += entry.outputTokens ?? 0;
  if (!entry.ok) cost.estimated = true;
}
