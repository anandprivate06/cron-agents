import type { AppConfig, FetchLike, JobDefinition, LogEntry, Step } from "../types.js";

export interface StepContext {
  job: JobDefinition;
  config: AppConfig;
  /** Template/expression scope: { steps, vars, env, job, run, last }. */
  scope: Record<string, unknown>;
  fetch: FetchLike;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  log: (level: LogEntry["level"], message: string) => void;
  addUsage: (u: { inputTokens: number; outputTokens: number; costUsd: number | null }) => void;
  /** Where `notify` with channel stdout writes. */
  stdout: (text: string) => void;
  /** Override email delivery (tests). Defaults to nodemailer + `smtp` config. */
  sendMail?: (msg: MailMessage) => Promise<void>;
}

export interface MailMessage {
  from: string;
  to: string[];
  subject: string;
  text: string;
}

export interface StepOutcome {
  output: unknown;
  /** Stop the pipeline successfully (condition was false). */
  halt?: boolean;
}

export type StepExecutor<S extends Step = Step> = (step: S, ctx: StepContext) => Promise<StepOutcome>;

export class StepError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StepError";
  }
}
