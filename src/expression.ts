/**
 * A tiny, safe expression language used by `condition` steps and `{{ }}`
 * templates. It never calls `eval`/`Function`; it only reads own properties
 * of plain data and calls a fixed set of built-in functions.
 *
 * Supported:
 *   literals      1, 2.5, "text", 'text', true, false, null, [1, 2]
 *   paths         steps.fetch.status, steps.list.value[0], vars["my key"]
 *   operators     ! - * / % + - < <= > >= == != && || ?:  and parentheses
 *   functions     see BUILTINS below, e.g. number(steps.price.value) < 50
 */
import { createHash } from "node:crypto";

export class ExpressionError extends Error {
  constructor(message: string, readonly source?: string) {
    super(source === undefined ? message : `${message} in expression: ${source}`);
    this.name = "ExpressionError";
  }
}

type Token =
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "id"; v: string }
  | { t: "op"; v: string }
  | { t: "eof" };

type Node =
  | { k: "lit"; v: unknown }
  | { k: "id"; name: string }
  | { k: "arr"; items: Node[] }
  | { k: "member"; obj: Node; prop: Node }
  | { k: "call"; name: string; args: Node[] }
  | { k: "unary"; op: string; arg: Node }
  | { k: "bin"; op: string; l: Node; r: Node }
  | { k: "cond"; test: Node; a: Node; b: Node };

const OPS = ["&&", "||", "==", "!=", "<=", ">=", "===", "!==", "<", ">", "+", "-", "*", "/", "%", "!", "(", ")", "[", "]", ".", ",", "?", ":"];
const FORBIDDEN_PROPS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_SOURCE = 4000;
const MAX_DEPTH = 64;

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i] as string;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
      if (!m) throw new ExpressionError(`bad number at ${i}`, src);
      out.push({ t: "num", v: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let s = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") {
          const n = src[j + 1];
          s += n === "n" ? "\n" : n === "t" ? "\t" : (n ?? "");
          j += 2;
        } else {
          s += src[j];
          j++;
        }
      }
      if (j >= src.length) throw new ExpressionError("unterminated string", src);
      out.push({ t: "str", v: s });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const id = (/^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i)) as RegExpExecArray)[0];
      out.push({ t: "id", v: id });
      i += id.length;
      continue;
    }
    const three = src.slice(i, i + 3);
    const two = src.slice(i, i + 2);
    const op = OPS.includes(three) ? three : OPS.includes(two) ? two : OPS.includes(c) ? c : null;
    if (!op) throw new ExpressionError(`unexpected character "${c}"`, src);
    out.push({ t: "op", v: op === "===" ? "==" : op === "!==" ? "!=" : op });
    i += op.length;
  }
  out.push({ t: "eof" });
  return out;
}

class Parser {
  private pos = 0;
  constructor(
    private readonly toks: Token[],
    private readonly src: string,
  ) {}

  parse(): Node {
    const n = this.expr(0);
    if (this.peek().t !== "eof") throw new ExpressionError("unexpected trailing input", this.src);
    return n;
  }

  private peek(): Token {
    return this.toks[this.pos] as Token;
  }
  private next(): Token {
    return this.toks[this.pos++] as Token;
  }
  private isOp(v: string): boolean {
    const t = this.peek();
    return t.t === "op" && t.v === v;
  }
  private expect(v: string): void {
    if (!this.isOp(v)) throw new ExpressionError(`expected "${v}"`, this.src);
    this.pos++;
  }

  private expr(depth: number): Node {
    if (depth > MAX_DEPTH) throw new ExpressionError("expression nested too deeply", this.src);
    const test = this.binary(0, depth);
    if (this.isOp("?")) {
      this.pos++;
      const a = this.expr(depth + 1);
      this.expect(":");
      const b = this.expr(depth + 1);
      return { k: "cond", test, a, b };
    }
    return test;
  }

  private static readonly LEVELS: string[][] = [["||"], ["&&"], ["==", "!="], ["<", "<=", ">", ">="], ["+", "-"], ["*", "/", "%"]];

  private binary(level: number, depth: number): Node {
    if (level >= Parser.LEVELS.length) return this.unary(depth);
    let left = this.binary(level + 1, depth);
    const ops = Parser.LEVELS[level] as string[];
    for (;;) {
      const t = this.peek();
      if (t.t === "op" && ops.includes(t.v)) {
        this.pos++;
        const right = this.binary(level + 1, depth);
        left = { k: "bin", op: t.v, l: left, r: right };
      } else return left;
    }
  }

  private unary(depth: number): Node {
    if (this.isOp("!") || this.isOp("-")) {
      const op = (this.next() as { v: string }).v;
      return { k: "unary", op, arg: this.unary(depth + 1) };
    }
    return this.postfix(depth);
  }

  private postfix(depth: number): Node {
    let node = this.primary(depth);
    for (;;) {
      if (this.isOp(".")) {
        this.pos++;
        const t = this.next();
        if (t.t !== "id" && t.t !== "num") throw new ExpressionError("expected property name after '.'", this.src);
        node = { k: "member", obj: node, prop: { k: "lit", v: String(t.v) } };
      } else if (this.isOp("[")) {
        this.pos++;
        const prop = this.expr(depth + 1);
        this.expect("]");
        node = { k: "member", obj: node, prop };
      } else if (this.isOp("(")) {
        if (node.k !== "id") throw new ExpressionError("only built-in functions can be called", this.src);
        this.pos++;
        const args: Node[] = [];
        if (!this.isOp(")")) {
          do args.push(this.expr(depth + 1));
          while (this.isOp(",") && ++this.pos);
        }
        this.expect(")");
        if (!Object.hasOwn(BUILTINS, node.name)) throw new ExpressionError(`unknown function "${node.name}"`, this.src);
        node = { k: "call", name: node.name, args };
      } else return node;
    }
  }

  private primary(depth: number): Node {
    const t = this.next();
    switch (t.t) {
      case "num":
      case "str":
        return { k: "lit", v: t.v };
      case "id":
        if (t.v === "true") return { k: "lit", v: true };
        if (t.v === "false") return { k: "lit", v: false };
        if (t.v === "null" || t.v === "undefined") return { k: "lit", v: null };
        return { k: "id", name: t.v };
      case "op":
        if (t.v === "(") {
          const n = this.expr(depth + 1);
          this.expect(")");
          return n;
        }
        if (t.v === "[") {
          const items: Node[] = [];
          if (!this.isOp("]")) {
            do items.push(this.expr(depth + 1));
            while (this.isOp(",") && ++this.pos);
          }
          this.expect("]");
          return { k: "arr", items };
        }
        throw new ExpressionError(`unexpected "${t.v}"`, this.src);
      default:
        throw new ExpressionError("unexpected end of expression", this.src);
    }
  }
}

const cache = new Map<string, Node>();

export function parseExpression(src: string): Node {
  if (src.length > MAX_SOURCE) throw new ExpressionError(`expression longer than ${MAX_SOURCE} characters`);
  const hit = cache.get(src);
  if (hit) return hit;
  const node = new Parser(tokenize(src), src).parse();
  if (cache.size > 2000) cache.clear();
  cache.set(src, node);
  return node;
}

/** Safe property read: own properties of plain objects/arrays, plus `length` of strings and arrays. */
export function getProp(obj: unknown, key: unknown): unknown {
  if (obj === null || obj === undefined) return undefined;
  const k = typeof key === "number" ? key : String(key);
  if (typeof k === "string" && FORBIDDEN_PROPS.has(k)) return undefined;
  if (typeof obj === "string") {
    if (k === "length") return obj.length;
    return typeof k === "number" || /^\d+$/.test(k) ? obj[Number(k)] : undefined;
  }
  if (Array.isArray(obj)) {
    if (k === "length") return obj.length;
    const idx = Number(k);
    if (Number.isInteger(idx)) return obj[idx < 0 ? obj.length + idx : idx];
    return undefined;
  }
  if (typeof obj === "object") {
    return Object.hasOwn(obj, k) ? (obj as Record<string | number, unknown>)[k] : undefined;
  }
  return undefined;
}

/** Converts a value to a number. Strips currency symbols, spaces and thousands separators ("$1,299.00" -> 1299). */
export function toNumber(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v === null || v === undefined) return NaN;
  const s = String(v).trim();
  if (s === "") return NaN;
  const direct = Number(s);
  if (!Number.isNaN(direct)) return direct;
  const m = /-?\d[\d,]*(?:\.\d+)?|-?\.\d+/.exec(s);
  return m ? Number(m[0].replace(/,/g, "")) : NaN;
}

export function toText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

function isNumeric(v: unknown): boolean {
  if (typeof v === "number") return true;
  return typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v));
}

function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  return Boolean(v);
}

function looseEqual(a: unknown, b: unknown): boolean {
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (a === b) return true;
  if ((typeof a === "number" && isNumeric(b)) || (typeof b === "number" && isNumeric(a))) return Number(a) === Number(b);
  if (typeof a === "object" && typeof b === "object" && a !== null && b !== null) return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

function compare(a: unknown, b: unknown): number {
  if (isNumeric(a) && isNumeric(b)) return Number(a) - Number(b);
  const sa = toText(a);
  const sb = toText(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

type Fn = (...args: unknown[]) => unknown;
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === null || v === undefined ? [] : [v]);

export const BUILTINS: Record<string, Fn> = {
  number: (v) => toNumber(v),
  int: (v) => Math.trunc(toNumber(v)),
  string: (v) => toText(v),
  bool: (v) => truthy(v),
  len: (v) => (typeof v === "string" || Array.isArray(v) ? v.length : v && typeof v === "object" ? Object.keys(v).length : 0),
  lower: (v) => toText(v).toLowerCase(),
  upper: (v) => toText(v).toUpperCase(),
  trim: (v) => toText(v).trim(),
  contains: (h, n) => (Array.isArray(h) ? h.some((x) => looseEqual(x, n)) : toText(h).includes(toText(n))),
  startsWith: (s, p) => toText(s).startsWith(toText(p)),
  endsWith: (s, p) => toText(s).endsWith(toText(p)),
  matches: (s, re, flags) => new RegExp(toText(re), flags === undefined ? "" : toText(flags)).test(toText(s)),
  replace: (s, a, b) => toText(s).split(toText(a)).join(toText(b)),
  split: (s, sep) => toText(s).split(toText(sep)),
  join: (arr, sep) => asArray(arr).map(toText).join(sep === undefined ? ", " : toText(sep)),
  slice: (v, a, b) => (Array.isArray(v) ? v : toText(v)).slice(toNumber(a) || 0, b === undefined ? undefined : toNumber(b)),
  truncate: (s, n) => {
    const t = toText(s);
    const max = toNumber(n);
    return t.length > max ? `${t.slice(0, Math.max(0, max - 1))}…` : t;
  },
  first: (v) => asArray(v)[0] ?? null,
  last: (v) => asArray(v).at(-1) ?? null,
  keys: (v) => (v && typeof v === "object" ? Object.keys(v) : []),
  pluck: (arr, key) => asArray(arr).map((x) => getProp(x, key) ?? null),
  exists: (v) => v !== null && v !== undefined && !(typeof v === "number" && Number.isNaN(v)),
  empty: (v) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0),
  default: (v, d) => (v === null || v === undefined || v === "" ? d : v),
  json: (v, indent) => JSON.stringify(v ?? null, null, indent === undefined ? undefined : toNumber(indent)),
  fromJson: (v) => JSON.parse(toText(v)),
  hash: (v) => createHash("sha256").update(toText(v)).digest("hex"),
  round: (v, d) => {
    const p = 10 ** (toNumber(d) || 0);
    return Math.round(toNumber(v) * p) / p;
  },
  abs: (v) => Math.abs(toNumber(v)),
  min: (...a) => Math.min(...a.flatMap(asArray).map(toNumber)),
  max: (...a) => Math.max(...a.flatMap(asArray).map(toNumber)),
  sum: (...a) => a.flatMap(asArray).map(toNumber).reduce((x, y) => x + y, 0),
  now: () => Date.now(),
  date: (v) => new Date(v === undefined ? Date.now() : typeof v === "number" ? v : toText(v)).toISOString(),
  percentChange: (from, to) => {
    const f = toNumber(from);
    return f === 0 ? null : ((toNumber(to) - f) / Math.abs(f)) * 100;
  },
};

function evalNode(n: Node, scope: Record<string, unknown>): unknown {
  switch (n.k) {
    case "lit":
      return n.v;
    case "id":
      return getProp(scope, n.name);
    case "arr":
      return n.items.map((i) => evalNode(i, scope));
    case "member":
      return getProp(evalNode(n.obj, scope), evalNode(n.prop, scope));
    case "call":
      return (BUILTINS[n.name] as Fn)(...n.args.map((a) => evalNode(a, scope)));
    case "unary": {
      const v = evalNode(n.arg, scope);
      return n.op === "!" ? !truthy(v) : -toNumber(v);
    }
    case "cond":
      return truthy(evalNode(n.test, scope)) ? evalNode(n.a, scope) : evalNode(n.b, scope);
    case "bin": {
      if (n.op === "&&") {
        const l = evalNode(n.l, scope);
        return truthy(l) ? evalNode(n.r, scope) : l;
      }
      if (n.op === "||") {
        const l = evalNode(n.l, scope);
        return truthy(l) ? l : evalNode(n.r, scope);
      }
      const l = evalNode(n.l, scope);
      const r = evalNode(n.r, scope);
      switch (n.op) {
        case "==":
          return looseEqual(l, r);
        case "!=":
          return !looseEqual(l, r);
        case "<":
          return compare(l, r) < 0;
        case "<=":
          return compare(l, r) <= 0;
        case ">":
          return compare(l, r) > 0;
        case ">=":
          return compare(l, r) >= 0;
        case "+":
          if (typeof l === "string" || typeof r === "string") return toText(l) + toText(r);
          if (Array.isArray(l) && Array.isArray(r)) return [...l, ...r];
          return toNumber(l) + toNumber(r);
        case "-":
          return toNumber(l) - toNumber(r);
        case "*":
          return toNumber(l) * toNumber(r);
        case "/":
          return toNumber(l) / toNumber(r);
        case "%":
          return toNumber(l) % toNumber(r);
      }
      throw new ExpressionError(`unknown operator ${n.op}`);
    }
  }
}

export function evaluate(src: string, scope: Record<string, unknown>): unknown {
  const node = parseExpression(src);
  try {
    return evalNode(node, scope);
  } catch (err) {
    if (err instanceof ExpressionError) throw err;
    throw new ExpressionError((err as Error).message, src);
  }
}

export function evaluateBoolean(src: string, scope: Record<string, unknown>): boolean {
  return truthy(evaluate(src, scope));
}
