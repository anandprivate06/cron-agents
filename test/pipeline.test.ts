import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { describe, it } from "node:test";
import { runJob } from "../src/runner.js";
import type { MailMessage } from "../src/steps/index.js";
import type { AppConfig } from "../src/types.js";
import { collectStdout, job, memoryStore, mockFetch, testConfig } from "./helpers.js";

const PRODUCT_HTML = `<html><body>
  <h1 class="title">Mechanical Keyboard</h1>
  <span itemprop="price" content="2299.00">₹2,299.00</span>
  <ul><li class="tag">a</li><li class="tag">b</li></ul>
</body></html>`;

describe("step pipeline (mock HTTP + mock LLM)", () => {
  it("runs http -> extract -> condition -> llm -> notify and passes outputs along", async () => {
    const fetch = mockFetch({ "https://shop.test/p/1": PRODUCT_HTML });
    const out = collectStdout();
    const store = memoryStore();
    const j = job(`
name: price
vars: { threshold: 2500 }
steps:
  - id: page
    type: http
    url: https://shop.test/p/1
  - id: price
    type: extract
    from: steps.page.body
    selector: "[itemprop=price]"
    attr: content
  - id: tags
    type: extract
    from: steps.page.body
    selector: li.tag
    all: true
  - id: cheap
    type: condition
    if: number(steps.price.value) < vars.threshold
  - id: note
    type: llm
    prompt: "Price is {{ steps.price.value }} with tags {{ join(steps.tags.value, '+') }}"
    mock: { response: "Deal! {{ number(steps.price.value) }}" }
  - id: tell
    type: notify
    title: Alert
    message: "{{ steps.note.text }}"
`);
    const run = await runJob(j, { config: testConfig(), store, fetch, stdout: out.write }, { trigger: "cli" });
    assert.equal(run.status, "success", run.error ?? "");
    assert.deepEqual(out.lines, ["Alert\nDeal! 2299"]);
    assert.equal((run.outputs.price as { value: string }).value, "2299.00");
    assert.deepEqual((run.outputs.tags as { value: string[] }).value, ["a", "b"]);
    assert.ok(run.inputTokens > 0 && run.outputTokens > 0);
    assert.equal(run.costUsd, null); // no pricing configured -> unknown, never guessed
    assert.deepEqual(
      run.steps.map((s) => [s.id, s.status]),
      [
        ["page", "success"],
        ["price", "success"],
        ["tags", "success"],
        ["cheap", "success"],
        ["note", "success"],
        ["tell", "success"],
      ],
    );
    assert.equal(fetch.calls.length, 1);
    assert.match(fetch.calls[0]?.headers["user-agent"] ?? "", /cron-agents/);
  });

  it("halts (not fails) when a condition is false and skips remaining steps", async () => {
    const fetch = mockFetch({ "https://shop.test/": PRODUCT_HTML });
    const out = collectStdout();
    const j = job(`
steps:
  - { id: page, type: http, url: https://shop.test/ }
  - { id: price, type: extract, from: steps.page.body, selector: "[itemprop=price]", attr: content }
  - { id: cheap, type: condition, if: "number(steps.price.value) < 1000" }
  - { id: tell, type: notify, message: "should not print" }
`);
    const run = await runJob(j, { config: testConfig(), store: memoryStore(), fetch, stdout: out.write }, { trigger: "cli" });
    assert.equal(run.status, "halted");
    assert.deepEqual(out.lines, []);
    assert.equal(run.steps.find((s) => s.id === "tell")?.status, "skipped");
    assert.equal(run.steps.find((s) => s.id === "cheap")?.status, "halted");
  });

  it("fails the run when a condition with onFalse: fail is false", async () => {
    const j = job(`steps: [{ id: c, type: condition, if: "1 > 2", onFalse: fail, message: "nope {{ 1 + 1 }}" }]`);
    const run = await runJob(j, { config: testConfig(), store: memoryStore(), fetch: mockFetch({}) }, { trigger: "cli" });
    assert.equal(run.status, "failed");
    assert.match(run.error ?? "", /nope 2/);
  });

  it("extracts with JSONPath, regex and XML selectors", async () => {
    const fetch = mockFetch({
      "https://api.test/items": { items: [{ name: "x", price: 5 }, { name: "y", price: 12 }], open: [{ id: 1 }, { id: 2, pull_request: {} }] },
      "https://feed.test/rss": `<?xml version="1.0"?><rss><channel><title>Feed</title>
        <item><title><![CDATA[First & best]]></title><link>https://a.test/1</link></item>
        <item><title>Second</title><link>https://a.test/2</link></item></channel></rss>`,
    });
    const j = job(`
steps:
  - { id: api, type: http, url: https://api.test/items }
  - { id: names, type: extract, from: steps.api.json, jsonpath: "$.items[*].name", all: true }
  - { id: pricey, type: extract, from: steps.api.body, jsonpath: "$.items[?(@.price > 10)].name" }
  - { id: issues, type: extract, from: steps.api.json, jsonpath: "$.open[?(!@.pull_request)]", all: true }
  - { id: num, type: extract, from: "'order #4521 shipped'", regex: "#(\\\\d+)" }
  - { id: feed, type: http, url: https://feed.test/rss }
  - { id: titles, type: extract, from: steps.feed.body, format: xml, selector: "item > title", all: true }
  - { id: links, type: extract, from: steps.feed.body, format: xml, selector: "item > link", all: true }
`);
    const run = await runJob(j, { config: testConfig(), store: memoryStore(), fetch }, { trigger: "cli" });
    assert.equal(run.status, "success", run.error ?? "");
    const v = (id: string) => (run.outputs[id] as { value: unknown }).value;
    assert.deepEqual(v("names"), ["x", "y"]);
    assert.equal(v("pricey"), "y");
    assert.deepEqual(v("issues"), [{ id: 1 }]);
    assert.equal(v("num"), "4521");
    assert.deepEqual(v("titles"), ["First & best", "Second"]);
    assert.deepEqual(v("links"), ["https://a.test/1", "https://a.test/2"]);
  });

  it("fails on non-2xx unless failOnStatus is false; continueOnError keeps going", async () => {
    const fetch = mockFetch({
      "https://down.test/": () => new Response("boom", { status: 503 }),
      "https://gone.test/": () => {
        throw new TypeError("fetch failed: ECONNREFUSED");
      },
    });
    const strict = await runJob(job(`steps: [{ id: a, type: http, url: https://down.test/ }]`), { config: testConfig(), store: memoryStore(), fetch }, { trigger: "cli" });
    assert.equal(strict.status, "failed");
    assert.match(strict.error ?? "", /HTTP 503/);

    const out = collectStdout();
    const lenient = await runJob(
      job(`
steps:
  - { id: a, type: http, url: https://down.test/, failOnStatus: false }
  - { id: b, type: http, url: https://gone.test/, continueOnError: true }
  - { id: n, type: notify, message: "a={{ steps.a.status }} b={{ steps.b.error }}" }
`),
      { config: testConfig(), store: memoryStore(), fetch, stdout: out.write },
      { trigger: "cli" },
    );
    assert.equal(lenient.status, "success", lenient.error ?? "");
    assert.deepEqual(out.lines, ["a=503 b=fetch failed: ECONNREFUSED"]);
    assert.equal(lenient.steps.find((s) => s.id === "b")?.status, "failed");
  });

  it("sends templated query, headers and JSON bodies; drops empty headers", async () => {
    const fetch = mockFetch({ "https://api.test/": { ok: true } });
    const j = job(`
vars: { q: "a b" }
steps:
  - id: post
    type: http
    method: POST
    url: https://api.test/search
    query: { q: "{{ vars.q }}", n: 5 }
    headers: { x-token: "{{ env.TOKEN }}", authorization: "{{ env.MISSING ? 'Bearer ' + env.MISSING : '' }}" }
    body: { query: "{{ vars.q }}", list: [1, "{{ 1 + 1 }}"] }
`);
    const run = await runJob(j, { config: testConfig(), store: memoryStore(), fetch, env: { TOKEN: "t0k" } }, { trigger: "cli" });
    assert.equal(run.status, "success", run.error ?? "");
    const call = fetch.calls[0]!;
    assert.equal(call.url, "https://api.test/search?q=a+b&n=5");
    assert.equal(call.method, "POST");
    assert.equal(call.headers["x-token"], "t0k");
    assert.equal(call.headers.authorization, undefined);
    assert.equal(call.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(call.body ?? ""), { query: "a b", list: [1, 2] });
  });

  it("rejects non-http URLs and oversized responses", async () => {
    const big = "x".repeat(2000);
    const fetch = mockFetch({ "https://big.test/": big });
    const file = await runJob(job(`steps: [{ type: http, url: "file:///etc/passwd" }]`), { config: testConfig(), store: memoryStore(), fetch }, { trigger: "cli" });
    assert.match(file.error ?? "", /only http\(s\)/);
    const tooBig = await runJob(job(`steps: [{ type: http, url: "https://big.test/", maxBytes: 100 }]`), { config: testConfig(), store: memoryStore(), fetch }, { trigger: "cli" });
    assert.match(tooBig.error ?? "", /too large/);
  });
});

describe("LLM providers over mocked HTTP", () => {
  const pricing = [{ model: "test-model", inputPerMTok: 2, outputPerMTok: 8, currency: "USD", source: "test fixture", as_of: "2026-12-01" }];
  const withProviders = (): AppConfig => {
    const base = testConfig();
    return { ...base, llm: { ...base.llm, defaultProvider: "openai", pricing } };
  };

  it("calls an OpenAI-compatible endpoint and computes cost from the pricing table", async () => {
    const fetch = mockFetch({
      "https://api.openai.com/v1/chat/completions": (req) => {
        const body = JSON.parse(req.body ?? "{}") as { model: string; messages: { role: string; content: string }[]; max_tokens: number };
        assert.equal(req.headers.authorization, "Bearer sk-test");
        assert.equal(body.model, "test-model");
        assert.deepEqual(body.messages, [
          { role: "system", content: "be brief" },
          { role: "user", content: "Summarise 42" },
        ]);
        assert.equal(body.max_tokens, 50);
        return Response.json({ model: "test-model", choices: [{ message: { content: "Short." } }], usage: { prompt_tokens: 1000, completion_tokens: 500 } });
      },
    });
    const j = job(`steps: [{ id: s, type: llm, model: test-model, system: be brief, prompt: "Summarise {{ 40 + 2 }}", maxTokens: 50 }]`);
    const run = await runJob(j, { config: withProviders(), store: memoryStore(), fetch, env: { OPENAI_API_KEY: "sk-test" } }, { trigger: "cli" });
    assert.equal(run.status, "success", run.error ?? "");
    assert.equal((run.outputs.s as { text: string }).text, "Short.");
    assert.equal(run.inputTokens, 1000);
    assert.equal(run.outputTokens, 500);
    assert.ok(Math.abs((run.costUsd ?? 0) - (1000 * 2 + 500 * 8) / 1e6) < 1e-12);
  });

  it("prefers a cost reported by the provider", async () => {
    const fetch = mockFetch({
      "https://api.openai.com/v1/chat/completions": Response.json({ choices: [{ message: { content: "x" } }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.0123 } }),
    });
    const run = await runJob(job(`steps: [{ type: llm, model: other, prompt: hi }]`), { config: withProviders(), store: memoryStore(), fetch, env: { OPENAI_API_KEY: "k" } }, { trigger: "cli" });
    assert.equal(run.costUsd, 0.0123);
  });

  it("calls the Anthropic Messages API", async () => {
    const fetch = mockFetch({
      "https://api.anthropic.com/v1/messages": (req) => {
        assert.equal(req.headers["x-api-key"], "ak-test");
        assert.equal(req.headers["anthropic-version"], "2023-06-01");
        const body = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
        assert.match(String(body.system), /^sys\n\n.*JSON/); // json: true adds a JSON instruction
        assert.equal(body.max_tokens, 1024);
        return Response.json({ model: "claude-test", content: [{ type: "text", text: '```json\n{"ok": true}\n```' }], usage: { input_tokens: 10, output_tokens: 5 } });
      },
    });
    const j = job(`steps: [{ id: a, type: llm, provider: anthropic, model: claude-test, system: sys, prompt: hi, json: true }]`);
    const run = await runJob(j, { config: testConfig(), store: memoryStore(), fetch, env: { ANTHROPIC_API_KEY: "ak-test" } }, { trigger: "cli" });
    assert.equal(run.status, "success", run.error ?? "");
    assert.deepEqual((run.outputs.a as { json: unknown }).json, { ok: true });
    assert.equal(run.inputTokens, 10);
  });

  it("fails clearly when the API key is missing or the provider errors", async () => {
    const fetch = mockFetch({ "https://api.openai.com/": () => new Response('{"error":"rate limited"}', { status: 429 }) });
    const noKey = await runJob(job(`steps: [{ type: llm, provider: openai, model: m, prompt: hi }]`), { config: testConfig(), store: memoryStore(), fetch, env: {} }, { trigger: "cli" });
    assert.match(noKey.error ?? "", /OPENAI_API_KEY is not set/);
    const limited = await runJob(job(`steps: [{ type: llm, provider: openai, model: m, prompt: hi }]`), { config: testConfig(), store: memoryStore(), fetch, env: { OPENAI_API_KEY: "k" } }, { trigger: "cli" });
    assert.match(limited.error ?? "", /HTTP 429/);
  });

  it("forceProvider routes every llm step to the mock (no network)", async () => {
    const base = testConfig();
    const config = { ...base, llm: { ...base.llm, forceProvider: "mock" } };
    const fetch = mockFetch({});
    const run = await runJob(job(`steps: [{ id: a, type: llm, provider: anthropic, model: x, prompt: "hello there" }]`), { config, store: memoryStore(), fetch, env: {} }, { trigger: "cli" });
    assert.equal(run.status, "success");
    assert.equal((run.outputs.a as { text: string }).text, "[mock LLM] hello there");
    assert.equal(fetch.calls.length, 0);
  });
});

describe("notify channels", () => {
  it("posts Slack, Discord and generic webhooks", async () => {
    const fetch = mockFetch({ "https://hooks.slack.com/": new Response("ok"), "https://discord.com/api/webhooks/": new Response(null, { status: 204 }), "https://hooks.test/": { ok: 1 } });
    const j = job(`
steps:
  - { type: notify, channel: slack, url: "{{ env.SLACK }}", title: T, message: "m1" }
  - { type: notify, channel: discord, url: "https://discord.com/api/webhooks/1/abc", message: "m2" }
  - { type: notify, channel: webhook, url: "https://hooks.test/x", headers: { x-k: v }, body: { text: "m3", n: "{{ 2 * 2 }}" } }
`);
    const run = await runJob(j, { config: testConfig(), store: memoryStore(), fetch, env: { SLACK: "https://hooks.slack.com/services/T/B/secret" } }, { trigger: "cli" });
    assert.equal(run.status, "success", run.error ?? "");
    assert.deepEqual(JSON.parse(fetch.calls[0]?.body ?? ""), { text: "*T*\nm1" });
    assert.deepEqual(JSON.parse(fetch.calls[1]?.body ?? ""), { content: "m2" });
    assert.deepEqual(JSON.parse(fetch.calls[2]?.body ?? ""), { text: "m3", n: 4 });
    assert.equal(fetch.calls[2]?.headers["x-k"], "v");
  });

  it("sends email through the mail hook and validates recipients", async () => {
    const sent: MailMessage[] = [];
    const sendMail = async (m: MailMessage) => void sent.push(m);
    const ok = await runJob(job(`steps: [{ type: notify, channel: email, to: [a@x.test, "{{ 'b' }}@x.test"], subject: "S\\nInjected: 1", message: body }]`), { config: testConfig(), store: memoryStore(), fetch: mockFetch({}), sendMail }, { trigger: "cli" });
    assert.equal(ok.status, "success", ok.error ?? "");
    assert.deepEqual(sent[0]?.to, ["a@x.test", "b@x.test"]);
    assert.equal(sent[0]?.subject, "S Injected: 1"); // no header injection via newlines
    const bad = await runJob(job(`steps: [{ type: notify, channel: email, to: "not an email", message: body }]`), { config: testConfig(), store: memoryStore(), fetch: mockFetch({}), sendMail }, { trigger: "cli" });
    assert.match(bad.error ?? "", /invalid email/);
    const noSmtp = await runJob(job(`steps: [{ type: notify, channel: email, to: a@x.test, message: body }]`), { config: testConfig(), store: memoryStore(), fetch: mockFetch({}) }, { trigger: "cli" });
    assert.match(noSmtp.error ?? "", /smtp/);
  });

  it("redacts webhook secrets from logs", async () => {
    const fetch = mockFetch({ "https://hooks.slack.com/": new Response("nope", { status: 404 }) });
    const store = memoryStore();
    const run = await runJob(job(`steps: [{ type: notify, channel: slack, url: "https://hooks.slack.com/services/T/B/supersecret", message: m }]`), { config: testConfig(), store, fetch }, { trigger: "cli" });
    assert.equal(run.status, "failed");
    assert.ok(!(run.error ?? "").includes("supersecret"));
    assert.ok(!store.getLogs(run.id).some((l) => l.message.includes("supersecret")));
  });
});

describe("shell step", () => {
  const shellJob = () => job(`steps: [{ id: sh, type: shell, command: "${process.execPath}", args: ["-e", "console.log('hi ' + process.argv[1])", "{{ 'there' }}"] }]`);

  it("is disabled by default", async () => {
    const run = await runJob(shellJob(), { config: testConfig(), store: memoryStore(), fetch: mockFetch({}) }, { trigger: "cli" });
    assert.equal(run.status, "failed");
    assert.match(run.error ?? "", /shell steps are disabled/);
  });

  it("only runs allowlisted commands, without a shell", async () => {
    const notAllowed = await runJob(shellJob(), { config: testConfig({ shell: { enabled: true, allow: ["/bin/echo"] } }), store: memoryStore(), fetch: mockFetch({}) }, { trigger: "cli" });
    assert.match(notAllowed.error ?? "", /not in shell.allow/);
    const run = await runJob(shellJob(), { config: testConfig({ baseDir: tmpdir(), shell: { enabled: true, allow: [process.execPath] } }), store: memoryStore(), fetch: mockFetch({}) }, { trigger: "cli" });
    assert.equal(run.status, "success", run.error ?? "");
    assert.equal((run.outputs.sh as { stdout: string }).stdout, "hi there\n");
  });
});
