import { renderString, renderValue } from "../template.js";
import type { AppConfig, NotifyStep } from "../types.js";
import { StepError, type MailMessage, type StepContext, type StepExecutor } from "./context.js";
import { readBodyLimited, redactUrl } from "./http-util.js";

async function postJson(ctx: StepContext, url: string, method: string, body: unknown, headers: Record<string, string> = {}) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new StepError("notify: url is not a valid URL (is the env var set?)");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new StepError("notify: url must be http(s)");
  const res = await ctx.fetch(parsed.toString(), {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
    signal: ctx.signal,
  });
  const text = await readBodyLimited(res, 64 * 1024).catch(() => "");
  if (!res.ok) throw new StepError(`notify: ${redactUrl(url)} returned HTTP ${res.status}: ${text.slice(0, 200)}`);
  return res.status;
}

async function defaultSendMail(smtp: NonNullable<AppConfig["smtp"]>, env: NodeJS.ProcessEnv, msg: MailMessage): Promise<void> {
  let nodemailer: typeof import("nodemailer");
  try {
    nodemailer = (await import("nodemailer")) as typeof import("nodemailer");
  } catch {
    throw new StepError("notify: email needs the optional `nodemailer` package (npm install nodemailer)");
  }
  const pass = smtp.passwordEnv ? env[smtp.passwordEnv] : undefined;
  if (smtp.passwordEnv && !pass) throw new StepError(`notify: env var ${smtp.passwordEnv} (smtp password) is not set`);
  const createTransport = nodemailer.createTransport ?? (nodemailer as unknown as { default: typeof nodemailer }).default.createTransport;
  const transport = createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    ...(smtp.user ? { auth: { user: smtp.user, pass: pass ?? "" } } : {}),
  });
  await transport.sendMail({ from: msg.from, to: msg.to.join(", "), subject: msg.subject, text: msg.text });
}

export const runNotify: StepExecutor<NotifyStep> = async (step, ctx) => {
  const message = renderString(step.message, ctx.scope);
  const title = step.title === undefined ? undefined : renderString(step.title, ctx.scope);
  const full = title ? `${title}\n${message}` : message;
  const url = step.url === undefined ? "" : renderString(step.url, ctx.scope).trim();

  switch (step.channel) {
    case "stdout": {
      ctx.stdout(full);
      return { output: { channel: "stdout", delivered: true, message: full } };
    }
    case "slack": {
      // Slack incoming webhooks accept { text } (mrkdwn).
      const status = await postJson(ctx, url, "POST", { text: title ? `*${title}*\n${message}` : message });
      ctx.log("info", `slack webhook -> ${status}`);
      return { output: { channel: "slack", delivered: true, status, message: full } };
    }
    case "discord": {
      // Discord webhooks accept { content } up to 2000 characters.
      const content = (title ? `**${title}**\n${message}` : message).slice(0, 2000);
      const status = await postJson(ctx, url, "POST", { content });
      ctx.log("info", `discord webhook -> ${status}`);
      return { output: { channel: "discord", delivered: true, status, message: full } };
    }
    case "webhook": {
      const body = step.body === undefined ? { title: title ?? null, message, job: ctx.job.name } : renderValue(step.body, ctx.scope);
      const headers = Object.fromEntries(Object.entries(step.headers ?? {}).map(([k, v]) => [k, renderString(v, ctx.scope)]));
      const status = await postJson(ctx, url, step.method ?? "POST", body, headers);
      ctx.log("info", `webhook -> ${status}`);
      return { output: { channel: "webhook", delivered: true, status, message: full } };
    }
    case "email": {
      const to = (Array.isArray(step.to) ? step.to : [step.to ?? ""]).map((t) => renderString(t, ctx.scope).trim()).filter(Boolean);
      if (to.length === 0) throw new StepError("notify: email has no recipients");
      for (const addr of to) if (!/^[^\s@<>]+@[^\s@<>]+$/.test(addr)) throw new StepError(`notify: invalid email address ${JSON.stringify(addr)}`);
      const subject = step.subject ? renderString(step.subject, ctx.scope) : (title ?? `[cron-agents] ${ctx.job.name}`);
      const smtp = ctx.config.smtp;
      const msg: MailMessage = { from: smtp?.from ?? "cron-agents@localhost", to, subject: subject.replace(/[\r\n]+/g, " "), text: message };
      if (ctx.sendMail) await ctx.sendMail(msg);
      else {
        if (!smtp) throw new StepError("notify: email requires an `smtp` section in cron-agents.config.yaml");
        await defaultSendMail(smtp, ctx.env, msg);
      }
      ctx.log("info", `email sent to ${to.length} recipient(s)`);
      return { output: { channel: "email", delivered: true, to, subject, message } };
    }
  }
};
