import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { LogEntry, RunRecord, RunStatus, RunTrigger, StepResult } from "./types.js";

const SCHEMA_VERSION = 1;

interface RunRow {
  id: number;
  job: string;
  status: RunStatus;
  trigger: RunTrigger;
  attempts: number;
  scheduled_at: number | null;
  started_at: number;
  finished_at: number | null;
  duration_ms: number | null;
  error: string | null;
  steps_json: string | null;
  outputs_json: string | null;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number | null;
}

export interface StoredLog extends LogEntry {
  runId: number;
  attempt: number;
}

export interface FinishRunPatch {
  status: RunStatus;
  attempts: number;
  finishedAt: number;
  error?: string | null;
  steps: StepResult[];
  outputs: Record<string, unknown>;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

const safeParse = <T>(s: string | null, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

/** Shrinks a JSON-able value so a single run cannot bloat the database. */
export function capForStorage(value: unknown, maxBytes: number): unknown {
  const perString = Math.max(1024, Math.floor(maxBytes / 4));
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return v.length > perString ? `${v.slice(0, perString)}…[truncated ${v.length - perString} chars]` : v;
    if (depth > 20) return "[too deep]";
    if (Array.isArray(v)) return v.slice(0, 1000).map((x) => walk(x, depth + 1));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x, depth + 1);
      return out;
    }
    return v;
  };
  const shrunk = walk(value, 0);
  const json = JSON.stringify(shrunk ?? null);
  if (json.length <= maxBytes) return shrunk;
  return { truncated: true, preview: json.slice(0, Math.min(4096, maxBytes)) };
}

export class RunStore {
  readonly db: Database.Database;

  constructor(readonly path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.pragma("foreign_keys = ON");
    this.migrate();
  }

  private migrate(): void {
    const version = this.db.pragma("user_version", { simple: true }) as number;
    if (version >= SCHEMA_VERSION) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job TEXT NOT NULL,
        status TEXT NOT NULL,
        trigger TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        scheduled_at INTEGER,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        duration_ms INTEGER,
        error TEXT,
        steps_json TEXT,
        outputs_json TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL
      );
      CREATE INDEX IF NOT EXISTS runs_job_id ON runs (job, id DESC);
      CREATE INDEX IF NOT EXISTS runs_status ON runs (status);
      CREATE TABLE IF NOT EXISTS logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        ts INTEGER NOT NULL,
        level TEXT NOT NULL,
        step TEXT,
        attempt INTEGER NOT NULL DEFAULT 1,
        message TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS logs_run ON logs (run_id, id);
    `);
    this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }

  createRun(input: { job: string; trigger: RunTrigger; status?: RunStatus; scheduledAt?: number | null; startedAt?: number }): number {
    const info = this.db
      .prepare("INSERT INTO runs (job, status, trigger, scheduled_at, started_at) VALUES (?, ?, ?, ?, ?)")
      .run(input.job, input.status ?? "running", input.trigger, input.scheduledAt ?? null, input.startedAt ?? Date.now());
    return Number(info.lastInsertRowid);
  }

  /** Records a run that never executed (e.g. skipped by the concurrency policy). */
  recordSkipped(job: string, trigger: RunTrigger, reason: string, scheduledAt: number | null = null): number {
    const now = Date.now();
    const id = this.createRun({ job, trigger, status: "skipped", scheduledAt, startedAt: now });
    this.db.prepare("UPDATE runs SET finished_at = ?, duration_ms = 0, error = ? WHERE id = ?").run(now, reason, id);
    this.appendLog(id, { ts: now, level: "warn", message: reason });
    return id;
  }

  /** Marks a queued run as skipped (it never started). */
  recordSkippedFromQueue(id: number, reason: string): void {
    const now = Date.now();
    this.db.prepare("UPDATE runs SET status = 'skipped', finished_at = ?, duration_ms = 0, error = ? WHERE id = ? AND status = 'queued'").run(now, reason, id);
    this.appendLog(id, { ts: now, level: "warn", message: reason });
  }

  /** Moves a queued run to running and resets its start time. */
  startRun(id: number, startedAt = Date.now()): void {
    this.db.prepare("UPDATE runs SET status = 'running', started_at = ? WHERE id = ?").run(startedAt, id);
  }

  setStatus(id: number, status: RunStatus): void {
    this.db.prepare("UPDATE runs SET status = ? WHERE id = ?").run(status, id);
  }

  appendLog(runId: number, entry: LogEntry, attempt = 1): void {
    this.db
      .prepare("INSERT INTO logs (run_id, ts, level, step, attempt, message) VALUES (?, ?, ?, ?, ?, ?)")
      .run(runId, entry.ts, entry.level, entry.step ?? null, attempt, entry.message.slice(0, 8000));
  }

  finishRun(id: number, patch: FinishRunPatch, maxOutputBytes = 256 * 1024): void {
    const row = this.db.prepare("SELECT started_at FROM runs WHERE id = ?").get(id) as { started_at: number } | undefined;
    const duration = row ? patch.finishedAt - row.started_at : null;
    const outputs = Object.fromEntries(Object.entries(patch.outputs).map(([k, v]) => [k, capForStorage(v, maxOutputBytes)]));
    this.db
      .prepare(
        `UPDATE runs SET status = ?, attempts = ?, finished_at = ?, duration_ms = ?, error = ?, steps_json = ?, outputs_json = ?,
         input_tokens = ?, output_tokens = ?, cost_usd = ? WHERE id = ?`,
      )
      .run(
        patch.status,
        patch.attempts,
        patch.finishedAt,
        duration,
        patch.error ?? null,
        JSON.stringify(patch.steps.map((s) => ({ ...s, output: undefined }))),
        JSON.stringify(outputs),
        patch.inputTokens,
        patch.outputTokens,
        patch.costUsd,
        id,
      );
  }

  private toRecord(r: RunRow): RunRecord {
    return {
      id: r.id,
      job: r.job,
      status: r.status,
      trigger: r.trigger,
      attempts: r.attempts,
      scheduledAt: r.scheduled_at,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      durationMs: r.duration_ms,
      error: r.error,
      steps: safeParse<StepResult[]>(r.steps_json, []),
      outputs: safeParse<Record<string, unknown>>(r.outputs_json, {}),
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      costUsd: r.cost_usd,
    };
  }

  getRun(id: number): RunRecord | undefined {
    const row = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | undefined;
    return row ? this.toRecord(row) : undefined;
  }

  listRuns(opts: { job?: string; limit?: number; offset?: number; status?: RunStatus } = {}): RunRecord[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.job) {
      where.push("job = ?");
      params.push(opts.job);
    }
    if (opts.status) {
      where.push("status = ?");
      params.push(opts.status);
    }
    const sql = `SELECT * FROM runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ? OFFSET ?`;
    params.push(Math.min(opts.limit ?? 50, 1000), opts.offset ?? 0);
    return (this.db.prepare(sql).all(...params) as RunRow[]).map((r) => this.toRecord(r));
  }

  lastRun(job: string): RunRecord | undefined {
    return this.listRuns({ job, limit: 1 })[0];
  }

  /** Outputs of the most recent run that completed its pipeline (success or halted). Used as `last` in templates. */
  lastCompletedOutputs(job: string, excludeRunId?: number): Record<string, unknown> | undefined {
    const row = this.db
      .prepare("SELECT * FROM runs WHERE job = ? AND status IN ('success', 'halted') AND id != ? ORDER BY id DESC LIMIT 1")
      .get(job, excludeRunId ?? -1) as RunRow | undefined;
    return row ? this.toRecord(row).outputs : undefined;
  }

  getLogs(runId: number): StoredLog[] {
    return (
      this.db.prepare("SELECT run_id, ts, level, step, attempt, message FROM logs WHERE run_id = ? ORDER BY id").all(runId) as {
        run_id: number;
        ts: number;
        level: LogEntry["level"];
        step: string | null;
        attempt: number;
        message: string;
      }[]
    ).map((r) => ({ runId: r.run_id, ts: r.ts, level: r.level, attempt: r.attempt, message: r.message, ...(r.step ? { step: r.step } : {}) }));
  }

  /** Marks runs left in running/queued state (e.g. after a crash) as failed. Returns how many were fixed. */
  markInterrupted(reason = "interrupted: scheduler stopped before the run finished"): number {
    const now = Date.now();
    return this.db
      .prepare("UPDATE runs SET status = 'failed', error = ?, finished_at = ?, duration_ms = ? - started_at WHERE status IN ('running', 'queued')")
      .run(reason, now, now).changes;
  }

  /** Keeps only the newest `keep` runs for a job. */
  prune(job: string, keep: number): number {
    return this.db
      .prepare("DELETE FROM runs WHERE job = ? AND id NOT IN (SELECT id FROM runs WHERE job = ? ORDER BY id DESC LIMIT ?)")
      .run(job, job, keep).changes;
  }

  isRunning(job: string): boolean {
    return this.db.prepare("SELECT 1 FROM runs WHERE job = ? AND status = 'running' LIMIT 1").get(job) !== undefined;
  }

  close(): void {
    this.db.close();
  }
}
