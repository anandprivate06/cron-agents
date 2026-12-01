import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Scheduler, type Clock } from "../src/scheduler.js";
import type { RunStore } from "../src/store.js";
import { deferred, hangUntilAborted, job, memoryStore, mockFetch, testConfig } from "./helpers.js";

/** Manual clock: timers only fire when the test advances time. */
class FakeClock implements Clock {
  private t: number;
  private timers: { id: number; at: number; fn: () => void }[] = [];
  private seq = 0;
  constructor(start: string) {
    this.t = Date.parse(start);
  }
  now() {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number) {
    const id = ++this.seq;
    this.timers.push({ id, at: this.t + ms, fn });
    return id;
  }
  clearTimeout(h: unknown) {
    this.timers = this.timers.filter((x) => x.id !== h);
  }
  get pending() {
    return this.timers.length;
  }
  advance(ms: number) {
    const target = this.t + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (!next || next.at > target) break;
      this.timers.shift();
      this.t = next.at;
      next.fn();
    }
    this.t = target;
  }
}

/** A job whose http step blocks until the test releases it (or the run is cancelled). */
function gatedJob(concurrency: string, extra = "") {
  const gates: ReturnType<typeof deferred<void>>[] = [];
  const fetch = mockFetch({
    "https://gate.test/": async (_req, signal) => {
      const g = deferred<void>();
      gates.push(g);
      signal?.addEventListener("abort", () => g.reject(signal.reason), { once: true });
      await g.promise;
      return new Response("done");
    },
  });
  const j = job(`name: gated\nconcurrency: ${concurrency}\n${extra}\nsteps: [{ type: http, url: https://gate.test/ }]`);
  return { j, fetch, gates };
}

const tick = () => new Promise((r) => setImmediate(r));
async function waitFor(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await tick();
  assert.ok(cond(), "condition not reached");
}
const statuses = (store: RunStore) =>
  store
    .listRuns({ job: "gated" })
    .reverse()
    .map((r) => r.status);

describe("concurrency policies", () => {
  it("skip: a second trigger while running is recorded as skipped", async () => {
    const { j, fetch, gates } = gatedJob("skip");
    const store = memoryStore();
    const s = new Scheduler({ jobs: [j], config: testConfig(), store, fetch });
    const first = s.trigger("gated", "manual");
    assert.equal(first.status, "started");
    await waitFor(() => gates.length === 1);
    const second = s.trigger("gated", "manual");
    assert.equal(second.status, "skipped");
    gates[0]?.resolve();
    await s.idle();
    assert.deepEqual(statuses(store), ["success", "skipped"]);
    assert.match(store.getRun(second.runId)?.error ?? "", /still running/);
  });

  it("queue: triggers wait and run in order, bounded by maxQueue", async () => {
    const { j, fetch, gates } = gatedJob("queue", "maxQueue: 2");
    const store = memoryStore();
    const s = new Scheduler({ jobs: [j], config: testConfig(), store, fetch });
    s.trigger("gated");
    await waitFor(() => gates.length === 1);
    const q1 = s.trigger("gated");
    const q2 = s.trigger("gated");
    const q3 = s.trigger("gated");
    assert.equal(q1.status, "queued");
    assert.equal(q2.status, "queued");
    assert.equal(q3.status, "skipped");
    assert.equal(store.getRun(q1.runId)?.status, "queued");
    assert.equal(s.status("gated").queued, 2);

    gates[0]?.resolve();
    await waitFor(() => gates.length === 2);
    assert.equal(store.getRun(q1.runId)?.status, "running");
    gates[1]?.resolve();
    await waitFor(() => gates.length === 3);
    gates[2]?.resolve();
    await s.idle();
    const runs = store.listRuns({ job: "gated" }).reverse();
    assert.deepEqual(
      runs.map((r) => r.status),
      ["success", "success", "success", "skipped"],
    );
    // FIFO: queued runs finished in trigger order
    const finished = runs.filter((r) => r.status === "success").map((r) => r.id);
    assert.deepEqual(finished, [...finished].sort((a, b) => a - b));
  });

  it("replace: the running run is cancelled and the newest trigger runs", async () => {
    const { j, fetch, gates } = gatedJob("replace");
    const store = memoryStore();
    const s = new Scheduler({ jobs: [j], config: testConfig(), store, fetch });
    const first = s.trigger("gated");
    await waitFor(() => gates.length === 1);
    const second = s.trigger("gated");
    assert.equal(second.status, "queued");
    assert.equal(second.status === "queued" && second.replacing, first.runId);
    await waitFor(() => gates.length === 2);
    const third = s.trigger("gated"); // replaces the second while it runs
    await waitFor(() => gates.length === 3);
    gates[2]?.resolve();
    await s.idle();
    assert.equal(store.getRun(first.runId)?.status, "cancelled");
    assert.match(store.getRun(first.runId)?.error ?? "", /replaced by run/);
    assert.equal(store.getRun(second.runId)?.status, "cancelled");
    assert.equal(store.getRun(third.runId)?.status, "success");
  });

  it("stop() cancels running runs and drops queued ones", async () => {
    const { j, fetch, gates } = gatedJob("queue");
    const store = memoryStore();
    const s = new Scheduler({ jobs: [j], config: testConfig(), store, fetch });
    const a = s.trigger("gated");
    await waitFor(() => gates.length === 1);
    const b = s.trigger("gated");
    await s.stop();
    assert.equal(store.getRun(a.runId)?.status, "cancelled");
    assert.equal(store.getRun(b.runId)?.status, "skipped");
  });
});

describe("timers", () => {
  it("fires cron jobs at their next time in the job's timezone", async () => {
    const clock = new FakeClock("2026-01-01T03:58:00Z");
    const store = memoryStore();
    const fetch = mockFetch({});
    const j = job(`name: tz\nschedule: { cron: "30 9 * * *", timezone: Asia/Kolkata }\nsteps: [{ type: notify, message: hi }]`);
    const s = new Scheduler({ jobs: [j], config: testConfig(), store, fetch, clock, stdout: () => undefined });
    s.start();
    assert.equal(s.nextRunAt("tz")?.toISOString(), "2026-01-01T04:00:00.000Z");
    clock.advance(60_000);
    assert.equal(store.listRuns({ job: "tz" }).length, 0);
    clock.advance(60_000);
    await s.idle();
    const runs = store.listRuns({ job: "tz" });
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.trigger, "schedule");
    assert.equal(runs[0]?.scheduledAt, Date.parse("2026-01-01T04:00:00Z"));
    assert.equal(s.nextRunAt("tz")?.toISOString(), "2026-01-02T04:00:00.000Z");
    await s.stop();
    assert.equal(clock.pending, 0);
  });

  it("fires interval jobs repeatedly and skips overlapping runs", async () => {
    const clock = new FakeClock("2026-01-01T00:00:00Z");
    const store = memoryStore();
    const fetch = mockFetch({ "https://slow.test/": (_r, signal) => hangUntilAborted(signal) });
    const j = job(`name: tick\nschedule: { every: 10s }\nconcurrency: skip\nsteps: [{ type: http, url: https://slow.test/ }]`);
    const s = new Scheduler({ jobs: [j], config: testConfig(), store, fetch, clock });
    s.start();
    clock.advance(10_000);
    clock.advance(10_000);
    clock.advance(10_000);
    await tick();
    assert.deepEqual(
      store
        .listRuns({ job: "tick" })
        .reverse()
        .map((r) => r.status),
      ["running", "skipped", "skipped"],
    );
    await s.stop();
    assert.equal(store.listRuns({ job: "tick" }).at(-1)?.status, "cancelled");
  });

  it("does not schedule disabled or manual jobs, and reload() reschedules", async () => {
    const clock = new FakeClock("2026-01-01T00:00:00Z");
    const store = memoryStore();
    const disabled = job(`name: off\nenabled: false\nschedule: { every: 1m }\nsteps: [{ type: notify, message: x }]`);
    const manual = job(`name: man\nsteps: [{ type: notify, message: x }]`);
    const s = new Scheduler({ jobs: [disabled, manual], config: testConfig(), store, fetch: mockFetch({}), clock, stdout: () => undefined });
    s.start();
    assert.equal(clock.pending, 0);
    assert.equal(s.nextRunAt("off"), null);
    assert.equal(s.nextRunAt("man"), null);
    s.reload([job(`name: off\nschedule: { every: 1m }\nsteps: [{ type: notify, message: x }]`)]);
    assert.equal(clock.pending, 1);
    assert.equal(s.getJob("man"), undefined);
    clock.advance(60_000);
    await s.idle();
    assert.equal(store.listRuns({ job: "off" }).length, 1);
    await s.stop();
  });

  it("marks runs left running by a crashed process as failed on start", () => {
    const store = memoryStore();
    const id = store.createRun({ job: "x", trigger: "schedule" });
    new Scheduler({ jobs: [], config: testConfig(), store, fetch: mockFetch({}), clock: new FakeClock("2026-01-01T00:00:00Z") }).start();
    assert.equal(store.getRun(id)?.status, "failed");
    assert.match(store.getRun(id)?.error ?? "", /interrupted/);
  });

  it("throws for unknown jobs", () => {
    const s = new Scheduler({ jobs: [], config: testConfig(), store: memoryStore() });
    assert.throws(() => s.trigger("nope"), /unknown job/);
  });
});
