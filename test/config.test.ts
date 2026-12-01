import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildConfig, ConfigError, loadConfig, loadJobsDir, parseJobYaml } from "../src/config.js";

describe("job parsing", () => {
  it("parses a full job with defaults", () => {
    const j = parseJobYaml(
      `
name: demo
schedule: { cron: "*/5 * * * *", timezone: Europe/Berlin }
timeout: 30s
retries: { attempts: 2, backoff: fixed, delay: 1s }
concurrency: queue
vars: { a: 1 }
steps:
  - id: fetch
    type: http
    url: "https://example.test/{{ vars.a }}"
  - type: notify
    message: "status {{ steps.fetch.status }}"
`,
    );
    assert.equal(j.name, "demo");
    assert.equal(j.enabled, true);
    assert.deepEqual(j.schedule, { kind: "cron", cron: "*/5 * * * *", timezone: "Europe/Berlin" });
    assert.equal(j.timeoutMs, 30_000);
    assert.deepEqual(j.retry, { retries: 2, backoff: "fixed", delayMs: 1000, maxDelayMs: 300_000 });
    assert.equal(j.concurrency, "queue");
    assert.equal(j.steps[0]?.type, "http");
    assert.equal(j.steps[1]?.id, "notify2"); // default id
  });

  it("accepts retries as a number and defaults the name from the file", () => {
    const j = parseJobYaml("schedule: { every: 1h }\nretries: 3\nsteps: [{ type: notify, message: hi }]", { defaultName: "from-file" });
    assert.equal(j.name, "from-file");
    assert.equal(j.retry.retries, 3);
    assert.equal(j.schedule.kind, "interval");
  });

  it("collects every problem in one error", () => {
    try {
      parseJobYaml(`
name: "bad name!"
schedule: { cron: "99 * * * *" }
concurrency: sometimes
colour: blue
steps:
  - id: my-step
    type: http
  - id: x
    type: condition
    if: "steps.a ==="
  - id: x
    type: llm
    prompt: "{{ unclosed( }}"
  - type: teleport
`);
      assert.fail("should throw");
    } catch (e) {
      assert.ok(e instanceof ConfigError);
      const text = e.issues.join("\n");
      for (const needle of ["name:", "invalid cron", "concurrency", 'unknown top-level key "colour"', "id: must match", "url: required", "steps[1](x).if", "duplicate step id", "steps[2](x).prompt", "type: must be one of"]) {
        assert.ok(text.includes(needle), `missing issue: ${needle}\n${text}`);
      }
    }
  });

  it("rejects unknown keys on steps and validates extract modes", () => {
    assert.throws(() => parseJobYaml("steps: [{ type: http, url: 'https://x', methd: POST }]", { defaultName: "j" }), /unknown key "methd"/);
    assert.throws(() => parseJobYaml("steps: [{ type: extract, from: steps.a, selector: p, regex: x }]", { defaultName: "j" }), /exactly one of/);
    assert.throws(() => parseJobYaml("steps: [{ type: notify, channel: slack, message: hi }]", { defaultName: "j" }), /url: required for slack/);
    assert.throws(() => parseJobYaml("steps: [{ type: shell, command: '{{ vars.cmd }}' }]", { defaultName: "j" }), /must be a literal/);
  });

  it("reports YAML syntax errors", () => {
    assert.throws(() => parseJobYaml("steps: [", { defaultName: "j" }), /YAML syntax error/);
  });
});

describe("jobs directory", () => {
  it("loads valid files and reports invalid ones and duplicate names", () => {
    const dir = mkdtempSync(join(tmpdir(), "ca-jobs-"));
    writeFileSync(join(dir, "a.yaml"), "steps: [{ type: notify, message: a }]");
    writeFileSync(join(dir, "b.yml"), "name: a\nsteps: [{ type: notify, message: b }]");
    writeFileSync(join(dir, "c.yaml"), "steps: 42");
    writeFileSync(join(dir, "notes.txt"), "ignored");
    const { jobs, errors } = loadJobsDir(dir);
    assert.deepEqual(
      jobs.map((j) => j.name),
      ["a"],
    );
    assert.equal(errors.length, 2);
    assert.match(errors.map((e) => e.error).join("\n"), /duplicate job name "a"/);
  });

  it("returns nothing for a missing directory", () => {
    assert.deepEqual(loadJobsDir("/nonexistent/cron-agents-jobs"), { jobs: [], errors: [] });
  });
});

describe("app config", () => {
  it("has safe defaults", () => {
    const c = buildConfig({}, "/srv/app", {});
    assert.equal(c.web.host, "127.0.0.1");
    assert.equal(c.shell.enabled, false);
    assert.equal(c.llm.defaultProvider, "mock");
    assert.equal(c.jobsDir, "/srv/app/jobs");
    assert.equal(c.dbPath, "/srv/app/.cron-agents/history.db");
  });

  it("requires source and as_of on pricing entries", () => {
    assert.throws(() => buildConfig({ llm: { pricing: [{ model: "m", inputPerMTok: 1, outputPerMTok: 2 }] } }, "/x", {}), /source/);
    const c = buildConfig({ llm: { pricing: [{ model: "m", inputPerMTok: 1, outputPerMTok: 2, source: "https://example.test/pricing", as_of: "2026-12-01" }] } }, "/x", {});
    assert.equal(c.llm.pricing[0]?.currency, "USD");
  });

  it("lets CRON_AGENTS_LLM_PROVIDER force a provider", () => {
    assert.equal(buildConfig({}, "/x", { CRON_AGENTS_LLM_PROVIDER: "mock" }).llm.forceProvider, "mock");
    assert.throws(() => buildConfig({}, "/x", { CRON_AGENTS_LLM_PROVIDER: "nope" }), /unknown provider "nope"/);
  });

  it("loads a config file and resolves paths relative to it", () => {
    const dir = mkdtempSync(join(tmpdir(), "ca-cfg-"));
    writeFileSync(
      join(dir, "cron-agents.config.yaml"),
      `jobsDir: ./my-jobs
timezone: Asia/Kolkata
llm:
  defaultProvider: local
  providers:
    local: { type: openai, baseUrl: "http://127.0.0.1:11434/v1/", apiKeyEnv: null, defaultModel: llama3 }
web: { port: 9000, auth: { username: admin, passwordEnv: CA_PASS } }
shell: { enabled: true, allow: [df] }
`,
    );
    const c = loadConfig({ cwd: dir, env: {} });
    assert.equal(c.jobsDir, join(dir, "my-jobs"));
    assert.equal(c.timezone, "Asia/Kolkata");
    assert.equal(c.llm.providers.local?.baseUrl, "http://127.0.0.1:11434/v1");
    assert.equal(c.llm.providers.local?.apiKeyEnv, null);
    assert.equal(c.web.port, 9000);
    assert.deepEqual(c.shell, { enabled: true, allow: ["df"] });
  });
});

describe("example config", () => {
  it("cron-agents.config.example.yaml parses with defaults", () => {
    const c = loadConfig({ configPath: "cron-agents.config.example.yaml", env: {} });
    assert.equal(c.web.host, "127.0.0.1");
    assert.equal(c.shell.enabled, false);
    assert.equal(c.llm.providers.local?.apiKeyEnv, null);
    assert.deepEqual(c.llm.pricing, []);
  });
});
