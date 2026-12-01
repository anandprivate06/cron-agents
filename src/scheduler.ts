import { runJob, type RunnerDeps } from "./runner.js";
import { nextRun } from "./schedule.js";
import type { JobDefinition, RunRecord, RunTrigger } from "./types.js";

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

const MAX_TIMER_MS = 2_147_483_647; // setTimeout limit (~24.8 days)

interface QueueItem {
  runId: number;
  trigger: RunTrigger;
  scheduledAt: number | null;
}

interface JobState {
  job: JobDefinition;
  timer?: unknown;
  nextAt: number | null;
  anchor: number;
  active?: { runId: number; controller: AbortController; promise: Promise<RunRecord> };
  queue: QueueItem[];
}

export type TriggerResult =
  | { status: "started"; runId: number }
  | { status: "queued"; runId: number; replacing?: number }
  | { status: "skipped"; runId: number; reason: string };

export interface SchedulerOptions extends RunnerDeps {
  jobs: JobDefinition[];
  clock?: Clock;
  /** Called after every finished run. */
  onRunFinished?: (run: RunRecord) => void;
}

/**
 * In-process scheduler. Computes next fire times with croner (cron) or a
 * fixed interval, and applies each job's concurrency policy:
 *  - skip:    a trigger while the job is running is recorded as "skipped"
 *  - queue:   triggers wait in a FIFO (bounded by maxQueue) and run in order
 *  - replace: the running run is cancelled and the new one starts after it stops
 * Missed fire times while the process was down are not replayed.
 */
export class Scheduler {
  private readonly states = new Map<string, JobState>();
  private readonly clock: Clock;
  private running = false;
  private readonly inflight = new Set<Promise<RunRecord>>();

  constructor(private readonly opts: SchedulerOptions) {
    this.clock = opts.clock ?? systemClock;
    this.setJobs(opts.jobs);
  }

  private setJobs(jobs: JobDefinition[]): void {
    const now = this.clock.now();
    for (const job of jobs) {
      const prev = this.states.get(job.name);
      this.states.set(job.name, { job, nextAt: null, anchor: now, queue: prev?.queue ?? [], ...(prev?.active ? { active: prev.active } : {}) });
    }
  }

  get jobs(): JobDefinition[] {
    return [...this.states.values()].map((s) => s.job);
  }

  getJob(name: string): JobDefinition | undefined {
    return this.states.get(name)?.job;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const fixed = this.opts.store.markInterrupted();
    if (fixed > 0) this.log(`marked ${fixed} unfinished run(s) from a previous process as failed`);
    for (const s of this.states.values()) this.scheduleNext(s);
  }

  /** Replace the job set (e.g. after editing YAML). Running runs continue. */
  reload(jobs: JobDefinition[]): void {
    const names = new Set(jobs.map((j) => j.name));
    for (const [name, s] of this.states) {
      if (s.timer !== undefined) this.clock.clearTimeout(s.timer);
      if (!names.has(name) && !s.active) this.states.delete(name);
    }
    this.setJobs(jobs);
    if (this.running) for (const s of this.states.values()) if (names.has(s.job.name)) this.scheduleNext(s);
  }

  /** Stops timers, cancels active runs and waits for them to settle. */
  async stop(opts: { cancelRunning?: boolean } = {}): Promise<void> {
    this.running = false;
    for (const s of this.states.values()) {
      if (s.timer !== undefined) this.clock.clearTimeout(s.timer);
      s.timer = undefined;
      s.nextAt = null;
      for (const q of s.queue.splice(0)) this.opts.store.recordSkippedFromQueue(q.runId, "scheduler stopped before this queued run started");
      if (opts.cancelRunning !== false) s.active?.controller.abort("scheduler shutting down");
    }
    await Promise.allSettled([...this.inflight]);
  }

  nextRunAt(name: string): Date | null {
    const s = this.states.get(name);
    if (!s) return null;
    if (s.nextAt !== null) return new Date(s.nextAt);
    if (!s.job.enabled) return null;
    return nextRun(s.job.schedule, new Date(this.clock.now()), new Date(s.anchor));
  }

  status(name: string): { runningRunId: number | null; queued: number } {
    const s = this.states.get(name);
    return { runningRunId: s?.active?.runId ?? null, queued: s?.queue.length ?? 0 };
  }

  /** Waits until the job has no active or queued runs. */
  async idle(name?: string): Promise<void> {
    for (;;) {
      const busy = [...this.states.values()].filter((s) => (name === undefined || s.job.name === name) && (s.active || s.queue.length));
      if (busy.length === 0) return;
      await Promise.allSettled(busy.map((s) => s.active?.promise));
      await new Promise((r) => setImmediate(r));
    }
  }

  /** Triggers a job now, honouring its concurrency policy. */
  trigger(name: string, trigger: RunTrigger = "manual", scheduledAt: number | null = null): TriggerResult {
    const s = this.states.get(name);
    if (!s) throw new Error(`unknown job "${name}"`);
    const store = this.opts.store;
    if (!s.active) return { status: "started", runId: this.startRun(s, { runId: -1, trigger, scheduledAt }) };

    switch (s.job.concurrency) {
      case "skip": {
        const reason = `skipped: previous run #${s.active.runId} still running (concurrency: skip)`;
        return { status: "skipped", runId: store.recordSkipped(name, trigger, reason, scheduledAt), reason };
      }
      case "queue": {
        if (s.queue.length >= s.job.maxQueue) {
          const reason = `skipped: queue full (${s.job.maxQueue} waiting)`;
          return { status: "skipped", runId: store.recordSkipped(name, trigger, reason, scheduledAt), reason };
        }
        const runId = store.createRun({ job: name, trigger, status: "queued", scheduledAt, startedAt: this.clock.now() });
        s.queue.push({ runId, trigger, scheduledAt });
        return { status: "queued", runId };
      }
      case "replace": {
        for (const q of s.queue.splice(0)) store.recordSkippedFromQueue(q.runId, "superseded by a newer trigger (concurrency: replace)");
        const runId = store.createRun({ job: name, trigger, status: "queued", scheduledAt, startedAt: this.clock.now() });
        s.queue.push({ runId, trigger, scheduledAt });
        const replacing = s.active.runId;
        s.active.controller.abort(`replaced by run #${runId} (concurrency: replace)`);
        return { status: "queued", runId, replacing };
      }
    }
  }

  /** Resolves when the given run finishes (if it is active in this scheduler). */
  async waitForRun(runId: number): Promise<RunRecord | undefined> {
    for (;;) {
      const st = [...this.states.values()].find((s) => s.active?.runId === runId || s.queue.some((q) => q.runId === runId));
      if (!st) return this.opts.store.getRun(runId);
      await Promise.allSettled([st.active?.promise]);
      await new Promise((r) => setImmediate(r));
    }
  }

  private startRun(s: JobState, item: QueueItem): number {
    const controller = new AbortController();
    let runId = item.runId;
    const promise = runJob(s.job, this.opts, {
      trigger: item.trigger,
      scheduledAt: item.scheduledAt,
      signal: controller.signal,
      ...(item.runId >= 0 ? { runId: item.runId } : {}),
      onStart: (id) => {
        runId = id;
      },
    });
    // runJob creates the run row synchronously before its first await, so runId is set here.
    s.active = { runId, controller, promise };
    this.inflight.add(promise);
    promise
      .then((rec) => this.opts.onRunFinished?.(rec))
      .catch((err: unknown) => this.log(`run #${runId} of ${s.job.name} crashed: ${(err as Error).message}`))
      .finally(() => {
        this.inflight.delete(promise);
        if (s.active?.promise === promise) delete s.active;
        const next = s.queue.shift();
        if (next) this.startRun(s, next);
      });
    return runId;
  }

  private scheduleNext(s: JobState): void {
    if (!this.running || !s.job.enabled || s.job.schedule.kind === "manual") {
      s.nextAt = null;
      return;
    }
    const now = this.clock.now();
    const next = nextRun(s.job.schedule, new Date(now), new Date(s.anchor));
    if (!next) {
      s.nextAt = null;
      return;
    }
    s.nextAt = next.getTime();
    this.arm(s);
  }

  private arm(s: JobState): void {
    if (s.nextAt === null) return;
    const delay = Math.max(0, s.nextAt - this.clock.now());
    s.timer = this.clock.setTimeout(() => this.fire(s), Math.min(delay, MAX_TIMER_MS));
  }

  private fire(s: JobState): void {
    s.timer = undefined;
    if (!this.running || s.nextAt === null) return;
    const due = s.nextAt;
    if (this.clock.now() < due) return this.arm(s); // long delay split into chunks
    s.anchor = due;
    try {
      this.trigger(s.job.name, "schedule", due);
    } catch (err) {
      this.log(`failed to trigger ${s.job.name}: ${(err as Error).message}`);
    }
    // Compute the next slot strictly after the one we just fired.
    const after = Math.max(this.clock.now(), due);
    const next = nextRun(s.job.schedule, new Date(after), new Date(due));
    s.nextAt = next ? next.getTime() : null;
    this.arm(s);
  }

  private log(msg: string): void {
    this.opts.onLog?.({ ts: this.clock.now(), level: "warn", message: msg, runId: 0, job: "-", attempt: 0 });
  }
}
