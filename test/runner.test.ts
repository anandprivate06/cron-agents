import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { backoffDelay, runJob } from "../src/runner.js";
import { hangUntilAborted, job, memoryStore, mockFetch, testConfig } from "./helpers.js";

describe("retries and backoff", () => {
  it("computes fixed and exponential delays with a cap", () => {
    const exp = { retries: 5, backoff: "exponential" as const, delayMs: 1000, maxDelayMs: 5000 };
    assert.deepEqual([1, 2, 3, 4, 5].map((n) => backoffDelay(exp, n)), [1000, 2000, 4000, 5000, 5000]);
    const fixed = { ...exp, backoff: "fixed" as const };
    assert.deepEqual([1, 2, 3].map((n) => backoffDelay(fixed, n)), [1000, 1000, 1000]);
  });

  it("retries failed attempts with backoff and succeeds", async () => {
    let n = 0;
    const fetch = mockFetch({
      "https://flaky.test/": () => (++n < 3 ? new Response("err", { status: 500 }) : new Response("ok")),
    });
    const delays: number[] = [];
    const store = memoryStore();
    const j = job(`
retries: { attempts: 3, backoff: exponential, delay: 2s }
steps: [{ id: a, type: http, url: https://flaky.test/ }]
`);
    const run = await runJob(j, { config: testConfig(), store, fetch, sleep: async (ms) => void delays.push(ms) }, { trigger: "cli" });
    assert.equal(run.status, "success");
    assert.equal(run.attempts, 3);
    assert.deepEqual(delays, [2000, 4000]);
    assert.equal(fetch.calls.length, 3);
    const logs = store.getLogs(run.id);
    assert.ok(logs.some((l) => l.attempt === 3 && /attempt 3\/4/.test(l.message)));
    assert.ok(logs.some((l) => /retrying in 2000ms/.test(l.message)));
  });

  it("gives up after the last attempt and records the error", async () => {
    const fetch = mockFetch({ "https://down.test/": () => new Response("no", { status: 502 }) });
    const run = await runJob(job(`retries: 2\nsteps: [{ type: http, url: https://down.test/ }]`), { config: testConfig(), store: memoryStore(), fetch, sleep: async () => undefined }, { trigger: "cli" });
    assert.equal(run.status, "failed");
    assert.equal(run.attempts, 3);
    assert.match(run.error ?? "", /HTTP 502/);
  });

  it("does not retry a halted run", async () => {
    let sleeps = 0;
    const run = await runJob(job(`retries: 3\nsteps: [{ type: condition, if: "false" }]`), { config: testConfig(), store: memoryStore(), fetch: mockFetch({}), sleep: async () => void sleeps++ }, { trigger: "cli" });
    assert.equal(run.status, "halted");
    assert.equal(run.attempts, 1);
    assert.equal(sleeps, 0);
  });
});

describe("timeouts", () => {
  it("times out a job whose step hangs (signal-aware)", async () => {
    const fetch = mockFetch({ "https://slow.test/": (_req, signal) => hangUntilAborted(signal) });
    const started = Date.now();
    const run = await runJob(job(`timeout: 150ms\nsteps: [{ type: http, url: https://slow.test/ }]`), { config: testConfig(), store: memoryStore(), fetch }, { trigger: "cli" });
    assert.equal(run.status, "timeout");
    assert.match(run.error ?? "", /job timed out after 150ms/);
    assert.ok(Date.now() - started < 2000);
  });

  it("times out even if a step ignores its abort signal", async () => {
    const fetch = mockFetch({ "https://stuck.test/": () => new Promise<Response>(() => undefined) });
    const run = await runJob(job(`timeout: 100ms\nsteps: [{ type: http, url: https://stuck.test/ }]`), { config: testConfig(), store: memoryStore(), fetch }, { trigger: "cli" });
    assert.equal(run.status, "timeout");
  });

  it("applies step-level timeouts and retries timeouts", async () => {
    let n = 0;
    const fetch = mockFetch({
      "https://slow.test/": (_req, signal) => (++n === 1 ? hangUntilAborted(signal) : new Response("fast now")),
    });
    const run = await runJob(
      job(`timeout: 10s\nretries: 1\nsteps: [{ id: s, type: http, url: https://slow.test/, timeout: 80ms }]`),
      { config: testConfig(), store: memoryStore(), fetch, sleep: async () => undefined },
      { trigger: "cli" },
    );
    assert.equal(run.status, "success");
    assert.equal(run.attempts, 2);
  });

  it("reports a step timeout as timeout when retries are exhausted", async () => {
    const fetch = mockFetch({ "https://slow.test/": (_req, signal) => hangUntilAborted(signal) });
    const run = await runJob(job(`steps: [{ id: s, type: http, url: https://slow.test/, timeout: 50ms }]`), { config: testConfig(), store: memoryStore(), fetch }, { trigger: "cli" });
    assert.equal(run.status, "timeout");
    assert.match(run.error ?? "", /step "s" timed out after 50ms/);
  });
});

describe("cancellation", () => {
  it("cancels a running job via its signal and does not retry", async () => {
    const fetch = mockFetch({ "https://slow.test/": (_req, signal) => hangUntilAborted(signal) });
    const controller = new AbortController();
    setTimeout(() => controller.abort("user pressed stop"), 30);
    const run = await runJob(job(`retries: 3\nsteps: [{ type: http, url: https://slow.test/ }]`), { config: testConfig(), store: memoryStore(), fetch, sleep: async () => undefined }, { trigger: "cli", signal: controller.signal });
    assert.equal(run.status, "cancelled");
    assert.equal(run.attempts, 1);
    assert.match(run.error ?? "", /user pressed stop/);
  });
});
