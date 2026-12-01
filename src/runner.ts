import { executorFor, type MailMessage, type StepContext } from "./steps/index.js";
import type { RunStore } from "./store.js";
import type { AppConfig, FetchLike, JobDefinition, LogEntry, RunRecord, RunStatus, RunTrigger, StepResult } from "./types.js";

export interface RunnerDeps {
  config: AppConfig;
  store: RunStore;
  fetch?: FetchLike;
  env?: NodeJS.ProcessEnv;
  /** Receives `notify` stdout messages. Defaults to process.stdout. */
  stdout?: (text: string) => void;
  sendMail?: (msg: MailMessage) => Promise<void>;
  /** Called for every log line (in addition to being stored). */
  onLog?: (entry: LogEntry & { runId: number; job: string; attempt: number }) => void;
  /** Injectable sleep for retry backoff (tests). Must reject/resolve early when the signal aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
}

export interface RunOptions {
  trigger: RunTrigger;
  scheduledAt?: number | null;
  /** Abort to cancel the run (used by the "replace" concurrency policy and shutdown). */
  signal?: AbortSignal;
  /** Existing run row (e.g. created as "queued"). */
  runId?: number;
  /** Called as soon as the run row exists. */
  onStart?: (runId: number) => void;
}

class TimeoutError extends Error {
  constructor(ms: number, what: string) {
    super(`${what} timed out after ${ms}ms`);
    this.name = "TimeoutError";
  }
}

class CancelledError extends Error {
  constructor(reason?: unknown) {
    super(reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "run cancelled");
    this.name = "CancelledError";
  }
}

export function backoffDelay(policy: JobDefinition["retry"], retryNumber: number): number {
  const raw = policy.backoff === "fixed" ? policy.delayMs : policy.delayMs * 2 ** (retryNumber - 1);
  return Math.min(raw, policy.maxDelayMs);
}

export const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new CancelledError(signal.reason));
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new CancelledError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Runs `promise` but settles early when `signal` aborts, so a step that
 * ignores its AbortSignal cannot hang the run past its timeout.
 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(signal.aborted ? signal.reason : e);
      },
    );
  });
}

interface AttemptResult {
  status: "success" | "halted" | "failed" | "timeout" | "cancelled";
  error?: string;
  steps: StepResult[];
  outputs: Record<string, unknown>;
}

/** Executes a job once (with retries) and persists the run. Never throws for job failures. */
export async function runJob(job: JobDefinition, deps: RunnerDeps, opts: RunOptions): Promise<RunRecord> {
  const { store, config } = deps;
  const now = deps.now ?? Date.now;
  const fetchImpl = deps.fetch ?? (globalThis.fetch as FetchLike);
  const env = deps.env ?? process.env;
  const sleep = deps.sleep ?? defaultSleep;
  const stdout = deps.stdout ?? ((t: string) => void process.stdout.write(`${t}\n`));

  let runId: number;
  if (opts.runId !== undefined) {
    runId = opts.runId;
    store.startRun(runId, now());
  } else {
    runId = store.createRun({ job: job.name, trigger: opts.trigger, scheduledAt: opts.scheduledAt ?? null, startedAt: now() });
  }
  opts.onStart?.(runId);

  let attempt = 0;
  const log = (level: LogEntry["level"], message: string, step?: string) => {
    const entry: LogEntry = { ts: now(), level, message, ...(step ? { step } : {}) };
    store.appendLog(runId, entry, attempt);
    deps.onLog?.({ ...entry, runId, job: job.name, attempt });
  };

  const lastOutputs = store.lastCompletedOutputs(job.name, runId);
  const usage = { inputTokens: 0, outputTokens: 0, costUsd: null as number | null };
  const external = opts.signal;
  const maxAttempts = job.retry.retries + 1;
  let result: AttemptResult = { status: "failed", error: "not started", steps: [], outputs: {} };

  log("info", `run #${runId} started (${opts.trigger}${maxAttempts > 1 ? `, up to ${maxAttempts} attempts` : ""})`);

  for (attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) log("info", `attempt ${attempt}/${maxAttempts}`);
    result = await runAttempt();
    if (result.status === "success" || result.status === "halted" || result.status === "cancelled") break;
    if (attempt < maxAttempts) {
      const delay = backoffDelay(job.retry, attempt);
      log("warn", `attempt ${attempt} ${result.status}: ${result.error ?? ""}; retrying in ${delay}ms`);
      try {
        await sleep(delay, external ?? new AbortController().signal);
      } catch (e) {
        result = { ...result, status: "cancelled", error: `cancelled while waiting to retry: ${(e as Error).message}` };
        break;
      }
    }
  }
  attempt = Math.min(attempt, maxAttempts);

  const finalStatus: RunStatus = result.status;
  if (finalStatus === "success" || finalStatus === "halted") log("info", `run ${finalStatus}`);
  else log("error", `run ${finalStatus}: ${result.error ?? "unknown error"}`);

  store.finishRun(
    runId,
    {
      status: finalStatus,
      attempts: attempt,
      finishedAt: now(),
      error: result.error ?? null,
      steps: result.steps,
      outputs: result.outputs,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd: usage.costUsd,
    },
    config.maxStoredOutputBytes,
  );
  store.prune(job.name, config.history.keep);
  return store.getRun(runId) as RunRecord;

  async function runAttempt(): Promise<AttemptResult> {
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(new CancelledError(external?.reason));
    if (external?.aborted) onExternalAbort();
    external?.addEventListener("abort", onExternalAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new TimeoutError(job.timeoutMs, "job")), job.timeoutMs);

    const stepsOut: Record<string, unknown> = {};
    const results: StepResult[] = [];
    const scope: Record<string, unknown> = {
      steps: stepsOut,
      vars: job.vars,
      env,
      job: { name: job.name, description: job.description ?? "" },
      run: { id: runId, attempt, trigger: opts.trigger, startedAt: new Date(now()).toISOString(), scheduledAt: opts.scheduledAt ?? null },
      last: { exists: lastOutputs !== undefined, steps: lastOutputs ?? {} },
    };

    try {
      for (let i = 0; i < job.steps.length; i++) {
        const step = job.steps[i]!;
        const started = now();
        const stepController = new AbortController();
        const onParentAbort = () => stepController.abort(controller.signal.reason);
        if (controller.signal.aborted) onParentAbort();
        controller.signal.addEventListener("abort", onParentAbort, { once: true });
        const stepTimer =
          step.timeoutMs !== undefined ? setTimeout(() => stepController.abort(new TimeoutError(step.timeoutMs!, `step "${step.id}"`)), step.timeoutMs) : undefined;
        const ctx: StepContext = {
          job,
          config,
          scope,
          fetch: fetchImpl,
          env,
          signal: stepController.signal,
          log: (level, message) => log(level, message, step.id),
          addUsage: (u) => {
            usage.inputTokens += u.inputTokens;
            usage.outputTokens += u.outputTokens;
            if (u.costUsd !== null) usage.costUsd = (usage.costUsd ?? 0) + u.costUsd;
          },
          stdout,
          ...(deps.sendMail ? { sendMail: deps.sendMail } : {}),
        };
        try {
          const outcome = await raceAbort(executorFor(step)(step, ctx), stepController.signal);
          stepsOut[step.id] = outcome.output;
          results.push({ id: step.id, type: step.type, status: outcome.halt ? "halted" : "success", durationMs: now() - started });
          if (outcome.halt) {
            for (const rest of job.steps.slice(i + 1)) results.push({ id: rest.id, type: rest.type, status: "skipped", durationMs: 0 });
            return { status: "halted", steps: results, outputs: stepsOut };
          }
        } catch (err) {
          const e = normalizeError(err, stepController.signal);
          results.push({ id: step.id, type: step.type, status: "failed", durationMs: now() - started, error: e.message });
          // Job-level timeout/cancel always ends the attempt; a step-level timeout counts as a step failure.
          if (controller.signal.aborted) throw e;
          if (step.continueOnError) {
            log("warn", `step failed (continueOnError): ${e.message}`, step.id);
            stepsOut[step.id] = { error: e.message };
            continue;
          }
          log("error", `step failed: ${e.message}`, step.id);
          for (const rest of job.steps.slice(i + 1)) results.push({ id: rest.id, type: rest.type, status: "skipped", durationMs: 0 });
          return { status: e instanceof TimeoutError ? "timeout" : "failed", error: `step "${step.id}": ${e.message}`, steps: results, outputs: stepsOut };
        } finally {
          if (stepTimer) clearTimeout(stepTimer);
          controller.signal.removeEventListener("abort", onParentAbort);
        }
      }
      return { status: "success", steps: results, outputs: stepsOut };
    } catch (err) {
      const e = normalizeError(err, controller.signal);
      const done = new Set(results.map((r) => r.id));
      for (const rest of job.steps) if (!done.has(rest.id)) results.push({ id: rest.id, type: rest.type, status: "skipped", durationMs: 0 });
      return {
        status: e instanceof CancelledError ? "cancelled" : e instanceof TimeoutError ? "timeout" : "failed",
        error: e.message,
        steps: results,
        outputs: stepsOut,
      };
    } finally {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    }
  }
}

function normalizeError(err: unknown, signal: AbortSignal): Error {
  if (err instanceof TimeoutError || err instanceof CancelledError) return err;
  if (signal.aborted && (signal.reason instanceof TimeoutError || signal.reason instanceof CancelledError)) return signal.reason;
  if (err instanceof Error) return err;
  return new Error(String(err));
}
