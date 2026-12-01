import { JSONPath } from "jsonpath-plus";
import { parse as parseHtml, type HTMLElement } from "node-html-parser";
import { evaluate, toText } from "../expression.js";
import { renderString } from "../template.js";
import type { ExtractStep } from "../types.js";
import { StepError, type StepExecutor } from "./context.js";

const decodeCdata = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");

function elementValue(el: HTMLElement, attr: string | undefined): string | null {
  if (!attr || attr === "text") return decodeCdata(el.textContent).replace(/\s+/g, " ").trim();
  if (attr === "html") return el.innerHTML;
  if (attr === "outerHtml") return el.outerHTML;
  return el.getAttribute(attr) ?? null;
}

/** Run a CSS selector against HTML (or XML such as RSS/Atom when format: xml). */
export function selectFromMarkup(markup: string, selector: string, opts: { attr?: string; all: boolean; format: "html" | "xml" }): unknown {
  const root = parseHtml(
    // CDATA sections confuse HTML parsers; unwrap them up front for XML feeds.
    opts.format === "xml" ? markup.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, inner: string) => escapeXmlText(inner)) : markup,
    opts.format === "xml"
      ? // In XML, <link> and friends are normal elements with content, not HTML void tags.
        { comment: false, voidTag: { tags: [] } }
      : { comment: false },
  );
  if (opts.all) {
    return root
      .querySelectorAll(selector)
      .map((el) => elementValue(el, opts.attr))
      .filter((v) => v !== null);
  }
  const el = root.querySelector(selector);
  return el ? elementValue(el, opts.attr) : null;
}

function escapeXmlText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function selectJsonPath(data: unknown, path: string, all: boolean): unknown {
  // eval: "safe" uses jsonpath-plus's sandboxed filter evaluator (no `eval`/`Function`).
  const res = JSONPath({ path, json: data as object, wrap: true, eval: "safe" }) as unknown[];
  return all ? res : (res[0] ?? null);
}

export function selectRegex(text: string, pattern: string, group: number, all: boolean): unknown {
  if (all) {
    const re = new RegExp(pattern, "g");
    return [...text.matchAll(re)].map((m) => m[group] ?? null);
  }
  const m = new RegExp(pattern).exec(text);
  return m ? (m[group] ?? null) : null;
}

export const runExtract: StepExecutor<ExtractStep> = async (step, ctx) => {
  const source = evaluate(step.from, ctx.scope);
  // Selectors, paths and attributes may use {{ }} (e.g. selector: "{{ vars.selector }}").
  const jsonpath = step.jsonpath === undefined ? undefined : renderString(step.jsonpath, ctx.scope);
  const selector = step.selector === undefined ? undefined : renderString(step.selector, ctx.scope);
  const attr = step.attr === undefined ? undefined : renderString(step.attr, ctx.scope);
  let value: unknown;
  if (jsonpath !== undefined) {
    let data = source;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch {
        throw new StepError(`jsonpath: \`from\` (${step.from}) is a string that is not valid JSON`);
      }
    }
    if (data === null || typeof data !== "object") throw new StepError(`jsonpath: \`from\` (${step.from}) did not resolve to an object or array`);
    value = selectJsonPath(data, jsonpath, step.all);
  } else if (selector !== undefined) {
    if (source === null || source === undefined) throw new StepError(`selector: \`from\` (${step.from}) resolved to nothing`);
    value = selectFromMarkup(toText(source), selector, {
      all: step.all,
      format: step.format,
      ...(attr !== undefined ? { attr } : {}),
    });
  } else {
    value = selectRegex(toText(source), step.regex as string, step.group, step.all);
  }
  const found = Array.isArray(value) ? value.length > 0 : value !== null && value !== undefined;
  ctx.log("info", found ? `extracted ${Array.isArray(value) ? `${value.length} values` : "1 value"}` : "nothing matched");
  if (step.required && !found) throw new StepError("extract: nothing matched and `required: true`");
  return { output: { value: value ?? null, found } };
};
