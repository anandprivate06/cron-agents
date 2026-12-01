import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { formatDuration } from "../duration.js";
import { describeSchedule, nextRuns } from "../schedule.js";
import type { Scheduler } from "../scheduler.js";
import type { RunStore } from "../store.js";
import type { AppConfig, JobDefinition, RunRecord } from "../types.js";
import { badge, esc, fmtTime, page, relative } from "./html.js";

export interface WebOptions {
  scheduler: Scheduler;
  store: RunStore;
  config: AppConfig;
  env?: NodeJS.ProcessEnv;
  /** Jobs that failed to load, shown on the index page. */
  loadErrors?: { file: string; error: string }[];
  /** Address the server will bind to (defaults to config.web.host). Used for the bind/auth check and Host allowlist. */
  host?: string;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return LOOPBACK.has(h) || /^127\.\d+\.\d+\.\d+$/.test(h);
}

const WILDCARD = new Set(["0.0.0.0", "::", "[::]", ""]);

/** Splits a Host header / URL host into a lower-case hostname and an optional port. */
export function splitHost(value: string): { hostname: string; port: string | null } | null {
  const v = value.trim().toLowerCase();
  const m = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(v);
  if (!m) return null;
  return { hostname: m[1] as string, port: m[2] ?? null };
}

/**
 * Host-header allowlist (DNS-rebinding defence): loopback names, the bind
 * address and web.allowedHosts. If the allowlist entry has no port, any port
 * matches only when it equals the bound port (or no port is given).
 */
export function hostAllowed(hostHeader: string | undefined, allow: { names: string[]; port: number | null }): boolean {
  if (!hostHeader) return false;
  const parsed = splitHost(hostHeader);
  if (!parsed) return false;
  for (const entry of allow.names) {
    const e = splitHost(entry);
    if (!e || e.hostname !== parsed.hostname) continue;
    if (e.port !== null) {
      if (e.port === parsed.port) return true;
      continue;
    }
    if (parsed.port === null || allow.port === null || Number(parsed.port) === allow.port) return true;
  }
  return false;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Creates (but does not start) the web UI server. */
export function createWebServer(opts: WebOptions): Server {
  const { scheduler, store, config } = opts;
  const env = opts.env ?? process.env;
  const bindHost = opts.host ?? config.web.host;
  if (!isLoopback(bindHost) && !config.web.auth) {
    throw new Error(
      `refusing to bind the web UI to ${bindHost} without authentication: configure web.auth (username + passwordEnv) or bind to 127.0.0.1`,
    );
  }
  const allowNames = ["localhost", "127.0.0.1", "[::1]", ...config.web.allowedHosts];
  if (!WILDCARD.has(bindHost)) allowNames.push(bindHost.includes(":") && !bindHost.startsWith("[") ? `[${bindHost}]` : bindHost);
  const csrf = randomBytes(24).toString("hex");
  let password: string | undefined;
  if (config.web.auth) {
    password = env[config.web.auth.passwordEnv];
    if (!password) throw new Error(`web.auth is configured but env var ${config.web.auth.passwordEnv} is empty`);
  }

  const send = (res: ServerResponse, status: number, body: string, type = "text/html; charset=utf-8") => {
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, data: unknown) => send(res, status, JSON.stringify(data, null, 2), "application/json; charset=utf-8");
  const notFound = (res: ServerResponse) => send(res, 404, page("Not found", "<p>Not found.</p>"));

  function authorized(req: IncomingMessage): boolean {
    if (!config.web.auth || password === undefined) return true;
    const h = req.headers.authorization ?? "";
    if (!h.startsWith("Basic ")) return false;
    const decoded = Buffer.from(h.slice(6), "base64").toString("utf8");
    const idx = decoded.indexOf(":");
    if (idx < 0) return false;
    // Evaluate both comparisons to keep timing independent of which part is wrong.
    const userOk = safeEqual(decoded.slice(0, idx), config.web.auth.username);
    const passOk = safeEqual(decoded.slice(idx + 1), password);
    return userOk && passOk;
  }

  let boundPort: number | null = null;
  const allowList = () => ({ names: allowNames, port: boundPort });

  /** Origin (when sent) must be one of our allowed hosts, never just "whatever Host says". */
  function originAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (origin === undefined) return true; // non-browser clients; CSRF token still required
    try {
      const u = new URL(origin);
      if (u.protocol !== "http:" && u.protocol !== "https:") return false;
      return hostAllowed(u.host, allowList());
    } catch {
      return false;
    }
  }

  async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16 * 1024) throw new Error("form too large");
    }
    return new URLSearchParams(body);
  }

  function jobRow(job: JobDefinition): string {
    const next = scheduler.nextRunAt(job.name);
    const last = store.lastRun(job.name);
    const st = scheduler.status(job.name);
    const tz = job.schedule.kind === "cron" ? job.schedule.timezone : config.timezone;
    return `<tr>
      <td><a href="/jobs/${encodeURIComponent(job.name)}">${esc(job.name)}</a>${job.description ? `<div class="muted">${esc(job.description)}</div>` : ""}</td>
      <td class="mono">${esc(describeSchedule(job.schedule))}</td>
      <td>${job.enabled ? (next ? `${esc(fmtTime(next.getTime(), tz))}<div class="muted">${esc(relative(next.getTime()))}</div>` : "-") : '<span class="muted">disabled</span>'}</td>
      <td>${st.runningRunId ? `${badge("running")} <a href="/runs/${st.runningRunId}">#${st.runningRunId}</a>${st.queued ? ` <span class="muted">+${st.queued} queued</span>` : ""}` : last ? `${badge(last.status)} <a href="/runs/${last.id}">#${last.id}</a> <span class="muted">${esc(relative(last.startedAt))}</span>` : '<span class="muted">never</span>'}</td>
      <td>${runNowForm(job.name)}</td></tr>`;
  }

  function runNowForm(name: string): string {
    return `<form method="post" action="/jobs/${encodeURIComponent(name)}/run"><input type="hidden" name="csrf" value="${csrf}"><button type="submit">Run now</button></form>`;
  }

  function runsTable(runs: RunRecord[], showJob: boolean): string {
    if (runs.length === 0) return '<p class="muted">No runs yet.</p>';
    return `<table><thead><tr><th>Run</th>${showJob ? "<th>Job</th>" : ""}<th>Status</th><th>Trigger</th><th>Started</th><th>Duration</th><th>Attempts</th><th>Tokens</th><th>Cost</th><th>Error</th></tr></thead><tbody>
      ${runs
        .map(
          (r) => `<tr><td><a href="/runs/${r.id}">#${r.id}</a></td>${showJob ? `<td><a href="/jobs/${encodeURIComponent(r.job)}">${esc(r.job)}</a></td>` : ""}
        <td>${badge(r.status)}</td><td>${esc(r.trigger)}</td><td>${esc(fmtTime(r.startedAt, config.timezone))}</td><td>${esc(formatDuration(r.durationMs))}</td>
        <td>${r.attempts}</td><td class="mono">${r.inputTokens + r.outputTokens || "-"}</td><td class="mono">${r.costUsd === null ? "-" : `$${r.costUsd.toFixed(5)}`}</td>
        <td class="muted">${esc((r.error ?? "").slice(0, 140))}</td></tr>`,
        )
        .join("")}</tbody></table>`;
  }

  function indexPage(): string {
    const jobs = scheduler.jobs.slice().sort((a, b) => a.name.localeCompare(b.name));
    const errors = opts.loadErrors ?? [];
    return page(
      "Jobs",
      `<h2>Jobs</h2>
      ${jobs.length === 0 ? `<p class="muted">No jobs found in ${esc(config.jobsDir)}.</p>` : `<table><thead><tr><th>Job</th><th>Schedule</th><th>Next run</th><th>Last run</th><th></th></tr></thead><tbody>${jobs.map(jobRow).join("")}</tbody></table>`}
      ${errors.length ? `<h3>Invalid job files</h3><pre>${esc(errors.map((e) => `${e.file}\n${e.error}`).join("\n\n"))}</pre>` : ""}
      <h3>Recent runs</h3>${runsTable(store.listRuns({ limit: 20 }), true)}`,
      { refreshSeconds: 15 },
    );
  }

  function jobPage(job: JobDefinition, pageNo: number): string {
    const perPage = 50;
    const runs = store.listRuns({ job: job.name, limit: perPage, offset: pageNo * perPage });
    const tz = job.schedule.kind === "cron" ? job.schedule.timezone : config.timezone;
    const upcoming = job.enabled ? nextRuns(job.schedule, new Date(), 5) : [];
    const st = scheduler.status(job.name);
    return page(
      job.name,
      `<h2>${esc(job.name)} ${runNowForm(job.name)}</h2>
      ${job.description ? `<p>${esc(job.description)}</p>` : ""}
      <dl><dt>Schedule</dt><dd class="mono">${esc(describeSchedule(job.schedule))}</dd>
      <dt>Enabled</dt><dd>${job.enabled ? "yes" : "no"}</dd>
      <dt>Timeout</dt><dd>${esc(formatDuration(job.timeoutMs))}</dd>
      <dt>Retries</dt><dd>${job.retry.retries} (${esc(job.retry.backoff)}, ${esc(formatDuration(job.retry.delayMs))} base)</dd>
      <dt>Concurrency</dt><dd>${esc(job.concurrency)}${st.runningRunId ? ` · running #${st.runningRunId}` : ""}${st.queued ? ` · ${st.queued} queued` : ""}</dd>
      <dt>Steps</dt><dd class="mono">${job.steps.map((s) => `${esc(s.id)} (${esc(s.type)})`).join(" → ")}</dd>
      <dt>Next runs</dt><dd>${upcoming.length ? upcoming.map((d) => esc(fmtTime(d.getTime(), tz))).join("<br>") : "-"}</dd>
      ${job.file ? `<dt>File</dt><dd class="mono">${esc(job.file)}</dd>` : ""}</dl>
      <h3>History</h3>${runsTable(runs, false)}
      <p>${pageNo > 0 ? `<a href="?page=${pageNo - 1}">← newer</a> ` : ""}${runs.length === perPage ? `<a href="?page=${pageNo + 1}">older →</a>` : ""}</p>`,
      st.runningRunId ? { refreshSeconds: 5 } : {},
    );
  }

  function runPage(run: RunRecord): string {
    const logs = store.getLogs(run.id);
    const live = run.status === "running" || run.status === "queued";
    return page(
      `${run.job} #${run.id}`,
      `<h2><a href="/jobs/${encodeURIComponent(run.job)}">${esc(run.job)}</a> · run #${run.id} ${badge(run.status)}</h2>
      <dl><dt>Trigger</dt><dd>${esc(run.trigger)}</dd>
      <dt>Scheduled for</dt><dd>${esc(fmtTime(run.scheduledAt, config.timezone))}</dd>
      <dt>Started</dt><dd>${esc(fmtTime(run.startedAt, config.timezone))}</dd>
      <dt>Finished</dt><dd>${esc(fmtTime(run.finishedAt, config.timezone))}</dd>
      <dt>Duration</dt><dd>${esc(formatDuration(run.durationMs))}</dd>
      <dt>Attempts</dt><dd>${run.attempts}</dd>
      <dt>Tokens</dt><dd>${run.inputTokens} in / ${run.outputTokens} out</dd>
      <dt>Cost</dt><dd>${run.costUsd === null ? '<span class="muted">unknown (no usage cost or pricing entry)</span>' : `$${run.costUsd.toFixed(6)}`}</dd>
      ${run.error ? `<dt>Error</dt><dd class="lvl-error">${esc(run.error)}</dd>` : ""}</dl>
      ${run.steps.length ? `<h3>Steps</h3><table><thead><tr><th>Step</th><th>Type</th><th>Status</th><th>Duration</th><th>Error</th></tr></thead><tbody>${run.steps.map((s) => `<tr><td class="mono">${esc(s.id)}</td><td>${esc(s.type)}</td><td>${badge(s.status)}</td><td>${esc(formatDuration(s.durationMs))}</td><td class="muted">${esc(s.error ?? "")}</td></tr>`).join("")}</tbody></table>` : ""}
      <h3>Logs</h3><pre>${logs.map((l) => `<span class="lvl-${esc(l.level)}">${esc(new Date(l.ts).toISOString())} ${esc(l.level.toUpperCase().padEnd(5))} ${l.attempt > 1 ? `[try ${l.attempt}] ` : ""}${l.step ? `[${esc(l.step)}] ` : ""}${esc(l.message)}</span>`).join("\n") || "(no logs)"}</pre>
      <h3>Outputs</h3><pre>${esc(JSON.stringify(run.outputs, null, 2))}</pre>`,
      live ? { refreshSeconds: 2 } : {},
    );
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // DNS-rebinding defence: only answer for hosts we expect, before anything else.
    if (!hostAllowed(req.headers.host, allowList())) {
      res.writeHead(421, { "content-type": "text/plain" });
      res.end("misdirected request: Host not allowed (add it to web.allowedHosts if you use a reverse proxy)");
      return;
    }
    if (!authorized(req)) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="cron-agents", charset="UTF-8"', "content-type": "text/plain" });
      res.end("authentication required");
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/healthz") return json(res, 200, { ok: true });
    if (method === "GET" && parts.length === 0) return send(res, 200, indexPage());
    if (method === "GET" && parts[0] === "jobs" && parts.length === 2) {
      const job = scheduler.getJob(parts[1] as string);
      if (!job) return notFound(res);
      return send(res, 200, jobPage(job, Math.max(0, Number(url.searchParams.get("page")) || 0)));
    }
    if (method === "GET" && parts[0] === "runs" && parts.length === 2) {
      const run = store.getRun(Number(parts[1]));
      return run ? send(res, 200, runPage(run)) : notFound(res);
    }
    if (parts[0] === "jobs" && parts[2] === "run" && parts.length === 3) {
      if (method !== "POST") {
        res.writeHead(405, { allow: "POST", "content-type": "text/plain" });
        res.end("method not allowed: use POST");
        return;
      }
      const job = scheduler.getJob(parts[1] as string);
      if (!job) return notFound(res);
      const forbidden = (why: string) => send(res, 403, page("Forbidden", `<p>${esc(why)}</p>`));
      if (!originAllowed(req)) return forbidden("Cross-origin request refused.");
      if (req.headers["sec-fetch-site"] === "cross-site") return forbidden("Cross-site request refused.");
      const form = await readForm(req);
      // Either the per-process CSRF token from our own form, or a custom header
      // (which a cross-site "simple" request cannot set) for scripted clients.
      const tokenOk = safeEqual(form.get("csrf") ?? "", csrf);
      const headerOk = req.headers["x-cron-agents"] === "1";
      if (!tokenOk && !headerOk) return forbidden("Invalid or missing CSRF token. Reload the page and try again.");
      const result = scheduler.trigger(job.name, "web");
      res.writeHead(303, { location: `/runs/${result.runId}` });
      res.end();
      return;
    }
    if (method === "GET" && url.pathname === "/api/jobs") {
      return json(
        res,
        200,
        scheduler.jobs.map((j) => ({
          name: j.name,
          enabled: j.enabled,
          schedule: describeSchedule(j.schedule),
          nextRunAt: scheduler.nextRunAt(j.name)?.toISOString() ?? null,
          lastRun: store.lastRun(j.name) ?? null,
        })),
      );
    }
    if (method === "GET" && parts[0] === "api" && parts[1] === "runs" && parts.length === 3) {
      const run = store.getRun(Number(parts[2]));
      return run ? json(res, 200, { ...run, logs: store.getLogs(run.id) }) : json(res, 404, { error: "not found" });
    }
    return notFound(res);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (!res.headersSent) send(res, 500, page("Error", `<pre>${esc((err as Error).message)}</pre>`));
      else res.end();
    });
  });
  server.on("listening", () => {
    const addr = server.address();
    boundPort = typeof addr === "object" && addr ? addr.port : null;
  });
  return server;
}

/** Starts the server and resolves with the bound address. */
export function listen(server: Server, host: string, port: number): Promise<{ host: string; port: number }> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({ host, port: typeof addr === "object" && addr ? addr.port : port });
    });
  });
}
