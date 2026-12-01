import { renderString, renderValue } from "../template.js";
import { toText } from "../expression.js";
import type { HttpStep } from "../types.js";
import { StepError, type StepExecutor } from "./context.js";
import { headersToObject, readBodyLimited, redactUrl } from "./http-util.js";

export const runHttp: StepExecutor<HttpStep> = async (step, ctx) => {
  const rawUrl = renderString(step.url, ctx.scope).trim();
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new StepError(`invalid URL after templating: ${JSON.stringify(rawUrl.slice(0, 200))}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new StepError(`only http(s) URLs are allowed, got ${url.protocol}`);
  if (step.query) {
    const q = renderValue(step.query, ctx.scope) as Record<string, unknown>;
    for (const [k, v] of Object.entries(q)) if (v !== null && v !== undefined) url.searchParams.set(k, toText(v));
  }
  const headers: Record<string, string> = {
    "user-agent": "cron-agents/0.1 (+https://github.com/anandprivate06/cron-agents)",
  };
  for (const [k, v] of Object.entries(step.headers ?? {})) {
    const value = renderString(v, ctx.scope);
    // Headers that render to "" are dropped, so optional auth like
    // "{{ env.TOKEN ? 'Bearer ' + env.TOKEN : '' }}" works without a token.
    if (value !== "") headers[k.toLowerCase()] = value;
  }

  let body: string | undefined;
  if (step.body !== undefined && step.method !== "GET" && step.method !== "HEAD") {
    const rendered = renderValue(step.body, ctx.scope);
    if (typeof rendered === "string") body = rendered;
    else {
      body = JSON.stringify(rendered);
      headers["content-type"] ??= "application/json";
    }
  }

  ctx.log("info", `${step.method} ${redactUrl(url.toString())}`);
  const res = await ctx.fetch(url.toString(), {
    method: step.method,
    headers,
    signal: ctx.signal,
    redirect: "follow",
    ...(body !== undefined ? { body } : {}),
  });
  const text = step.method === "HEAD" ? "" : await readBodyLimited(res, step.maxBytes);
  const resHeaders = headersToObject(res.headers);
  let json: unknown;
  const ctype = resHeaders["content-type"] ?? "";
  if (/json/i.test(ctype) || /^\s*[[{]/.test(text)) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  ctx.log("info", `-> HTTP ${res.status} (${text.length} chars)`);
  if (step.failOnStatus && !res.ok) throw new StepError(`HTTP ${res.status} from ${redactUrl(url.toString())}: ${text.slice(0, 200)}`);
  return {
    output: {
      url: redactUrl(res.url || url.toString()),
      status: res.status,
      ok: res.ok,
      headers: resHeaders,
      body: text,
      ...(json !== undefined ? { json } : {}),
    },
  };
};
