import { AgentAddress, Client } from 'langsmith';
import { getCurrentRunTree, traceable } from 'langsmith/traceable';
import { NotBilledError, type CostEntry } from './cost';

// LangSmith tracing for Generate: one trace per job, with a child run for each step (moderation,
// the vision call, the image call) and each paid call's cost on its run. All LangSmith code lives
// in this file. Tracing only watches: it never changes what a job does, never fails one, and never
// makes the job wait for the network (the SDK sends runs in the background, in batches).

export type TracingConfig = {
  apiKey: string;
  // LANGSMITH_ENDPOINT: the region's API address.
  endpoint: string;
  // Where runs go: an agent (LANGSMITH_AGENT_ID + LANGSMITH_AGENT_ENVIRONMENT) or else a project.
  destination: { agent: { id: string; environment: string } } | { project: string };
  // false (the default): sketches and pictures are replaced by a short description.
  traceImages: boolean;
};

export const DEFAULT_PROJECT = 'sketch-canvas';

// null = tracing is off: LANGSMITH_TRACING isn't "true", or there is no key. With both set, the
// endpoint must be given and use https (it receives the key): otherwise the SDK would pick one
// itself, the US region or a CLI profile's, and a typo should stop the server, not send the key
// somewhere else.
export function readTracingConfig(env: Record<string, string | undefined>): TracingConfig | null {
  const apiKey = env.LANGSMITH_API_KEY?.trim();
  if (env.LANGSMITH_TRACING?.trim() !== 'true' || !apiKey) return null;
  const endpoint = env.LANGSMITH_ENDPOINT?.trim() ?? '';
  if (!/^https:\/\/[^/\s]+/.test(endpoint)) {
    throw new Error('LANGSMITH_ENDPOINT must be your region\'s https address, e.g. https://eu.api.smith.langchain.com.');
  }
  const agentId = env.LANGSMITH_AGENT_ID?.trim();
  const agentEnvironment = env.LANGSMITH_AGENT_ENVIRONMENT?.trim();
  return {
    apiKey,
    endpoint,
    destination:
      agentId && agentEnvironment
        ? { agent: { id: agentId, environment: agentEnvironment } }
        : { project: env.LANGSMITH_PROJECT?.trim() || DEFAULT_PROJECT },
    traceImages: env.LANGSMITH_TRACE_IMAGES?.trim() === 'true',
  };
}

// What a step run says about the call it wraps. LangSmith reads ls_provider and ls_model_name.
export type StepInfo = { runType: 'llm' | 'tool'; provider: string; model: string };

export type Tracing = {
  // Runs one Generate job as the parent run of a trace.
  // cacheHit: the job reused a cached picture (generate.ts), so it has no AI calls under it.
  job: <T>(info: { roomId: string; jobId: string; cacheHit: boolean }, work: () => Promise<T>) => Promise<T>;
  // Wraps one step of a job (a function of one argument) so each call becomes a child run.
  step: <A, R>(name: string, info: StepInfo, fn: (arg: A) => Promise<R>) => (arg: A) => Promise<R>;
  // A paid call's cost (from paidCall), put on the run it was made in. Never throws.
  recordCost: (entry: CostEntry) => void;
  // Waits (up to `timeoutMs`) for queued runs to be sent. For shutdown. Never throws.
  flush: (timeoutMs?: number) => Promise<void>;
};

// Tracing off: everything runs exactly as without this file.
export const NO_TRACING: Tracing = {
  job: (_info, work) => work(),
  step: (_name, _info, fn) => fn,
  recordCost: () => {},
  flush: async () => {},
};

// Replaces image data with a short description, e.g. "image/png, 83 KB, 800x600", wherever it
// sits: a sketch ({ base64, width, height }) or a picture ({ png, width, height }, or a bare
// Uint8Array). With traceImages, sends it as a data: URL instead (raw bytes would serialize as a
// huge object of numbers). Everything else is copied as is.
export function redactImages(value: unknown, traceImages: boolean): unknown {
  if (ArrayBuffer.isView(value)) return describeImage(bytesOf(value), value.byteLength, traceImages);
  if (typeof value === 'string' && value.startsWith('data:image/')) return traceImages ? value : 'image (data: URL)';
  if (Array.isArray(value)) return value.map((item) => redactImages(item, traceImages));
  if (typeof value !== 'object' || value === null) return value;
  const record = value as Record<string, unknown>;
  const size = typeof record.width === 'number' && typeof record.height === 'number' ? `${record.width}x${record.height}` : undefined;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    if (key === 'base64' && typeof item === 'string') {
      out[key] = describeImage(item, Math.floor((item.length * 3) / 4), traceImages, size);
    } else if (ArrayBuffer.isView(item)) {
      out[key] = describeImage(bytesOf(item), item.byteLength, traceImages, size);
    } else {
      out[key] = redactImages(item, traceImages);
    }
  }
  return out;
}

const bytesOf = (view: ArrayBufferView) => new Uint8Array(view.buffer, view.byteOffset, view.byteLength);

function describeImage(data: string | Uint8Array, bytes: number, traceImages: boolean, size?: string): string {
  if (traceImages) {
    const base64 = typeof data === 'string' ? data : Buffer.from(data).toString('base64');
    return `data:image/png;base64,${base64}`;
  }
  return ['image/png', `${Math.max(1, Math.round(bytes / 1024))} KB`, size].filter(Boolean).join(', ');
}

// The SDK logs a failed upload with LangSmith's answer in the message, and that answer (or a
// proxy's) can echo what was sent. This drops the body of every error answer, keeping the status
// and headers (the SDK reads Retry-After on a 429), so its logs say only what failed.
export function withoutErrorBodies(fetchFn: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await fetchFn(input, init);
    if (response.ok) return response;
    await response.body?.cancel().catch(() => {});
    return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

// The cost fields LangSmith shows (usage_metadata) plus the cost-log.jsonl line's own fields, so a
// run and its log line can be matched.
export function costMetadata(entry: CostEntry): Record<string, unknown> {
  const inputTokens = entry.inputTokens ?? 0;
  const outputTokens = entry.outputTokens ?? 0;
  return {
    usage_metadata: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
      total_cost: entry.usd,
    },
    ls_model_name: entry.model,
    cost: {
      usd: entry.usd,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      latencyMs: entry.latencyMs,
      model: entry.model,
      ok: entry.ok,
    },
  };
}

// The error a run records: the error's name (and a NotBilledError's status and code), never its
// message, which could carry the request (the sketch, the prompt) or a provider's details.
class TracedFailure extends Error {
  constructor(original: unknown) {
    super('');
    this.name = safeErrorName(original);
  }
}

export function safeErrorName(error: unknown): string {
  try {
    if (error instanceof NotBilledError) return `NotBilledError (HTTP ${error.status}${error.code ? ` ${error.code}` : ''})`;
    return error instanceof Error ? String(error.name) : typeof error;
  } catch {
    return 'unknown';
  }
}

type RunOptions = {
  name: string;
  runType: string;
  metadata: Record<string, unknown>;
  // A result that is a failure without being an error (a job that ends { status: 'failed' }):
  // returns the text the run should record as its error. The caller still gets the result.
  failureOf?: (value: unknown) => string | null;
  // Metadata to add to the run from its result, e.g. how a job ended.
  endingOf?: (value: unknown) => Record<string, unknown> | null;
};

// A job's outcome when it failed without throwing (refused or unusable brief). Its `error` is one
// of the fixed player messages in generate.ts, so it is safe to send.
function failedJobMessage(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null;
  const { status, error } = value as { status?: unknown; error?: unknown };
  return status === 'failed' ? (typeof error === 'string' ? error : 'failed') : null;
}

// How a job ended, for filtering runs in LangSmith: { outcome: 'done' | 'failed' | 'stopped',
// reason?: e.g. 'budget-room' }. The reason is one of generate.ts's own codes; anything else is
// left out.
export function jobEnding(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null) return null;
  const { status, reason } = value as { status?: unknown; reason?: unknown };
  if (status !== 'done' && status !== 'failed' && status !== 'stopped') return null;
  return typeof reason === 'string' && /^[a-z0-9-]{1,40}$/.test(reason) ? { outcome: status, reason } : { outcome: status };
}

class FailedOutcome extends Error {
  constructor(message: string) {
    super('');
    this.name = message;
  }
}

// jobMetadata goes on every job's run, e.g. { mode: 'generate', imageTier: 'low' }. Tests pass a
// fake `fetch`, so nothing leaves the machine.
export function createTracing(config: TracingConfig, options: { jobMetadata?: Record<string, unknown>; fetch?: typeof fetch } = {}): Tracing {
  const destination =
    'agent' in config.destination
      ? { address: new AgentAddress(config.destination.agent.id, config.destination.agent.environment) }
      : { project_name: config.destination.project };
  const langsmith = new Client({
      apiKey: config.apiKey,
      apiUrl: config.endpoint,
      // Never hold a finished job until its trace is sent (the SDK's serverless mode).
      blockOnRootRunFinalization: false,
      // Leaves out the runtime block and the LANGSMITH_* variables the SDK would add to every
      // run's metadata.
      omitTracedRuntimeInfo: true,
      fetchImplementation: withoutErrorBodies(options.fetch ?? fetch),
    });
  const redact = (value: unknown) => redactImages(value, config.traceImages) as Record<string, unknown>;

  // Calls fn(arg) inside a run. However tracing fails, fn runs exactly once and its own result or
  // error comes back unchanged: if tracing breaks before fn starts, fn runs untraced; if it breaks
  // after, the result fn already gave is used.
  async function traced<A, R>(options: RunOptions, fn: (arg: A) => Promise<R>, arg: A): Promise<R> {
    let started = false;
    let result: { value: R } | undefined;
    let failure: { error: unknown } | undefined;
    const work = async (input: A): Promise<R> => {
      started = true;
      try {
        result = { value: await fn(input) };
      } catch (error) {
        failure = { error };
        throw new TracedFailure(error);
      }
      const ending = options.endingOf?.(result.value);
      if (ending) addMetadata(ending);
      // Marks the run as failed; traced() below still hands the result back.
      const failed = options.failureOf?.(result.value);
      if (failed) throw new FailedOutcome(failed);
      return result.value;
    };
    try {
      // The SDK's TraceableFunction type can't be called when the wrapped function is generic
      // (A and R here): its overload matching resolves to {}. The function itself takes and
      // returns exactly what `work` does.
      const run = traceable(work, {
        name: options.name,
        run_type: options.runType,
        metadata: options.metadata,
        client: langsmith,
        tracingEnabled: true,
        ...destination,
        processInputs: (inputs) => redact(inputs),
        processOutputs: (outputs) => redact(outputs),
      }) as unknown as (input: A) => Promise<R>;
      return await run(arg);
    } catch (error) {
      if (failure) throw failure.error;
      if (result) return result.value;
      if (!started) {
        console.error(`tracing: could not start a run (${safeErrorName(error)})`);
        return fn(arg);
      }
      throw error; // work started but neither returned nor threw: not expected from the SDK
    }
  }

  // Adds to the metadata of the run we are in. Never throws: tracing only watches.
  function addMetadata(metadata: Record<string, unknown>): void {
    try {
      const run = getCurrentRunTree(true);
      if (run) run.metadata = metadata; // the setter merges
    } catch (error) {
      console.error(`tracing: could not add to a run (${safeErrorName(error)})`);
    }
  }

  return {
    job: (info, work) =>
      traced(
        {
          name: `generate ${info.jobId}`,
          runType: 'chain',
          metadata: { ...options.jobMetadata, ...info },
          failureOf: failedJobMessage,
          endingOf: jobEnding,
        },
        () => work(),
        info,
      ),
    step: (name, info, fn) => (arg) =>
      traced({ name, runType: info.runType, metadata: { ls_provider: info.provider, ls_model_name: info.model } }, fn, arg),
    // Assumes one paid call per step (true today): a second one would replace the first's cost on
    // the run. A cost that arrives after its run ended (the job's deadline passed) is not added to
    // the trace; cost-log.jsonl still has it.
    recordCost: (entry) => addMetadata(costMetadata(entry)),
    flush: async (timeoutMs = 5_000) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          langsmith.awaitPendingTraceBatches(),
          new Promise((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
          }),
        ]);
      } catch (error) {
        console.error(`tracing: could not send the last traces (${safeErrorName(error)})`);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
