import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runJob } from "../src/runner.js";
import { capForStorage, RunStore } from "../src/store.js";
import { collectStdout, job, memoryStore, mockFetch, testConfig } from "./helpers.js";

describe("run history persistence", () => {
  it("persists runs, logs, outputs, durations and usage across reopen", async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), "ca-db-")), "nested", "history.db");
    const store = new RunStore(dbPath);
    const fetch = mockFetch({ "https://api.test/": { price: 10 } });
    const j = job(`name: persist
steps:
  - { id: api, type: http, url: https://api.test/ }
  - { id: llm, type: llm, prompt: "price {{ steps.api.json.price }}" }`);
    const run = await runJob(j, { config: testConfig({ dbPath }), store, fetch }, { trigger: "cli" });
    store.close();

    const reopened = new RunStore(dbPath);
    const saved = reopened.getRun(run.id);
    assert.ok(saved);
    assert.equal(saved.status, "success");
    assert.equal(saved.trigger, "cli");
    assert.ok(saved.durationMs !== null && saved.durationMs >= 0);
    assert.ok(saved.finishedAt !== null && saved.finishedAt >= saved.startedAt);
    assert.equal((saved.outputs.api as { json: { price: number } }).json.price, 10);
    assert.equal((saved.outputs.llm as { text: string }).text, "[mock LLM] price 10");
    assert.ok(saved.inputTokens > 0);
    assert.deepEqual(
      saved.steps.map((s) => s.id),
      ["api", "llm"],
    );
    const logs = reopened.getLogs(run.id);
    assert.ok(logs.length >= 4);
    assert.ok(logs.some((l) => l.step === "api" && /GET https:\/\/api.test\//.test(l.message)));
    assert.equal(reopened.lastRun("persist")?.id, run.id);
    reopened.close();
  });

  it("exposes the previous completed run as `last` for change detection", async () => {
    let content = "v1";
    const fetch = mockFetch({ "https://site.test/": () => new Response(`<main>${content}</main>`) });
    const store = memoryStore();
    const out = collectStdout();
    const j = job(`name: watch
steps:
  - { id: page, type: http, url: https://site.test/ }
  - { id: content, type: extract, from: steps.page.body, selector: main }
  - { id: changed, type: condition, if: "last.exists && steps.content.value != last.steps.content.value" }
  - { type: notify, message: "{{ last.steps.content.value }} -> {{ steps.content.value }}" }`);
    const deps = { config: testConfig(), store, fetch, stdout: out.write };
    assert.equal((await runJob(j, deps, { trigger: "cli" })).status, "halted"); // baseline
    assert.equal((await runJob(j, deps, { trigger: "cli" })).status, "halted"); // unchanged
    content = "v2";
    assert.equal((await runJob(j, deps, { trigger: "cli" })).status, "success");
    assert.deepEqual(out.lines, ["v1 -> v2"]);
  });

  it("lists history newest first, filters and paginates", () => {
    const store = memoryStore();
    for (let i = 0; i < 5; i++) store.createRun({ job: i % 2 ? "b" : "a", trigger: "schedule" });
    assert.deepEqual(
      store.listRuns({ job: "a" }).map((r) => r.id),
      [5, 3, 1],
    );
    assert.deepEqual(
      store.listRuns({ limit: 2, offset: 1 }).map((r) => r.id),
      [4, 3],
    );
  });

  it("prunes old runs (and their logs) beyond history.keep", async () => {
    const store = memoryStore();
    const j = job(`name: p\nsteps: [{ type: notify, message: x }]`);
    const config = testConfig({ history: { keep: 3 } });
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) ids.push((await runJob(j, { config, store, fetch: mockFetch({}), stdout: () => undefined }, { trigger: "cli" })).id);
    assert.deepEqual(
      store.listRuns({ job: "p" }).map((r) => r.id),
      ids.slice(2).reverse(),
    );
    assert.equal(store.getLogs(ids[0]!).length, 0);
  });

  it("caps large outputs before storing them", async () => {
    const store = memoryStore();
    const big = "y".repeat(500_000);
    const fetch = mockFetch({ "https://big.test/": big });
    const run = await runJob(job(`steps: [{ id: a, type: http, url: https://big.test/ }]`), { config: testConfig(), store, fetch }, { trigger: "cli" });
    const body = (run.outputs.a as { body: string }).body;
    assert.ok(body.length < 100_000);
    assert.match(body, /truncated/);
    assert.deepEqual(capForStorage({ a: 1 }, 1000), { a: 1 });
    assert.equal((capForStorage({ list: Array.from({ length: 5000 }, (_, i) => i) }, 2000) as { truncated: boolean }).truncated, true);
  });
});
