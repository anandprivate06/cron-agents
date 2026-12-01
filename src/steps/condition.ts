import { evaluate } from "../expression.js";
import { renderString } from "../template.js";
import type { ConditionStep } from "../types.js";
import { StepError, type StepExecutor } from "./context.js";

export const runCondition: StepExecutor<ConditionStep> = async (step, ctx) => {
  const value = evaluate(step.if, ctx.scope);
  const result = Array.isArray(value) ? value.length > 0 : Boolean(value);
  ctx.log("info", `condition \`${step.if}\` -> ${result}`);
  if (!result) {
    const msg = step.message ? renderString(step.message, ctx.scope) : `condition is false: ${step.if}`;
    if (step.onFalse === "fail") throw new StepError(msg);
    ctx.log("info", `${msg}; stopping run (remaining steps skipped)`);
    return { output: { result }, halt: true };
  }
  return { output: { result } };
};
