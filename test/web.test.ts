import assert from "node:assert/strict";
import { request } from "node:http";
import type { Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { Scheduler } from "../src/scheduler.js";
import type { AppConfig } from "../src/types.js";
import { createWebServer, hostAllowed, listen } from "../src/web/server.js";
import { collectStdout, job, memoryStore, testConfig } from "./helpers.js";

interface Res {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function call(port: number, path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path, method: opts.method ?? "GET", headers: { host: `127.0.0.1:${port}`, ...opts.headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

const form = (data: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(data).toString(),
});

function setup(config: AppConfig = testConfig()) {
  const store = memoryStore();
  const out = collectStdout();
  const scheduler = new Scheduler({
    config,
    store,
    stdout: out.write,
    jobs: [
      job(`name: hello
description: "<script>alert(1)</script> says hi"
steps: [{ type: notify, message: "hello from web" }]`),
    ],
  });
  return { store, scheduler, out, config };
}

describe("web UI", () => {
  let server: Server;
  let port: number;
  let ctx: ReturnType<typeof setup>;

  before(async () => {
    ctx = setup();
    server = createWebServer({ scheduler: ctx.scheduler, store: ctx.store, config: ctx.config });
    port = (await listen(server, "127.0.0.1", 0)).port;
  });
  after(async () => {
    await ctx.scheduler.stop();
    server.close();
  });

  const csrfToken = async () => {
    const res = await call(port, "/");
    return /name="csrf" value="([a-f0-9]+)"/.exec(res.body)?.[1] ?? "";
  };

  it("lists jobs and escapes HTML", async () => {
    const res = await call(port, "/");
    assert.equal(res.status, 200);
    assert.match(res.body, /href="\/jobs\/hello"/);
    assert.ok(!res.body.includes("<script>alert(1)</script>"));
    assert.match(res.body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(String(res.headers["content-security-policy"]), /default-src 'none'/);
  });

  it("runs a job via POST with the CSRF token and shows the run", async () => {
    const res = await call(port, "/jobs/hello/run", form({ csrf: await csrfToken() }));
    assert.equal(res.status, 303);
    const location = String(res.headers.location);
    assert.match(location, /^\/runs\/\d+$/);
    await ctx.scheduler.idle("hello");
    const runPage = await call(port, location);
    assert.equal(runPage.status, 200);
    assert.match(runPage.body, /s-success/);
    assert.match(runPage.body, /hello from web/);
    assert.deepEqual(ctx.out.lines, ["hello from web"]);
    const api = JSON.parse((await call(port, `/api${location}`)).body) as { status: string; trigger: string; logs: unknown[] };
    assert.equal(api.status, "success");
    assert.equal(api.trigger, "web");
    assert.ok(api.logs.length > 0);
  });

  it("accepts the X-Cron-Agents header instead of a token for scripted clients", async () => {
    const res = await call(port, "/jobs/hello/run", { method: "POST", headers: { "x-cron-agents": "1" } });
    assert.equal(res.status, 303);
    await ctx.scheduler.idle("hello");
  });

  it("rejects POST without a valid CSRF token", async () => {
    assert.equal((await call(port, "/jobs/hello/run", form({ csrf: "nope" }))).status, 403);
    assert.equal((await call(port, "/jobs/hello/run", form({}))).status, 403);
  });

  it("rejects a wrong Host header with 421 (DNS rebinding)", async () => {
    const res = await call(port, "/", { headers: { host: `evil.example:${port}` } });
    assert.equal(res.status, 421);
    const api = await call(port, "/api/jobs", { headers: { host: "attacker.test" } });
    assert.equal(api.status, 421);
    const post = await call(port, "/jobs/hello/run", { method: "POST", headers: { host: "rebind.attacker.test", "x-cron-agents": "1" } });
    assert.equal(post.status, 421);
    assert.equal((await call(port, "/", { headers: { host: `localhost:${port}` } })).status, 200);
  });

  it("rejects a foreign Origin with 403 even with a valid token", async () => {
    const token = await csrfToken();
    const f = form({ csrf: token });
    const res = await call(port, "/jobs/hello/run", { ...f, headers: { ...f.headers, origin: "http://evil.example" } });
    assert.equal(res.status, 403);
    const rebound = await call(port, "/jobs/hello/run", { ...f, headers: { ...f.headers, origin: `http://evil.example:${port}` } });
    assert.equal(rebound.status, 403);
    const crossSite = await call(port, "/jobs/hello/run", { ...f, headers: { ...f.headers, "sec-fetch-site": "cross-site" } });
    assert.equal(crossSite.status, 403);
    const ok = await call(port, "/jobs/hello/run", { ...f, headers: { ...f.headers, origin: `http://127.0.0.1:${port}` } });
    assert.equal(ok.status, 303);
    await ctx.scheduler.idle("hello");
  });

  it("answers GET on a state-changing route with 405", async () => {
    const res = await call(port, "/jobs/hello/run");
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, "POST");
  });

  it("returns 404 for unknown jobs and runs", async () => {
    assert.equal((await call(port, "/jobs/nope")).status, 404);
    assert.equal((await call(port, "/runs/99999")).status, 404);
  });
});

describe("web UI binding and auth", () => {
  it("refuses a non-loopback bind without web.auth", () => {
    const ctx = setup(testConfig());
    assert.throws(() => createWebServer({ scheduler: ctx.scheduler, store: ctx.store, config: ctx.config, host: "0.0.0.0" }), /refusing to bind/);
    assert.throws(
      () => createWebServer({ scheduler: ctx.scheduler, store: ctx.store, config: { ...ctx.config, web: { ...ctx.config.web, host: "192.168.1.10" } } }),
      /refusing to bind/,
    );
  });

  it("requires basic auth when configured", async () => {
    const base = testConfig();
    const config: AppConfig = { ...base, web: { ...base.web, auth: { username: "admin", passwordEnv: "CA_TEST_PASS" } } };
    const ctx = setup(config);
    assert.throws(() => createWebServer({ scheduler: ctx.scheduler, store: ctx.store, config, env: {} }), /CA_TEST_PASS/);
    const server = createWebServer({ scheduler: ctx.scheduler, store: ctx.store, config, env: { CA_TEST_PASS: "s3cret" } });
    const { port } = await listen(server, "127.0.0.1", 0);
    try {
      const noAuth = await call(port, "/");
      assert.equal(noAuth.status, 401);
      assert.match(String(noAuth.headers["www-authenticate"]), /Basic/);
      const bad = await call(port, "/", { headers: { authorization: `Basic ${Buffer.from("admin:wrong").toString("base64")}` } });
      assert.equal(bad.status, 401);
      const good = await call(port, "/", { headers: { authorization: `Basic ${Buffer.from("admin:s3cret").toString("base64")}` } });
      assert.equal(good.status, 200);
    } finally {
      server.close();
    }
  });

  it("allows non-loopback binds with auth, and configured extra hosts", () => {
    const allow = { names: ["localhost", "127.0.0.1", "[::1]", "cron.internal", "proxy.example:443"], port: 8787 };
    assert.equal(hostAllowed("cron.internal:8787", allow), true);
    assert.equal(hostAllowed("cron.internal", allow), true);
    assert.equal(hostAllowed("proxy.example:443", allow), true);
    assert.equal(hostAllowed("proxy.example:8787", allow), false);
    assert.equal(hostAllowed("[::1]:8787", allow), true);
    assert.equal(hostAllowed("127.0.0.1:9999", allow), false);
    assert.equal(hostAllowed("evil.com", allow), false);
    assert.equal(hostAllowed(undefined, allow), false);
    assert.equal(hostAllowed("127.0.0.1:8787@evil", allow), false);
  });
});
