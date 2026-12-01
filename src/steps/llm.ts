import { callLlm, computeCost } from "../llm/providers.js";
import { renderString } from "../template.js";
import type { LlmStep } from "../types.js";
import { StepError, type StepExecutor } from "./context.js";

/** Pull a JSON value out of model text, tolerating ```json fences and leading prose. */
export function parseJsonLoose(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = (fenced ? (fenced[1] as string) : text).trim();
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.search(/[[{]/);
    const end = Math.max(candidate.lastIndexOf("}"), candidate.lastIndexOf("]"));
    if (start >= 0 && end > start) return JSON.parse(candidate.slice(start, end + 1));
    throw new Error("no JSON found");
  }
}

export const runLlm: StepExecutor<LlmStep> = async (step, ctx) => {
  const providerName = ctx.config.llm.forceProvider ?? step.provider ?? ctx.config.llm.defaultProvider;
  const provider = ctx.config.llm.providers[providerName];
  if (!provider) throw new StepError(`unknown LLM provider "${providerName}" (configure it under llm.providers)`);
  const prompt = renderString(step.prompt, ctx.scope);
  const system = step.system === undefined ? undefined : renderString(step.system, ctx.scope);
  const mockResponse = step.mock?.response === undefined ? undefined : renderString(step.mock.response, ctx.scope);
  ctx.log("info", `llm via ${providerName}${step.model ? ` (${step.model})` : ""}, prompt ${prompt.length} chars`);

  const result = await callLlm(
    providerName,
    provider,
    {
      prompt,
      maxTokens: step.maxTokens,
      json: step.json,
      ...(step.model ? { model: step.model } : {}),
      ...(system !== undefined ? { system } : {}),
      ...(step.temperature !== undefined ? { temperature: step.temperature } : {}),
      ...(mockResponse !== undefined ? { mockResponse } : {}),
    },
    { fetch: ctx.fetch, env: ctx.env, signal: ctx.signal },
  );
  const costUsd =
    result.reportedCostUsd ?? computeCost(ctx.config.llm.pricing, providerName, result.model, result.inputTokens, result.outputTokens);
  ctx.addUsage({ inputTokens: result.inputTokens, outputTokens: result.outputTokens, costUsd });
  ctx.log(
    "info",
    `-> ${result.inputTokens} input / ${result.outputTokens} output tokens${costUsd === null ? "" : `, ~$${costUsd.toFixed(6)}`}`,
  );

  let json: unknown;
  if (step.json) {
    try {
      json = parseJsonLoose(result.text);
    } catch {
      throw new StepError(`model did not return valid JSON: ${result.text.slice(0, 200)}`);
    }
  }
  return {
    output: {
      text: result.text,
      ...(json !== undefined ? { json } : {}),
      provider: result.provider,
      model: result.model,
      usage: { inputTokens: result.inputTokens, outputTokens: result.outputTokens, costUsd },
    },
  };
};
