import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadJobFile } from "../src/config.js";
import { runJob } from "../src/runner.js";
import type { AppConfig, JobDefinition } from "../src/types.js";
import { collectStdout, memoryStore, mockFetch, testConfig } from "./helpers.js";

// Tests run from the project root (see scripts/run-tests.mjs).
const RECIPES = join(process.cwd(), "recipes");

function mockConfig(): AppConfig {
  const base = testConfig();
  return { ...base, llm: { ...base.llm, forceProvider: "mock" } };
}

function load(name: string): JobDefinition {
  return loadJobFile(join(RECIPES, `${name}.yaml`));
}

const RSS = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>HN</title>
<item><title><![CDATA[Show HN: A tiny scheduler]]></title><link>https://example.test/1</link></item>
<item><title>Postgres 99 released</title><link>https://example.test/2</link></item>
</channel></rss>`;

describe("recipes (mock HTTP + mock LLM)", () => {
  it("ships exactly the five documented recipes, all valid", () => {
    const files = readdirSync(RECIPES).filter((f) => f.endsWith(".yaml")).sort();
    assert.deepEqual(files, ["github-issues-digest.yaml", "price-drop-alert.yaml", "rss-digest.yaml", "uptime-incident-note.yaml", "website-change-watcher.yaml"]);
    for (const f of files) assert.doesNotThrow(() => loadJobFile(join(RECIPES, f)), f);
  });

  it("website-change-watcher: baseline, no change, then a change notification", async () => {
    let html = "<html><body><p>Version 1</p></body></html>";
    const fetch = mockFetch({ "https://example.com/": () => new Response(html, { headers: { "content-type": "text/html" } }) });
    const store = memoryStore();
    const out = collectStdout();
    const deps = { config: mockConfig(), store, fetch, stdout: out.write, env: {} };
    const j = load("website-change-watcher");
    assert.equal((await runJob(j, deps, { trigger: "cli" })).status, "halted");
    assert.equal((await runJob(j, deps, { trigger: "cli" })).status, "halted");
    html = "<html><body><p>Version 2 with a new pricing section</p></body></html>";
    const run = await runJob(j, deps, { trigger: "cli" });
    assert.equal(run.status, "success", run.error ?? "");
    assert.equal(out.lines.length, 1);
    assert.match(out.lines[0] ?? "", /^Page changed: https:\/\/example.com\/\n\[mock LLM\] The page https:\/\/example.com\/ changed/);
  });

  it("rss-digest: extracts titles and links and writes a digest", async () => {
    const fetch = mockFetch({ "https://hnrss.org/frontpage": new Response(RSS, { headers: { "content-type": "application/rss+xml" } }) });
    const out = collectStdout();
    const run = await runJob(load("rss-digest"), { config: mockConfig(), store: memoryStore(), fetch, stdout: out.write, env: {} }, { trigger: "cli" });
    assert.equal(run.status, "success", run.error ?? "");
    assert.deepEqual((run.outputs.titles as { value: string[] }).value, ["Show HN: A tiny scheduler", "Postgres 99 released"]);
    assert.deepEqual((run.outputs.links as { value: string[] }).value, ["https://example.test/1", "https://example.test/2"]);
    assert.match(out.lines[0] ?? "", /^Digest: 2 items/);
    assert.match(out.lines[0] ?? "", /Show HN: A tiny scheduler/);
  });

  it("price-drop-alert: alerts below threshold only on a new low", async () => {
    let price = "2,799.00";
    const fetch = mockFetch({
      "https://example.com/product/123": () => new Response(`<div><meta itemprop="price" content="${price}"><span>₹${price}</span></div>`),
    });
    const store = memoryStore();
    const out = collectStdout();
    const deps = { config: mockConfig(), store, fetch, stdout: out.write, env: {} };
    const j = load("price-drop-alert");
    assert.equal((await runJob(j, deps, { trigger: "cli" })).status, "halted"); // above threshold
    price = "2,299.00";
    const drop = await runJob(j, deps, { trigger: "cli" });
    assert.equal(drop.status, "success", drop.error ?? "");
    assert.match(out.lines[0] ?? "", /^Price drop: 2299 INR/);
    assert.equal((await runJob(j, deps, { trigger: "cli" })).status, "halted"); // same price, no repeat alert
    assert.equal(out.lines.length, 1);
  });

  it("github-issues-digest: filters out pull requests and summarises issues", async () => {
    const fetch = mockFetch({
      "https://api.github.com/repos/nodejs/node/issues": Response.json([
        { number: 1, title: "Crash on startup", labels: [{ name: "bug" }], comments: 3 },
        { number: 2, title: "Bump deps", labels: [], comments: 0, pull_request: { url: "x" } },
        { number: 3, title: "Add a flag", labels: [{ name: "feature request" }], comments: 1 },
      ]),
    });
    const out = collectStdout();
    const run = await runJob(load("github-issues-digest"), { config: mockConfig(), store: memoryStore(), fetch, stdout: out.write, env: { GITHUB_TOKEN: "ghp_test" } }, { trigger: "cli" });
    assert.equal(run.status, "success", run.error ?? "");
    const call = fetch.calls[0]!;
    assert.match(call.url, /state=open/);
    assert.match(call.url, /since=\d{4}-\d\d-\d\dT/);
    assert.equal(call.headers.authorization, "Bearer ghp_test");
    assert.equal((run.outputs.real_issues as { value: unknown[] }).value.length, 2);
    assert.match(out.lines[0] ?? "", /^nodejs\/node: 2 issues in the last 24h/);
  });

  it("github-issues-digest: works without a token and halts when there are no issues", async () => {
    const fetch = mockFetch({ "https://api.github.com/": Response.json([]) });
    const run = await runJob(load("github-issues-digest"), { config: mockConfig(), store: memoryStore(), fetch, stdout: () => undefined, env: {} }, { trigger: "cli" });
    assert.equal(run.status, "halted");
    assert.equal(fetch.calls[0]?.headers.authorization, undefined);
  });

  it("uptime-incident-note: quiet when up, incident note on 5xx and on network errors", async () => {
    let mode: "up" | "500" | "down" = "up";
    const fetch = mockFetch({
      "https://example.com/health": () => {
        if (mode === "down") throw new TypeError("fetch failed: getaddrinfo ENOTFOUND");
        return new Response(mode === "up" ? "ok" : "upstream error", { status: mode === "up" ? 200 : 500 });
      },
    });
    const out = collectStdout();
    const deps = { config: mockConfig(), store: memoryStore(), fetch, stdout: out.write, env: {} };
    const j = load("uptime-incident-note");
    assert.equal((await runJob(j, deps, { trigger: "cli" })).status, "halted");
    mode = "500";
    assert.equal((await runJob(j, deps, { trigger: "cli" })).status, "success");
    mode = "down";
    const down = await runJob(j, deps, { trigger: "cli" });
    assert.equal(down.status, "success", down.error ?? "");
    assert.equal(out.lines.length, 2);
    assert.match(out.lines[0] ?? "", /^DOWN: Example API\n\[mock LLM\].*HTTP 500/);
    assert.match(out.lines[1] ?? "", /request failed: fetch failed: getaddrinfo ENOTFOUND/);
  });
});
