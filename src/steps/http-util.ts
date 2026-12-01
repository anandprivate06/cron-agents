import { StepError } from "./context.js";

/** Reads a response body as text, failing if it exceeds `maxBytes`. */
export async function readBodyLimited(res: Response, maxBytes: number): Promise<string> {
  const len = Number(res.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(len) && len > maxBytes) throw new StepError(`response too large: ${len} bytes > maxBytes ${maxBytes}`);
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new StepError(`response too large: exceeded maxBytes ${maxBytes}`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function headersToObject(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

/** Hide credentials embedded in URLs (user:pass@, token query params) before logging. */
export function redactUrl(u: string): string {
  try {
    const url = new URL(u);
    if (url.username || url.password) {
      url.username = url.username ? "***" : "";
      url.password = url.password ? "***" : "";
    }
    for (const k of [...url.searchParams.keys()]) {
      if (/token|key|secret|password|sig|auth/i.test(k)) url.searchParams.set(k, "***");
    }
    // Webhook URLs (Slack/Discord) carry the secret in the path.
    if (/hooks\.slack\.com|discord(app)?\.com\/api\/webhooks/.test(url.host + url.pathname)) return `${url.origin}/***`;
    return url.toString();
  } catch {
    return "<invalid url>";
  }
}
