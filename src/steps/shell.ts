import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { renderString } from "../template.js";
import type { ShellStep } from "../types.js";
import { StepError, type StepExecutor } from "./context.js";

/**
 * Runs an allowlisted executable WITHOUT a shell (execFile), so templated
 * args cannot inject shell syntax. Still risky: an allowlisted program can do
 * anything its arguments let it do. Disabled unless `shell.enabled: true`.
 */
export function isCommandAllowed(command: string, allow: string[]): boolean {
  // Exact match only: "df" allows `df` resolved via PATH, "/usr/bin/df" allows only that path.
  return allow.includes(command);
}

export const runShell: StepExecutor<ShellStep> = async (step, ctx) => {
  const shell = ctx.config.shell;
  if (!shell.enabled) {
    throw new StepError("shell steps are disabled. Set `shell.enabled: true` and list commands in `shell.allow` in cron-agents.config.yaml (see SECURITY.md)");
  }
  if (!isCommandAllowed(step.command, shell.allow)) {
    throw new StepError(`command "${step.command}" is not in shell.allow`);
  }
  const args = step.args.map((a) => renderString(a, ctx.scope));
  const cwd = step.cwd ? resolve(ctx.config.baseDir, step.cwd) : ctx.config.baseDir;
  if (!existsSync(cwd)) throw new StepError(`shell: working directory does not exist: ${cwd}`);
  ctx.log("info", `exec ${step.command} (${args.length} args)`);
  const started = Date.now();
  return await new Promise((resolvePromise, reject) => {
    execFile(
      step.command,
      args,
      {
        cwd,
        signal: ctx.signal,
        maxBuffer: step.maxOutputBytes,
        shell: false,
        windowsHide: true,
        // Minimal environment: do not leak API keys to child processes by default.
        env: { PATH: ctx.env.PATH ?? "/usr/bin:/bin", HOME: ctx.env.HOME ?? "", LANG: ctx.env.LANG ?? "C.UTF-8" },
      },
      (err, stdout, stderr) => {
        const exitCode = err ? (typeof (err as NodeJS.ErrnoException).code === "number" ? Number((err as NodeJS.ErrnoException).code) : 1) : 0;
        if (err && (err as NodeJS.ErrnoException).name === "AbortError") return reject(err);
        if (err && exitCode !== 0 && typeof (err as NodeJS.ErrnoException).code === "string") {
          return reject(new StepError(`shell: ${(err as Error).message}`));
        }
        ctx.log(exitCode === 0 ? "info" : "warn", `exit ${exitCode} after ${Date.now() - started}ms`);
        if (exitCode !== 0) return reject(new StepError(`command exited with code ${exitCode}: ${String(stderr).slice(0, 300)}`));
        resolvePromise({ output: { stdout: String(stdout), stderr: String(stderr), exitCode } });
      },
    );
  });
};
