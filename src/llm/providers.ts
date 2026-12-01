import type { FetchLike, PriceEntry, ProviderConfig } from "../types.js";

export interface LlmRequest {
  model?: string;
  system?: string;
  prompt: string;
  maxTokens: number;
  temperature?: number;
  /** Ask the model for a JSON object (OpenAI `response_format`; prompt hint for Anthropic). */
  json?: boolean;
  /** Fixed response used by the mock provider. */
  mockResponse?: string;
}

export interface LlmResult {
  text: string;
  model: string;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  /** Cost reported directly by the provider (some OpenAI-compatible gateways return `usage.cost`). */
  reportedCostUsd: number | null;
}

export interface LlmCallContext {
  fetch: FetchLike;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

const estimateTokens = (s: string) => Math.ceil(s.length / 4);

function apiKey(name: string, cfg: ProviderConfig, env: NodeJS.ProcessEnv): string | undefined {
  if (cfg.apiKeyEnv === null || cfg.apiKeyEnv === undefined) return undefined;
  const key = env[cfg.apiKeyEnv];
  if (!key) throw new LlmError(`provider "${name}": environment variable ${cfg.apiKeyEnv} is not set`);
  return key;
}

async function readError(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  // Keep the message short and never echo request headers (which carry keys).
  return text.slice(0, 500);
}

async function callOpenAi(name: string, cfg: ProviderConfig, req: LlmRequest, ctx: LlmCallContext): Promise<LlmResult> {
  const model = req.model ?? cfg.defaultModel;
  if (!model) throw new LlmError(`provider "${name}": no model set (set \`model\` on the step or \`defaultModel\` on the provider)`);
  const key = apiKey(name, cfg, ctx.env);
  const messages: { role: string; content: string }[] = [];
  if (req.system) messages.push({ role: "system", content: req.system });
  messages.push({ role: "user", content: req.prompt });
  const body: Record<string, unknown> = { model, messages, max_tokens: req.maxTokens };
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.json) body.response_format = { type: "json_object" };
  const res = await ctx.fetch(`${cfg.baseUrl ?? "https://api.openai.com/v1"}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(cfg.headers ?? {}),
    },
    body: JSON.stringify(body),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  if (!res.ok) throw new LlmError(`provider "${name}" returned HTTP ${res.status}: ${await readError(res)}`, res.status);
  const data = (await res.json()) as {
    model?: string;
    choices?: { message?: { content?: string | null } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
  };
  const text = data.choices?.[0]?.message?.content ?? "";
  return {
    text,
    model: data.model ?? model,
    provider: name,
    inputTokens: data.usage?.prompt_tokens ?? 0,
    outputTokens: data.usage?.completion_tokens ?? 0,
    reportedCostUsd: typeof data.usage?.cost === "number" ? data.usage.cost : null,
  };
}

async function callAnthropic(name: string, cfg: ProviderConfig, req: LlmRequest, ctx: LlmCallContext): Promise<LlmResult> {
  const model = req.model ?? cfg.defaultModel;
  if (!model) throw new LlmError(`provider "${name}": no model set (set \`model\` on the step or \`defaultModel\` on the provider)`);
  const key = apiKey(name, cfg, ctx.env);
  const system = req.json ? `${req.system ? `${req.system}\n\n` : ""}Respond with a single JSON object and nothing else.` : req.system;
  const body: Record<string, unknown> = {
    model,
    max_tokens: req.maxTokens,
    messages: [{ role: "user", content: req.prompt }],
  };
  if (system) body.system = system;
  if (req.temperature !== undefined) body.temperature = req.temperature;
  const res = await ctx.fetch(`${cfg.baseUrl ?? "https://api.anthropic.com"}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(key ? { "x-api-key": key } : {}),
      ...(cfg.headers ?? {}),
    },
    body: JSON.stringify(body),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  if (!res.ok) throw new LlmError(`provider "${name}" returned HTTP ${res.status}: ${await readError(res)}`, res.status);
  const data = (await res.json()) as {
    model?: string;
    content?: { type: string; text?: string }[];
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const text = (data.content ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("");
  return {
    text,
    model: data.model ?? model,
    provider: name,
    inputTokens: data.usage?.input_tokens ?? 0,
    outputTokens: data.usage?.output_tokens ?? 0,
    reportedCostUsd: null,
  };
}

/**
 * Deterministic offline provider. Returns `mock.response` from the step if
 * set, otherwise a short canned answer derived from the prompt. Token counts
 * are estimated (chars / 4) so cost/usage plumbing can be exercised.
 */
function callMock(name: string, _cfg: ProviderConfig, req: LlmRequest): LlmResult {
  let text: string;
  if (req.mockResponse !== undefined) text = req.mockResponse;
  else if (req.json) text = JSON.stringify({ mock: true, summary: req.prompt.replace(/\s+/g, " ").trim().slice(0, 120) });
  else {
    const gist = req.prompt.replace(/\s+/g, " ").trim();
    text = `[mock LLM] ${gist.length > 240 ? `${gist.slice(0, 239)}…` : gist}`;
  }
  return {
    text,
    model: req.model ?? "mock-model",
    provider: name,
    inputTokens: estimateTokens((req.system ?? "") + req.prompt),
    outputTokens: estimateTokens(text),
    reportedCostUsd: null,
  };
}

export async function callLlm(name: string, cfg: ProviderConfig, req: LlmRequest, ctx: LlmCallContext): Promise<LlmResult> {
  switch (cfg.type) {
    case "mock":
      return callMock(name, cfg, req);
    case "openai":
      return callOpenAi(name, cfg, req, ctx);
    case "anthropic":
      return callAnthropic(name, cfg, req, ctx);
  }
}

/**
 * Cost in USD from the user's pricing table. Returns null when no matching
 * entry exists — we never guess prices.
 */
export function computeCost(pricing: PriceEntry[], provider: string, model: string, inputTokens: number, outputTokens: number): number | null {
  const entry =
    pricing.find((p) => p.model === model && p.provider === provider) ??
    pricing.find((p) => p.model === model && p.provider === undefined) ??
    // Providers often return dated model ids ("model-2026-01-01") for an alias.
    pricing.find((p) => model.startsWith(`${p.model}-`) && (p.provider === undefined || p.provider === provider));
  if (!entry || entry.currency.toUpperCase() !== "USD") return null;
  return (inputTokens * entry.inputPerMTok + outputTokens * entry.outputPerMTok) / 1_000_000;
}
