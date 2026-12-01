#!/usr/bin/env node
import { existsSync, readFileSync, watch } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { ConfigError, loadConfig, loadJobFile, loadJobsDir } from "./config.js";
import { formatDuration } from "./duration.js";
import { runJob } from "./runner.js";
import { describeSchedule, nextRun } from "./schedule.js";
import { Scheduler } from "./scheduler.js";
import { RunStore } from "./store.js";
import type { AppConfig, JobDefinition, LogEntry, RunRecord } from "./types.js";
import { createWebServer, isLoopback, listen } from "./web/server.js";

const HELP = `cron-agents - self-hosted scheduler for small AI jobs

Usage:
  cron-agents start               Run the scheduler daemon (+ web UI on 127.0.0.1:8787)
  cron-agents run <job|file>      Run one job once, now, and print its logs
  cron-agents list                List jobs with their schedule and next run time
  cron-agents history <job>       Show recent runs of a job (--run <id> for one run's logs)
  cron-agents validate [files..]  Validate the config and job files (exit 1 on errors)

Options:
  -c, --config <file>   Config file (default: ./cron-agents.config.yaml if present)
  -j, --jobs <dir>      Jobs directory (default: ./jobs)
      --db <file>       SQLite history file (default: ./.cron-agents/history.db)
      --mock-llm        Force every llm step to use the offline mock provider
      --no-web          (start) do not start the web UI
      --host <host>     (start) web UI bind address (default 127.0.0.1)
      --port <port>     (start) web UI port (default 8787)
  -n, --limit <n>       (history) number of runs to show (default 20)
      --run <id>        (history) show one run with its logs and outputs
      --json            Machine-readable output (run, list, history)
  -q, --quiet           (run) only print the final status line
  -h, --help            Show this help
  -v, --version         Show version

Environment:
  CRON_AGENTS_LLM_PROVIDER   Force a provider for all llm steps (e.g. "mock")
  OPENAI_API_KEY / ANTHROPIC_API_KEY   Keys for the built-in providers
`;

function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    return pkg.version;
  } catch {
    return "unknown";
  }
}

const colors = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: number, s: string) => (colors ? `\u001b[${code}m${s}\u001b[0m` : s);
const statusColor = (s: string) =>
  s === "success" ? c(32, s) : s === "halted" ? c(90, s) : ["failed", "timeout"].includes(s) ? c(31, s) : c(33, s);

function printLog(e: LogEntry & { attempt?: number }): void {
  const ts = new Date(e.ts).toISOString().slice(11, 23);
  const lvl = e.level === "error" ? c(31, "ERROR") : e.level === "warn" ? c(33, "WARN ") : c(90, e.level.toUpperCase().padEnd(5));
  process.stderr.write(`${c(90, ts)} ${lvl} ${e.step ? c(36, `[${e.step}] `) : ""}${e.message}\n`);
}

function summary(r: RunRecord): string {
  const parts = [`run #${r.id}`, statusColor(r.status), formatDuration(r.durationMs)];
  if (r.attempts > 1) parts.push(`${r.attempts} attempts`);
  if (r.inputTokens || r.outputTokens) parts.push(`${r.inputTokens}/${r.outputTokens} tokens`);
  if (r.costUsd !== null) parts.push(`$${r.costUsd.toFixed(6)}`);
  if (r.error) parts.push(r.error);
  return parts.join("  ");
}

function loadAll(config: AppConfig) {
  return loadJobsDir(config.jobsDir, config.timezone);
}

function findJob(config: AppConfig, ref: string): JobDefinition {
  if (/\.ya?ml$/i.test(ref) && existsSync(ref)) return loadJobFile(resolve(ref), config.timezone);
  const { jobs, errors } = loadAll(config);
  const job = jobs.find((j) => j.name === ref);
  if (job) return job;
  const broken = errors.find((e) => e.file.match(new RegExp(`[/\\\\]${ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.ya?ml$`)));
  if (broken) throw new ConfigError(broken.error);
  throw new Error(`job "${ref}" not found in ${config.jobsDir} (available: ${jobs.map((j) => j.name).join(", ") || "none"})`);
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string", short: "c" },
      jobs: { type: "string", short: "j" },
      db: { type: "string" },
      "mock-llm": { type: "boolean" },
      "no-web": { type: "boolean" },
      host: { type: "string" },
      port: { type: "string" },
      limit: { type: "string", short: "n" },
      run: { type: "string" },
      json: { type: "boolean" },
      quiet: { type: "boolean", short: "q" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  if (values.version) {
    console.log(version());
    return 0;
  }
  const [cmd, ...args] = positionals;
  if (values.help || !cmd) {
    console.log(HELP);
    return cmd || values.help ? 0 : 1;
  }

  const config = loadConfig({
    ...(values.config ? { configPath: values.config } : {}),
    overrides: {
      ...(values.jobs ? { jobsDir: values.jobs } : {}),
      ...(values.db ? { dbPath: values.db } : {}),
      ...(values["mock-llm"] ? { forceProvider: "mock" } : {}),
    },
  });

  switch (cmd) {
    case "validate": {
      let failed = 0;
      const files = args.length ? args.map((f) => resolve(f)) : undefined;
      if (files) {
        for (const f of files) {
          try {
            const j = loadJobFile(f, config.timezone);
            console.log(`${c(32, "ok")}    ${f} (${j.name}: ${describeSchedule(j.schedule)}, ${j.steps.length} steps)`);
          } catch (e) {
            failed++;
            console.log(`${c(31, "error")} ${(e as Error).message}`);
          }
        }
      } else {
        const { jobs, errors } = loadAll(config);
        for (const j of jobs) console.log(`${c(32, "ok")}    ${j.file} (${j.name}: ${describeSchedule(j.schedule)}, ${j.steps.length} steps)`);
        for (const e of errors) console.log(`${c(31, "error")} ${e.error}`);
        failed = errors.length;
        if (jobs.length + errors.length === 0) console.log(`no job files found in ${config.jobsDir}`);
      }
      if (config.shell.enabled) console.log(c(33, `warning: shell steps are enabled (allow: ${config.shell.allow.join(", ") || "nothing"})`));
      return failed ? 1 : 0;
    }

    case "list": {
      const { jobs, errors } = loadAll(config);
      const store = existsSync(config.dbPath) ? new RunStore(config.dbPath) : undefined;
      const now = new Date();
      const rows = jobs.map((j) => {
        const next = j.enabled ? nextRun(j.schedule, now) : null;
        const last = store?.lastRun(j.name);
        return { name: j.name, enabled: j.enabled, schedule: describeSchedule(j.schedule), nextRunAt: next?.toISOString() ?? null, lastStatus: last?.status ?? null, lastRunAt: last ? new Date(last.startedAt).toISOString() : null };
      });
      store?.close();
      if (values.json) console.log(JSON.stringify({ jobs: rows, errors }, null, 2));
      else {
        if (rows.length === 0) console.log(`no jobs in ${config.jobsDir}`);
        for (const r of rows) {
          console.log(
            `${r.enabled ? c(1, r.name) : c(90, `${r.name} (disabled)`)}\n  schedule: ${r.schedule}\n  next:     ${r.nextRunAt ?? "-"}\n  last:     ${r.lastStatus ? `${statusColor(r.lastStatus)} at ${r.lastRunAt}` : "never"}`,
          );
        }
        for (const e of errors) console.log(c(31, `invalid: ${e.error}`));
      }
      return errors.length ? 1 : 0;
    }

    case "history": {
      const name = args[0];
      if (!name && !values.run) throw new Error("usage: cron-agents history <job> [--limit n] [--run id]");
      const store = new RunStore(config.dbPath);
      try {
        if (values.run) {
          const run = store.getRun(Number(values.run));
          if (!run) throw new Error(`run ${values.run} not found`);
          const logs = store.getLogs(run.id);
          if (values.json) console.log(JSON.stringify({ ...run, logs }, null, 2));
          else {
            console.log(`${run.job}  ${summary(run)}`);
            for (const l of logs) printLog(l);
            console.log(JSON.stringify(run.outputs, null, 2));
          }
          return 0;
        }
        const runs = store.listRuns({ job: name as string, limit: Number(values.limit ?? 20) });
        if (values.json) console.log(JSON.stringify(runs, null, 2));
        else if (runs.length === 0) console.log(`no runs recorded for "${name}"`);
        else for (const r of runs) console.log(`${new Date(r.startedAt).toISOString()}  ${r.trigger.padEnd(8)}  ${summary(r)}`);
        return 0;
      } finally {
        store.close();
      }
    }

    case "run": {
      const ref = args[0];
      if (!ref) throw new Error("usage: cron-agents run <job|file.yaml>");
      const job = findJob(config, ref);
      const store = new RunStore(config.dbPath);
      const controller = new AbortController();
      const onSig = () => controller.abort("interrupted (SIGINT)");
      process.once("SIGINT", onSig);
      try {
        const rec = await runJob(job, {
          config,
          store,
          ...(values.quiet || values.json ? {} : { onLog: printLog }),
        }, { trigger: "cli", signal: controller.signal });
        if (values.json) console.log(JSON.stringify({ ...rec, logs: store.getLogs(rec.id) }, null, 2));
        else console.error(summary(rec));
        return rec.status === "success" || rec.status === "halted" ? 0 : 1;
      } finally {
        process.off("SIGINT", onSig);
        store.close();
      }
    }

    case "start": {
      const { jobs, errors } = loadAll(config);
      for (const e of errors) console.error(c(31, `invalid job file, not scheduled: ${e.error}`));
      const store = new RunStore(config.dbPath);
      const scheduler = new Scheduler({
        jobs,
        config,
        store,
        onLog: (e) => {
          if (e.level !== "debug") printLog({ ...e, message: `${e.job}${e.runId ? `#${e.runId}` : ""}: ${e.message}` });
        },
      });
      scheduler.start();
      console.error(`cron-agents ${version()}: ${jobs.length} job(s) loaded from ${config.jobsDir}; history in ${config.dbPath}`);
      for (const j of jobs) console.error(`  ${j.name}: ${j.enabled ? `${describeSchedule(j.schedule)}, next ${scheduler.nextRunAt(j.name)?.toISOString() ?? "-"}` : "disabled"}`);
      if (config.llm.forceProvider) console.error(c(33, `all llm steps use provider "${config.llm.forceProvider}"`));

      let server: ReturnType<typeof createWebServer> | undefined;
      if (!values["no-web"]) {
        const host = values.host ?? config.web.host;
        const port = values.port ? Number(values.port) : config.web.port;
        if (!isLoopback(host) && !config.web.auth) console.error(c(33, `warning: web UI bound to ${host} without web.auth; anyone who can reach it can trigger jobs`));
        const loadErrors = errors;
        server = createWebServer({ scheduler, store, config, loadErrors });
        const addr = await listen(server, host, port);
        console.error(`web UI: http://${addr.host.includes(":") ? `[${addr.host}]` : addr.host}:${addr.port}/`);
      }

      let reloadTimer: NodeJS.Timeout | undefined;
      let watcher: ReturnType<typeof watch> | undefined;
      try {
        watcher = watch(config.jobsDir, () => {
          clearTimeout(reloadTimer);
          reloadTimer = setTimeout(() => {
            const next = loadAll(config);
            for (const e of next.errors) console.error(c(31, `reload: invalid job file kept out: ${e.error}`));
            scheduler.reload(next.jobs);
            console.error(`reloaded ${next.jobs.length} job(s)`);
          }, 300);
        });
      } catch {
        // jobs dir may not exist; nothing to watch
      }

      await new Promise<void>((resolveStop) => {
        const shutdown = (sig: string) => {
          console.error(`\n${sig}: stopping (cancelling running jobs)...`);
          watcher?.close();
          clearTimeout(reloadTimer);
          server?.close();
          void scheduler.stop().then(() => {
            store.close();
            resolveStop();
          });
        };
        process.once("SIGINT", () => shutdown("SIGINT"));
        process.once("SIGTERM", () => shutdown("SIGTERM"));
      });
      return 0;
    }

    default:
      console.error(`unknown command "${cmd}"\n`);
      console.log(HELP);
      return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(c(31, `error: ${(err as Error).message}`));
    process.exitCode = err instanceof ConfigError ? 2 : 1;
  },
);
