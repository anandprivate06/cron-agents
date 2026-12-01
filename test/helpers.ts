import { defaultConfig } from "../src/config.js";
import { parseJobYaml } from "../src/config.js";
import { RunStore } from "../src/store.js";
import type { AppConfig, FetchLike, JobDefinition } from "../src/types.js";

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

export type Route = (req: RecordedRequest, signal?: AbortSignal | null) => Response | Promise<Response>;

/**
 * A fake fetch that matches requests by URL prefix (or a predicate) and
 * records every call. Unmatched URLs throw, so tests never hit the network.
 */
export function mockFetch(routes: Record<string, Route | Response | string | object>): FetchLike & { calls: RecordedRequest[] } {
  const calls: RecordedRequest[] = [];
  const fn = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const req: RecordedRequest = { url, method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? init.body : undefined };
    calls.push(req);
    const key = Object.keys(routes)
      .filter((k) => url.startsWith(k))
      .sort((a, b) => b.length - a.length)[0];
    if (key === undefined) throw new TypeError(`fetch failed: no mock route for ${url}`);
    const r = routes[key];
    if (typeof r === "function") return (r as Route)(req, init?.signal);
    if (r instanceof Response) return r.clone();
    if (typeof r === "string") return new Response(r, { status: 200, headers: { "content-type": "text/html" } });
    return Response.json(r);
  }) as FetchLike & { calls: RecordedRequest[] };
  fn.calls = calls;
  return fn;
}

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const base = defaultConfig("/tmp/cron-agents-test", { dbPath: ":memory:" });
  return { ...base, ...overrides, llm: { ...base.llm, ...(overrides.llm ?? {}) } };
}

export function job(yaml: string): JobDefinition {
  return parseJobYaml(yaml, { defaultName: "test-job" });
}

export function memoryStore(): RunStore {
  return new RunStore(":memory:");
}

/** A promise you can resolve from the outside. */
export function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Never resolves on its own; rejects when the signal aborts (like a real hung request). */
export function hangUntilAborted(signal?: AbortSignal | null): Promise<Response> {
  return new Promise((_res, rej) => {
    signal?.addEventListener("abort", () => rej(signal.reason), { once: true });
  });
}

export const noSleep = async () => undefined;

export function collectStdout() {
  const lines: string[] = [];
  return { lines, write: (t: string) => void lines.push(t) };
}
