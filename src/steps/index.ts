import type { Step } from "../types.js";
import { runCondition } from "./condition.js";
import type { StepExecutor } from "./context.js";
import { runExtract } from "./extract.js";
import { runHttp } from "./http.js";
import { runLlm } from "./llm.js";
import { runNotify } from "./notify.js";
import { runShell } from "./shell.js";

export const STEP_EXECUTORS: { [K in Step["type"]]: StepExecutor<Extract<Step, { type: K }>> } = {
  http: runHttp,
  llm: runLlm,
  extract: runExtract,
  condition: runCondition,
  notify: runNotify,
  shell: runShell,
};

export function executorFor(step: Step): StepExecutor {
  return STEP_EXECUTORS[step.type] as StepExecutor;
}

export type { StepContext, StepExecutor, StepOutcome, MailMessage } from "./context.js";
export { StepError } from "./context.js";
