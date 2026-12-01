export type ConcurrencyPolicy = "skip" | "queue" | "replace";
export type BackoffKind = "fixed" | "exponential";

export type Schedule =
  | { kind: "cron"; cron: string; timezone: string }
  | { kind: "interval"; everyMs: number; every: string }
  | { kind: "manual" };

export interface RetryPolicy {
  /** Additional attempts after the first one. 0 = no retries. */
  retries: number;
  backoff: BackoffKind;
  delayMs: number;
  maxDelayMs: number;
}

export interface StepBase {
  id: string;
  type: string;
  name?: string;
  timeoutMs?: number;
  continueOnError?: boolean;
}

export interface HttpStep extends StepBase {
  type: "http";
  url: string;
  method: string;
  headers?: Record<string, string>;
  query?: Record<string, unknown>;
  body?: unknown;
  failOnStatus: boolean;
  maxBytes: number;
}

export interface LlmStep extends StepBase {
  type: "llm";
  provider?: string;
  model?: string;
  system?: string;
  prompt: string;
  maxTokens: number;
  temperature?: number;
  json: boolean;
  mock?: { response?: string };
}

export interface ExtractStep extends StepBase {
  type: "extract";
  from: string;
  jsonpath?: string;
  selector?: string;
  attr?: string;
  regex?: string;
  group: number;
  all: boolean;
  format: "html" | "xml";
  required: boolean;
}

export interface ConditionStep extends StepBase {
  type: "condition";
  if: string;
  onFalse: "stop" | "fail";
  message?: string;
}

export type NotifyChannel = "stdout" | "slack" | "discord" | "webhook" | "email";

export interface NotifyStep extends StepBase {
  type: "notify";
  channel: NotifyChannel;
  message: string;
  title?: string;
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  to?: string | string[];
  subject?: string;
}

export interface ShellStep extends StepBase {
  type: "shell";
  command: string;
  args: string[];
  cwd?: string;
  maxOutputBytes: number;
}

export type Step = HttpStep | LlmStep | ExtractStep | ConditionStep | NotifyStep | ShellStep;

export interface JobDefinition {
  name: string;
  description?: string;
  file?: string;
  enabled: boolean;
  schedule: Schedule;
  timeoutMs: number;
  retry: RetryPolicy;
  concurrency: ConcurrencyPolicy;
  /** Max queued runs when concurrency is "queue". */
  maxQueue: number;
  vars: Record<string, unknown>;
  steps: Step[];
}

export interface ProviderConfig {
  type: "openai" | "anthropic" | "mock";
  baseUrl?: string;
  /** Name of the env var holding the API key. null = no key (e.g. a local server). */
  apiKeyEnv?: string | null;
  defaultModel?: string;
  headers?: Record<string, string>;
}

export interface PriceEntry {
  provider?: string;
  model: string;
  inputPerMTok: number;
  outputPerMTok: number;
  currency: string;
  source: string;
  as_of: string;
}

export interface AppConfig {
  baseDir: string;
  jobsDir: string;
  dataDir: string;
  dbPath: string;
  timezone: string;
  llm: {
    defaultProvider: string;
    /** If set, every llm step uses this provider (e.g. "mock" for dry runs). */
    forceProvider?: string;
    providers: Record<string, ProviderConfig>;
    pricing: PriceEntry[];
  };
  web: {
    host: string;
    port: number;
    auth?: { username: string; passwordEnv: string };
    /** Extra Host header values accepted (e.g. "cron.example.internal" behind a reverse proxy). */
    allowedHosts: string[];
  };
  shell: { enabled: boolean; allow: string[] };
  smtp?: {
    host: string;
    port: number;
    secure: boolean;
    user?: string;
    passwordEnv?: string;
    from: string;
  };
  history: { keep: number };
  /** Cap for each step output persisted to SQLite, in bytes. */
  maxStoredOutputBytes: number;
}

export type RunStatus = "queued" | "running" | "success" | "halted" | "failed" | "timeout" | "cancelled" | "skipped";
export type RunTrigger = "schedule" | "manual" | "cli" | "web";

export interface LogEntry {
  ts: number;
  level: "debug" | "info" | "warn" | "error";
  step?: string;
  message: string;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

export interface StepResult {
  id: string;
  type: string;
  status: "success" | "failed" | "skipped" | "halted";
  durationMs: number;
  output?: unknown;
  error?: string;
}

export interface RunRecord {
  id: number;
  job: string;
  status: RunStatus;
  trigger: RunTrigger;
  attempts: number;
  scheduledAt: number | null;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  error: string | null;
  steps: StepResult[];
  outputs: Record<string, unknown>;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;
