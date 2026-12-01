import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseDuration } from "../src/duration.js";
import { describeSchedule, nextRun, nextRuns, parseSchedule, validateCron } from "../src/schedule.js";

const iso = (d: Date | null) => d?.toISOString() ?? null;

describe("cron schedules with timezones", () => {
  it("computes the next run in a fixed-offset zone (Asia/Kolkata, UTC+5:30)", () => {
    const s = parseSchedule({ cron: "30 9 * * *", timezone: "Asia/Kolkata" }, "UTC");
    assert.equal(iso(nextRun(s, new Date("2026-03-01T00:00:00Z"))), "2026-03-01T04:00:00.000Z");
    // Just after today's run -> tomorrow
    assert.equal(iso(nextRun(s, new Date("2026-03-01T04:00:00Z"))), "2026-03-02T04:00:00.000Z");
  });

  it("follows DST in America/New_York (EST -> EDT)", () => {
    const s = parseSchedule({ cron: "0 9 * * *", timezone: "America/New_York" }, "UTC");
    const runs = nextRuns(s, new Date("2026-03-06T00:00:00Z"), 4).map((d) => d.toISOString());
    assert.deepEqual(runs, [
      "2026-03-06T14:00:00.000Z", // EST (UTC-5)
      "2026-03-07T14:00:00.000Z",
      "2026-03-08T13:00:00.000Z", // DST started 2026-03-08 -> EDT (UTC-4)
      "2026-03-09T13:00:00.000Z",
    ]);
  });

  it("runs a job scheduled inside the spring-forward gap once, right after the gap", () => {
    const s = parseSchedule({ cron: "30 2 * * *", timezone: "America/New_York" }, "UTC");
    const runs = nextRuns(s, new Date("2026-03-07T12:00:00Z"), 2).map((d) => d.toISOString());
    // 02:30 does not exist on 2026-03-08; croner runs it at 03:00 EDT (07:00Z).
    assert.deepEqual(runs, ["2026-03-08T07:00:00.000Z", "2026-03-09T06:30:00.000Z"]);
  });

  it("runs a fixed-time job once when the wall-clock hour repeats (fall back)", () => {
    const s = parseSchedule({ cron: "30 1 * * *", timezone: "America/New_York" }, "UTC");
    const runs = nextRuns(s, new Date("2026-10-31T12:00:00Z"), 3).map((d) => d.toISOString());
    // 2026-11-01 01:30 happens twice; only one run that day.
    assert.equal(runs.filter((r) => r.startsWith("2026-11-01")).length, 1);
    assert.equal(runs.length, 3);
  });

  it("supports weekday ranges and Europe/London BST", () => {
    const s = parseSchedule({ cron: "30 7 * * 1-5", timezone: "Europe/London" }, "UTC");
    // Saturday 2026-06-06 -> next is Monday 2026-06-08 07:30 BST = 06:30Z
    assert.equal(iso(nextRun(s, new Date("2026-06-06T10:00:00Z"))), "2026-06-08T06:30:00.000Z");
  });

  it("uses the default timezone for string shorthand", () => {
    const s = parseSchedule("0 0 * * *", "Asia/Tokyo");
    assert.equal(s.kind, "cron");
    assert.equal(iso(nextRun(s, new Date("2026-01-01T00:00:00Z"))), "2026-01-01T15:00:00.000Z");
    assert.match(describeSchedule(s), /Asia\/Tokyo/);
  });

  it("supports 6-field (seconds) expressions", () => {
    const s = parseSchedule({ cron: "*/15 * * * * *" }, "UTC");
    assert.equal(iso(nextRun(s, new Date("2026-01-01T00:00:01Z"))), "2026-01-01T00:00:15.000Z");
  });

  it("rejects invalid cron expressions and unknown timezones", () => {
    assert.throws(() => validateCron("61 * * * *", "UTC"), /invalid cron expression/);
    assert.throws(() => validateCron("* * *", "UTC"), /invalid cron expression/);
    assert.throws(() => parseSchedule({ cron: "0 * * * *", timezone: "Mars/Olympus" }, "UTC"), /unknown timezone/);
    assert.throws(() => parseSchedule({ cron: "0 * * * *", every: "5m" }, "UTC"), /either/);
  });
});

describe("interval schedules", () => {
  it("fires every N from the anchor", () => {
    const s = parseSchedule({ every: "5m" }, "UTC");
    const anchor = new Date("2026-01-01T00:00:00Z");
    assert.equal(iso(nextRun(s, anchor, anchor)), "2026-01-01T00:05:00.000Z");
  });

  it("skips missed slots instead of replaying them", () => {
    const s = parseSchedule({ every: "5m" }, "UTC");
    const anchor = new Date("2026-01-01T00:00:00Z");
    // Process slept for 17 minutes: next slot is 00:20, not 00:05.
    assert.equal(iso(nextRun(s, new Date("2026-01-01T00:17:00Z"), anchor)), "2026-01-01T00:20:00.000Z");
  });

  it("rejects intervals under one second", () => {
    assert.throws(() => parseSchedule({ every: "500ms" }, "UTC"), /at least 1s/);
  });

  it("manual schedules never fire", () => {
    assert.equal(nextRun(parseSchedule(undefined, "UTC"), new Date()), null);
  });
});

describe("parseDuration", () => {
  it("parses compound durations", () => {
    assert.equal(parseDuration("1h30m"), 5_400_000);
    assert.equal(parseDuration("250ms"), 250);
    assert.equal(parseDuration("2d"), 172_800_000);
    assert.equal(parseDuration(1500), 1500);
    assert.equal(parseDuration("1.5s"), 1500);
  });
  it("rejects garbage", () => {
    assert.throws(() => parseDuration("5 minutes"), /invalid duration/);
    assert.throws(() => parseDuration("5mx"), /invalid duration/);
    assert.throws(() => parseDuration(-1), /non-negative/);
  });
});
