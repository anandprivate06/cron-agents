/**
 * `{{ expression }}` templates. Each placeholder is evaluated with the safe
 * expression language in ./expression.ts against the run scope
 * (`steps`, `vars`, `env`, `job`, `run`, `last`).
 */
import { evaluate, toText } from "./expression.js";

const PLACEHOLDER = /\{\{([\s\S]+?)\}\}/g;
const WHOLE = /^\s*\{\{([\s\S]+?)\}\}\s*$/;

/** Render a template string. Non-string values are JSON-encoded. */
export function renderString(tpl: string, scope: Record<string, unknown>): string {
  return tpl.replace(PLACEHOLDER, (_m, expr: string) => toText(evaluate(expr.trim(), scope)));
}

/**
 * Render a value. If a string consists of exactly one placeholder, the raw
 * value is returned (so `body: "{{ steps.api.json }}"` keeps its object type).
 * Objects and arrays are rendered recursively.
 */
export function renderValue(value: unknown, scope: Record<string, unknown>): unknown {
  if (typeof value === "string") {
    const whole = WHOLE.exec(value);
    if (whole && !(whole[1] as string).includes("}}")) {
      const inner = whole[1] as string;
      // Only treat as a single placeholder if there is no second "{{" inside.
      if (!inner.includes("{{")) return evaluate(inner.trim(), scope);
    }
    return renderString(value, scope);
  }
  if (Array.isArray(value)) return value.map((v) => renderValue(v, scope));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = renderValue(v, scope);
    return out;
  }
  return value;
}

export function hasPlaceholders(s: string): boolean {
  return /\{\{[\s\S]+?\}\}/.test(s);
}
