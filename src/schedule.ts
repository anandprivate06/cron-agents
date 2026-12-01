import { Cron } from "croner";
import { parseDuration } from "./duration.js";
import type { Schedule } from "./types.js";

/** Throws if the IANA timezone is unknown to this Node/ICU build. */
export function assertTimezone(tz: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw new Error(`unknown timezone "${tz}" (use an IANA name like "UTC", "Europe/Berlin" or "Asia/Kolkata")`);
  }
}

function cronFor(expr: string, timezone: string): Cron {
  // `paused` so croner never starts its own timer; we only use it to compute dates.
  return new Cron(expr, { timezone, paused: true, mode: "5-or-6-parts" });
}

/** Validates a cron expression (5 or 6 fields, croner syntax incl. L, W, #, nicknames like @daily). */
export function validateCron(expr: string, timezone: string): void {
  assertTimezone(timezone);
  try {
    const c = cronFor(expr, timezone);
    c.stop();
  } catch (err) {
    throw new Error(`invalid cron expression "${expr}": ${(err as Error).message}`);
  }
}

/**
 * Next fire time strictly after `after`.
 * For interval schedules, `anchor` is the previous scheduled time (or the
 * scheduler start time); the next run is anchor + interval, skipping any
 * slots already in the past (no catch-up storms after sleep/downtime).
 */
export function nextRun(schedule: Schedule, after: Date, anchor?: Date): Date | null {
  switch (schedule.kind) {
    case "manual":
      return null;
    case "cron": {
      const c = cronFor(schedule.cron, schedule.timezone);
      const next = c.nextRun(after);
      c.stop();
      return next;
    }
    case "interval": {
      const base = (anchor ?? after).getTime();
      let next = base + schedule.everyMs;
      if (next <= after.getTime()) {
        const missed = Math.floor((after.getTime() - base) / schedule.everyMs);
        next = base + (missed + 1) * schedule.everyMs;
      }
      return new Date(next);
    }
  }
}

export function nextRuns(schedule: Schedule, after: Date, count: number): Date[] {
  const out: Date[] = [];
  let cursor = after;
  let anchor: Date | undefined;
  for (let i = 0; i < count; i++) {
    const n = nextRun(schedule, cursor, anchor);
    if (!n) break;
    out.push(n);
    cursor = n;
    anchor = n;
  }
  return out;
}

export function describeSchedule(s: Schedule): string {
  switch (s.kind) {
    case "manual":
      return "manual only";
    case "cron":
      return `cron "${s.cron}" (${s.timezone})`;
    case "interval":
      return `every ${s.every}`;
  }
}

export function parseSchedule(raw: unknown, defaultTz: string): Schedule {
  if (raw === undefined || raw === null || raw === "manual") return { kind: "manual" };
  if (typeof raw === "string") {
    validateCron(raw, defaultTz);
    return { kind: "cron", cron: raw, timezone: defaultTz };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("schedule: must be a cron string or an object with `cron` or `every`");
  const o = raw as Record<string, unknown>;
  if (o.cron !== undefined && o.every !== undefined) throw new Error("schedule: use either `cron` or `every`, not both");
  if (typeof o.cron === "string") {
    const tz = o.timezone === undefined ? defaultTz : String(o.timezone);
    validateCron(o.cron, tz);
    return { kind: "cron", cron: o.cron, timezone: tz };
  }
  if (o.every !== undefined) {
    const everyMs = parseDuration(o.every as string | number, "schedule.every");
    if (everyMs < 1000) throw new Error("schedule.every: must be at least 1s");
    return { kind: "interval", everyMs, every: String(o.every) };
  }
  throw new Error("schedule: must have `cron` or `every`");
}
