import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { parseDuration } from "./duration.js";
import { parseExpression } from "./expression.js";
import { assertTimezone, parseSchedule } from "./schedule.js";
import type {
  AppConfig,
  ConcurrencyPolicy,
  JobDefinition,
  NotifyChannel,
  PriceEntry,
  ProviderConfig,
  RetryPolicy,
  Step,
} from "./types.js";

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly issues: string[] = [],
  ) {
    super(issues.length ? `${message}\n  - ${issues.join("\n  - ")}` : message);
    this.name = "ConfigError";
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export const CONFIG_FILENAMES = ["cron-agents.config.yaml", "cron-agents.config.yml"];
const JOB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const STEP_ID_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const DEFAULT_PROVIDERS: Record<string, ProviderConfig> = {
  mock: { type: "mock" },
  openai: { type: "openai", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY" },
  anthropic: { type: "anthropic", baseUrl: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY" },
};

export interface LoadConfigOptions {
  /** Explicit config path. */
  configPath?: string;
  /** Directory to search for a config file and resolve relative paths against. */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  overrides?: Partial<Pick<AppConfig, "jobsDir" | "dbPath">> & { forceProvider?: string };
}

/** Loads `cron-agents.config.yaml` (optional) and applies defaults + env overrides. */
export function loadConfig(opts: LoadConfigOptions = {}): AppConfig {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const env = opts.env ?? process.env;
  let file: string | undefined = opts.configPath ? resolve(cwd, opts.configPath) : undefined;
  if (!file) file = CONFIG_FILENAMES.map((f) => join(cwd, f)).find((f) => existsSync(f));
  let raw: Obj = {};
  if (file) {
    if (!existsSync(file)) throw new ConfigError(`config file not found: ${file}`);
    const parsed = parseYaml(readFileSync(file, "utf8")) as unknown;
    if (parsed !== null && parsed !== undefined && !isObj(parsed)) throw new ConfigError(`${file}: top level must be a mapping`);
    raw = (parsed as Obj | null) ?? {};
  }
  return buildConfig(raw, file ? resolve(file, "..") : cwd, env, opts.overrides);
}

export function buildConfig(raw: Obj, baseDir: string, env: NodeJS.ProcessEnv = process.env, overrides: LoadConfigOptions["overrides"] = {}): AppConfig {
  const issues: string[] = [];
  const rel = (p: string) => (isAbsolute(p) ? p : resolve(baseDir, p));

  const timezone = typeof raw.timezone === "string" ? raw.timezone : "UTC";
  try {
    assertTimezone(timezone);
  } catch (e) {
    issues.push(`timezone: ${(e as Error).message}`);
  }

  const llmRaw = isObj(raw.llm) ? raw.llm : {};
  const providers: Record<string, ProviderConfig> = { ...DEFAULT_PROVIDERS };
  if (isObj(llmRaw.providers)) {
    for (const [name, p] of Object.entries(llmRaw.providers)) {
      if (!isObj(p)) {
        issues.push(`llm.providers.${name}: must be a mapping`);
        continue;
      }
      const type = p.type ?? (name in DEFAULT_PROVIDERS ? DEFAULT_PROVIDERS[name]?.type : undefined);
      if (type !== "openai" && type !== "anthropic" && type !== "mock") {
        issues.push(`llm.providers.${name}.type: must be "openai", "anthropic" or "mock"`);
        continue;
      }
      providers[name] = {
        ...(DEFAULT_PROVIDERS[name] ?? {}),
        type,
        ...(typeof p.baseUrl === "string" ? { baseUrl: p.baseUrl.replace(/\/+$/, "") } : {}),
        ...(p.apiKeyEnv === null || typeof p.apiKeyEnv === "string" ? { apiKeyEnv: p.apiKeyEnv as string | null } : {}),
        ...(typeof p.defaultModel === "string" ? { defaultModel: p.defaultModel } : {}),
        ...(isObj(p.headers) ? { headers: Object.fromEntries(Object.entries(p.headers).map(([k, v]) => [k, String(v)])) } : {}),
      };
    }
  }
  const pricing: PriceEntry[] = [];
  if (Array.isArray(llmRaw.pricing)) {
    llmRaw.pricing.forEach((p: unknown, i: number) => {
      if (!isObj(p) || typeof p.model !== "string") return issues.push(`llm.pricing[${i}]: needs model`);
      const inp = Number(p.inputPerMTok);
      const out = Number(p.outputPerMTok);
      if (!Number.isFinite(inp) || !Number.isFinite(out)) return issues.push(`llm.pricing[${i}]: inputPerMTok and outputPerMTok must be numbers`);
      if (typeof p.source !== "string" || p.as_of === undefined) return issues.push(`llm.pricing[${i}]: \`source\` and \`as_of\` are required so stale prices are visible`);
      pricing.push({
        model: p.model,
        ...(typeof p.provider === "string" ? { provider: p.provider } : {}),
        inputPerMTok: inp,
        outputPerMTok: out,
        currency: typeof p.currency === "string" ? p.currency : "USD",
        source: p.source,
        as_of: String(p.as_of),
      });
    });
  }
  const forceProvider = overrides?.forceProvider ?? env.CRON_AGENTS_LLM_PROVIDER ?? (typeof llmRaw.forceProvider === "string" ? llmRaw.forceProvider : undefined);
  const defaultProvider = typeof llmRaw.defaultProvider === "string" ? llmRaw.defaultProvider : "mock";
  for (const p of [defaultProvider, forceProvider]) if (p && !providers[p]) issues.push(`llm: unknown provider "${p}"`);

  const webRaw = isObj(raw.web) ? raw.web : {};
  let auth: AppConfig["web"]["auth"];
  if (isObj(webRaw.auth)) {
    if (typeof webRaw.auth.username !== "string" || typeof webRaw.auth.passwordEnv !== "string") {
      issues.push("web.auth: needs `username` and `passwordEnv` (the name of an env var holding the password)");
    } else auth = { username: webRaw.auth.username, passwordEnv: webRaw.auth.passwordEnv };
  }
  const allowedHosts: string[] = [];
  if (webRaw.allowedHosts !== undefined) {
    if (!Array.isArray(webRaw.allowedHosts)) issues.push("web.allowedHosts: must be a list of host names");
    else allowedHosts.push(...webRaw.allowedHosts.map((h) => String(h).toLowerCase()));
  }
  const port = webRaw.port === undefined ? 8787 : Number(webRaw.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) issues.push("web.port: must be an integer 0-65535");

  const shellRaw = isObj(raw.shell) ? raw.shell : {};
  const shell = {
    enabled: shellRaw.enabled === true,
    allow: Array.isArray(shellRaw.allow) ? shellRaw.allow.map(String) : [],
  };

  let smtp: AppConfig["smtp"];
  if (isObj(raw.smtp)) {
    const s = raw.smtp;
    if (typeof s.host !== "string" || typeof s.from !== "string") issues.push("smtp: needs `host` and `from`");
    else
      smtp = {
        host: s.host,
        port: s.port === undefined ? 587 : Number(s.port),
        secure: s.secure === true,
        from: s.from,
        ...(typeof s.user === "string" ? { user: s.user } : {}),
        ...(typeof s.passwordEnv === "string" ? { passwordEnv: s.passwordEnv } : {}),
      };
  }

  const historyRaw = isObj(raw.history) ? raw.history : {};
  const keep = historyRaw.keep === undefined ? 200 : Number(historyRaw.keep);
  if (!Number.isInteger(keep) || keep < 1) issues.push("history.keep: must be a positive integer");

  if (issues.length) throw new ConfigError("invalid cron-agents config", issues);

  const dataDir = rel(typeof raw.dataDir === "string" ? raw.dataDir : ".cron-agents");
  return {
    baseDir,
    jobsDir: overrides?.jobsDir ? resolve(overrides.jobsDir) : rel(typeof raw.jobsDir === "string" ? raw.jobsDir : "jobs"),
    dataDir,
    dbPath: overrides?.dbPath ? resolve(overrides.dbPath) : typeof raw.dbPath === "string" ? rel(raw.dbPath) : join(dataDir, "history.db"),
    timezone,
    llm: { defaultProvider, ...(forceProvider ? { forceProvider } : {}), providers, pricing },
    web: { host: typeof webRaw.host === "string" ? webRaw.host : "127.0.0.1", port, allowedHosts, ...(auth ? { auth } : {}) },
    shell,
    ...(smtp ? { smtp } : {}),
    history: { keep },
    maxStoredOutputBytes: 256 * 1024,
  };
}

/** Default config useful for tests and library use. */
export function defaultConfig(baseDir = process.cwd(), overrides: Partial<AppConfig> = {}): AppConfig {
  return { ...buildConfig({}, baseDir, {}), ...overrides };
}

// ---------------------------------------------------------------------------
// Job parsing
// ---------------------------------------------------------------------------

function str(o: Obj, key: string, issues: string[], where: string, required = false): string | undefined {
  const v = o[key];
  if (v === undefined || v === null) {
    if (required) issues.push(`${where}.${key}: required`);
    return undefined;
  }
  if (typeof v !== "string" && typeof v !== "number") {
    issues.push(`${where}.${key}: must be a string`);
    return undefined;
  }
  return String(v);
}

function checkExpr(src: string | undefined, where: string, issues: string[]): void {
  if (src === undefined) return;
  try {
    parseExpression(src);
  } catch (e) {
    issues.push(`${where}: ${(e as Error).message}`);
  }
}

/** Validate `{{ }}` placeholders inside any string value. */
function checkTemplates(v: unknown, where: string, issues: string[]): void {
  if (typeof v === "string") {
    for (const m of v.matchAll(/\{\{([\s\S]+?)\}\}/g)) checkExpr((m[1] as string).trim(), where, issues);
  } else if (Array.isArray(v)) v.forEach((x, i) => checkTemplates(x, `${where}[${i}]`, issues));
  else if (isObj(v)) for (const [k, x] of Object.entries(v)) checkTemplates(x, `${where}.${k}`, issues);
}

function stringMap(v: unknown, where: string, issues: string[]): Record<string, string> | undefined {
  if (v === undefined) return undefined;
  if (!isObj(v)) {
    issues.push(`${where}: must be a mapping`);
    return undefined;
  }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)]));
}

const STEP_KEYS: Record<string, string[]> = {
  common: ["id", "type", "name", "timeout", "continueOnError"],
  http: ["url", "method", "headers", "query", "body", "failOnStatus", "maxBytes"],
  llm: ["provider", "model", "system", "prompt", "maxTokens", "temperature", "json", "mock"],
  extract: ["from", "jsonpath", "selector", "attr", "regex", "group", "all", "format", "required"],
  condition: ["if", "onFalse", "message"],
  notify: ["channel", "message", "title", "url", "method", "headers", "body", "to", "subject"],
  shell: ["command", "args", "cwd", "maxOutputBytes"],
};

function parseStep(raw: unknown, index: number, issues: string[], seen: Set<string>): Step | undefined {
  const where = `steps[${index}]`;
  if (!isObj(raw)) {
    issues.push(`${where}: must be a mapping`);
    return undefined;
  }
  const type = raw.type;
  if (typeof type !== "string" || !(type in STEP_KEYS) || type === "common") {
    issues.push(`${where}.type: must be one of http, llm, extract, condition, notify, shell`);
    return undefined;
  }
  const id = raw.id === undefined ? `${type}${index + 1}` : String(raw.id);
  const w = `${where}(${id})`;
  if (!STEP_ID_RE.test(id)) issues.push(`${w}.id: must match ${STEP_ID_RE} (letters, digits, underscore) so it can be referenced as steps.${id}`);
  if (seen.has(id)) issues.push(`${w}.id: duplicate step id`);
  seen.add(id);
  const allowed = new Set([...(STEP_KEYS.common as string[]), ...(STEP_KEYS[type] as string[])]);
  for (const k of Object.keys(raw)) if (!allowed.has(k)) issues.push(`${w}: unknown key "${k}" for ${type} step`);

  const base: { id: string; name?: string; timeoutMs?: number; continueOnError?: boolean } = { id };
  if (typeof raw.name === "string") base.name = raw.name;
  if (raw.timeout !== undefined) {
    try {
      base.timeoutMs = parseDuration(raw.timeout as string, `${w}.timeout`);
    } catch (e) {
      issues.push((e as Error).message);
    }
  }
  if (raw.continueOnError === true) base.continueOnError = true;

  // Validate every template placeholder up front so typos fail `validate`, not the 3 a.m. run.
  for (const [k, v] of Object.entries(raw)) if (!["if", "id", "type"].includes(k)) checkTemplates(v, `${w}.${k}`, issues);

  switch (type) {
    case "http": {
      const url = str(raw, "url", issues, w, true) ?? "";
      const method = (str(raw, "method", issues, w) ?? "GET").toUpperCase();
      if (!["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(method)) issues.push(`${w}.method: unsupported method ${method}`);
      const headers = stringMap(raw.headers, `${w}.headers`, issues);
      const query = raw.query === undefined ? undefined : isObj(raw.query) ? raw.query : (issues.push(`${w}.query: must be a mapping`), undefined);
      let maxBytes = 5 * 1024 * 1024;
      if (raw.maxBytes !== undefined) maxBytes = Number(raw.maxBytes);
      return {
        ...base,
        type,
        url,
        method,
        failOnStatus: raw.failOnStatus !== false,
        maxBytes,
        ...(headers ? { headers } : {}),
        ...(query ? { query } : {}),
        ...(raw.body !== undefined ? { body: raw.body } : {}),
      };
    }
    case "llm": {
      const prompt = str(raw, "prompt", issues, w, true) ?? "";
      const maxTokens = raw.maxTokens === undefined ? 1024 : Number(raw.maxTokens);
      if (!Number.isInteger(maxTokens) || maxTokens < 1) issues.push(`${w}.maxTokens: must be a positive integer`);
      const mock = raw.mock === undefined ? undefined : isObj(raw.mock) ? { ...(raw.mock.response !== undefined ? { response: String(raw.mock.response) } : {}) } : undefined;
      if (raw.mock !== undefined && !isObj(raw.mock)) issues.push(`${w}.mock: must be a mapping like { response: "..." }`);
      const temperature = raw.temperature === undefined ? undefined : Number(raw.temperature);
      if (temperature !== undefined && !Number.isFinite(temperature)) issues.push(`${w}.temperature: must be a number`);
      const provider = str(raw, "provider", issues, w);
      const model = str(raw, "model", issues, w);
      const system = str(raw, "system", issues, w);
      return {
        ...base,
        type,
        prompt,
        maxTokens,
        json: raw.json === true,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(system ? { system } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
        ...(mock ? { mock } : {}),
      };
    }
    case "extract": {
      const from = str(raw, "from", issues, w, true) ?? "";
      checkExpr(from, `${w}.from`, issues);
      const jsonpath = str(raw, "jsonpath", issues, w);
      const selector = str(raw, "selector", issues, w);
      const regex = str(raw, "regex", issues, w);
      const modes = [jsonpath, selector, regex].filter((x) => x !== undefined).length;
      if (modes !== 1) issues.push(`${w}: set exactly one of jsonpath, selector or regex`);
      if (regex !== undefined) {
        try {
          new RegExp(regex);
        } catch (e) {
          issues.push(`${w}.regex: ${(e as Error).message}`);
        }
      }
      const format = raw.format === undefined ? "html" : raw.format;
      if (format !== "html" && format !== "xml") issues.push(`${w}.format: must be "html" or "xml"`);
      const attr = str(raw, "attr", issues, w);
      return {
        ...base,
        type,
        from,
        group: raw.group === undefined ? (regex !== undefined && /\((?!\?)/.test(regex) ? 1 : 0) : Number(raw.group),
        all: raw.all === true,
        format: format === "xml" ? "xml" : "html",
        required: raw.required === true,
        ...(jsonpath !== undefined ? { jsonpath } : {}),
        ...(selector !== undefined ? { selector } : {}),
        ...(regex !== undefined ? { regex } : {}),
        ...(attr !== undefined ? { attr } : {}),
      };
    }
    case "condition": {
      const expr = str(raw, "if", issues, w, true) ?? "false";
      checkExpr(expr, `${w}.if`, issues);
      const onFalse = raw.onFalse === undefined ? "stop" : raw.onFalse;
      if (onFalse !== "stop" && onFalse !== "fail") issues.push(`${w}.onFalse: must be "stop" or "fail"`);
      const message = str(raw, "message", issues, w);
      return { ...base, type, if: expr, onFalse: onFalse === "fail" ? "fail" : "stop", ...(message ? { message } : {}) };
    }
    case "notify": {
      const channel = (raw.channel ?? "stdout") as NotifyChannel;
      if (!["stdout", "slack", "discord", "webhook", "email"].includes(channel)) issues.push(`${w}.channel: must be stdout, slack, discord, webhook or email`);
      const message = str(raw, "message", issues, w) ?? "";
      if (channel !== "webhook" && !message) issues.push(`${w}.message: required`);
      if (["slack", "discord", "webhook"].includes(channel) && raw.url === undefined) issues.push(`${w}.url: required for ${channel} (tip: url: "{{ env.SLACK_WEBHOOK_URL }}")`);
      if (channel === "email" && raw.to === undefined) issues.push(`${w}.to: required for email`);
      const headers = stringMap(raw.headers, `${w}.headers`, issues);
      const to = raw.to === undefined ? undefined : Array.isArray(raw.to) ? raw.to.map(String) : String(raw.to);
      const title = str(raw, "title", issues, w);
      const url = str(raw, "url", issues, w);
      const method = str(raw, "method", issues, w);
      const subject = str(raw, "subject", issues, w);
      return {
        ...base,
        type,
        channel,
        message,
        ...(title ? { title } : {}),
        ...(url ? { url } : {}),
        ...(method ? { method: method.toUpperCase() } : {}),
        ...(headers ? { headers } : {}),
        ...(raw.body !== undefined ? { body: raw.body } : {}),
        ...(to ? { to } : {}),
        ...(subject ? { subject } : {}),
      };
    }
    case "shell": {
      const command = str(raw, "command", issues, w, true) ?? "";
      if (/\{\{/.test(command)) issues.push(`${w}.command: must be a literal (templates are only allowed in args)`);
      if (raw.args !== undefined && !Array.isArray(raw.args)) issues.push(`${w}.args: must be a list`);
      const cwd = str(raw, "cwd", issues, w);
      return {
        ...base,
        type,
        command,
        args: Array.isArray(raw.args) ? raw.args.map(String) : [],
        maxOutputBytes: raw.maxOutputBytes === undefined ? 1024 * 1024 : Number(raw.maxOutputBytes),
        ...(cwd ? { cwd } : {}),
      };
    }
  }
  return undefined;
}

function parseRetry(raw: unknown, issues: string[]): RetryPolicy {
  const def: RetryPolicy = { retries: 0, backoff: "exponential", delayMs: 5000, maxDelayMs: 5 * 60_000 };
  if (raw === undefined || raw === null) return def;
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 0 || raw > 20) issues.push("retries: must be an integer 0-20");
    return { ...def, retries: raw };
  }
  if (!isObj(raw)) {
    issues.push("retries: must be a number or a mapping { attempts, backoff, delay, maxDelay }");
    return def;
  }
  const retries = raw.attempts === undefined ? 0 : Number(raw.attempts);
  if (!Number.isInteger(retries) || retries < 0 || retries > 20) issues.push("retries.attempts: must be an integer 0-20 (number of retries after the first attempt)");
  const backoff = raw.backoff === undefined ? "exponential" : raw.backoff;
  if (backoff !== "fixed" && backoff !== "exponential") issues.push('retries.backoff: must be "fixed" or "exponential"');
  const out = { ...def, retries, backoff: backoff === "fixed" ? "fixed" : "exponential" } as RetryPolicy;
  try {
    if (raw.delay !== undefined) out.delayMs = parseDuration(raw.delay as string, "retries.delay");
    if (raw.maxDelay !== undefined) out.maxDelayMs = parseDuration(raw.maxDelay as string, "retries.maxDelay");
  } catch (e) {
    issues.push((e as Error).message);
  }
  return out;
}

const JOB_KEYS = new Set(["name", "description", "enabled", "schedule", "timeout", "retries", "concurrency", "maxQueue", "vars", "steps"]);

/** Parses and validates a job document. Throws ConfigError listing every problem found. */
export function parseJob(raw: unknown, opts: { defaultName?: string; file?: string; timezone?: string } = {}): JobDefinition {
  const issues: string[] = [];
  const label = opts.file ?? opts.defaultName ?? "job";
  if (!isObj(raw)) throw new ConfigError(`${label}: job must be a YAML mapping`);
  for (const k of Object.keys(raw)) if (!JOB_KEYS.has(k)) issues.push(`unknown top-level key "${k}"`);

  const name = raw.name === undefined ? opts.defaultName : String(raw.name);
  if (!name) issues.push("name: required");
  else if (!JOB_NAME_RE.test(name)) issues.push(`name: "${name}" must match ${JOB_NAME_RE}`);

  let schedule: JobDefinition["schedule"] = { kind: "manual" };
  try {
    schedule = parseSchedule(raw.schedule, opts.timezone ?? "UTC");
  } catch (e) {
    issues.push((e as Error).message);
  }

  let timeoutMs = 5 * 60_000;
  try {
    if (raw.timeout !== undefined) timeoutMs = parseDuration(raw.timeout as string, "timeout");
    if (timeoutMs <= 0) issues.push("timeout: must be > 0");
  } catch (e) {
    issues.push((e as Error).message);
  }

  const concurrency = (raw.concurrency ?? "skip") as ConcurrencyPolicy;
  if (!["skip", "queue", "replace"].includes(concurrency)) issues.push('concurrency: must be "skip", "queue" or "replace"');
  const maxQueue = raw.maxQueue === undefined ? 10 : Number(raw.maxQueue);
  if (!Number.isInteger(maxQueue) || maxQueue < 1) issues.push("maxQueue: must be a positive integer");

  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") issues.push("enabled: must be true or false");
  if (raw.vars !== undefined && !isObj(raw.vars)) issues.push("vars: must be a mapping");

  const steps: Step[] = [];
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) issues.push("steps: must be a non-empty list");
  else {
    const seen = new Set<string>();
    raw.steps.forEach((s, i) => {
      const step = parseStep(s, i, issues, seen);
      if (step) steps.push(step);
    });
  }
  const retry = parseRetry(raw.retries, issues);

  if (issues.length) throw new ConfigError(`${label}: invalid job`, issues);
  return {
    name: name as string,
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    ...(opts.file ? { file: opts.file } : {}),
    enabled: raw.enabled !== false,
    schedule,
    timeoutMs,
    retry,
    concurrency,
    maxQueue,
    vars: isObj(raw.vars) ? raw.vars : {},
    steps,
  };
}

export function parseJobYaml(text: string, opts: { defaultName?: string; file?: string; timezone?: string } = {}): JobDefinition {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (e) {
    throw new ConfigError(`${opts.file ?? "job"}: YAML syntax error: ${(e as Error).message}`);
  }
  return parseJob(doc, opts);
}

export function loadJobFile(file: string, timezone = "UTC"): JobDefinition {
  const defaultName = basename(file, extname(file));
  return parseJobYaml(readFileSync(file, "utf8"), { defaultName, file, timezone });
}

export interface LoadJobsResult {
  jobs: JobDefinition[];
  errors: { file: string; error: string }[];
}

/** Loads every `*.yaml` / `*.yml` in a directory (non-recursive). Invalid files are reported, not thrown. */
export function loadJobsDir(dir: string, timezone = "UTC"): LoadJobsResult {
  const res: LoadJobsResult = { jobs: [], errors: [] };
  if (!existsSync(dir)) return res;
  const files = readdirSync(dir)
    .filter((f) => /\.ya?ml$/i.test(f))
    .sort();
  const names = new Map<string, string>();
  for (const f of files) {
    const file = join(dir, f);
    try {
      const job = loadJobFile(file, timezone);
      const dup = names.get(job.name);
      if (dup) throw new Error(`duplicate job name "${job.name}" (also in ${dup})`);
      names.set(job.name, file);
      res.jobs.push(job);
    } catch (e) {
      res.errors.push({ file, error: (e as Error).message });
    }
  }
  return res;
}
