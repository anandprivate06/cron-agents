import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluate, evaluateBoolean, ExpressionError, toNumber } from "../src/expression.js";
import { renderString, renderValue } from "../src/template.js";

const scope = {
  steps: {
    price: { value: "₹2,299.00" },
    page: { status: 200, body: "<p>hi</p>", json: { items: [{ id: 1, title: "a" }, { id: 2, title: "b" }] } },
  },
  vars: { threshold: 2500, name: "World", "odd key": 7 },
  last: { exists: false, steps: {} },
};

describe("expressions", () => {
  it("does arithmetic with precedence", () => {
    assert.equal(evaluate("1 + 2 * 3", {}), 7);
    assert.equal(evaluate("(1 + 2) * 3", {}), 9);
    assert.equal(evaluate("10 % 4 - -1", {}), 3);
  });

  it("reads paths, indexes and bracket keys", () => {
    assert.equal(evaluate("steps.page.status", scope), 200);
    assert.equal(evaluate("steps.page.json.items[1].title", scope), "b");
    assert.equal(evaluate("steps.page.json.items[-1].id", scope), 2);
    assert.equal(evaluate('vars["odd key"]', scope), 7);
    assert.equal(evaluate("steps.missing.deep.path", scope), undefined);
  });

  it("compares numeric strings numerically and parses prices", () => {
    assert.equal(toNumber("₹2,299.00"), 2299);
    assert.equal(toNumber("$1,000"), 1000);
    assert.equal(evaluateBoolean("number(steps.price.value) < vars.threshold", scope), true);
    assert.equal(evaluateBoolean('"10" > "9"', {}), true); // numeric, not lexicographic
    assert.equal(evaluateBoolean('"abc" < "abd"', {}), true);
    assert.equal(evaluateBoolean('200 == "200"', {}), true);
  });

  it("short-circuits && and || and supports ternaries", () => {
    assert.equal(evaluate("last.exists && last.steps.x.value", scope), false);
    assert.equal(evaluate("null || 'fallback'", {}), "fallback");
    assert.equal(evaluate("vars.threshold > 100 ? 'big' : 'small'", scope), "big");
    assert.equal(evaluateBoolean("![]", {}), true);
  });

  it("compares objects structurally", () => {
    assert.equal(evaluateBoolean("[1, 2] == [1, 2]", {}), true);
    assert.equal(evaluateBoolean("steps.page.json != steps.page.json", scope), false);
  });

  it("has useful built-ins", () => {
    assert.equal(evaluate("len(steps.page.json.items)", scope), 2);
    assert.deepEqual(evaluate("pluck(steps.page.json.items, 'title')", scope), ["a", "b"]);
    assert.equal(evaluate("join(pluck(steps.page.json.items, 'id'), '-')", scope), "1-2");
    assert.equal(evaluate("hash('x')", {}), "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881");
    assert.equal(evaluate("contains('hello world', 'wor')", {}), true);
    assert.equal(evaluate("matches('v1.2.3', '^v\\\\d')", {}), true);
    assert.equal(evaluate("truncate('abcdef', 4)", {}), "abc…");
    assert.equal(evaluate("round(percentChange(200, 150), 1)", {}), -25);
    assert.equal(evaluate("default(steps.nope, 'x')", scope), "x");
    assert.equal(evaluate("exists(steps.page)", scope), true);
  });

  it("blocks prototype access and unknown functions", () => {
    assert.equal(evaluate("steps.constructor", scope), undefined);
    assert.equal(evaluate("steps.__proto__", scope), undefined);
    assert.equal(evaluate("vars['constructor']", scope), undefined);
    assert.equal(evaluate("'x'.constructor", {}), undefined);
    assert.throws(() => evaluate("process.exit()", {}), ExpressionError);
    assert.throws(() => evaluate("eval('1')", {}), /unknown function/);
    assert.throws(() => evaluate("steps.page.toString()", scope), /only built-in functions/);
  });

  it("reports syntax errors", () => {
    assert.throws(() => evaluate("1 +", {}), ExpressionError);
    assert.throws(() => evaluate("'unterminated", {}), /unterminated/);
    assert.throws(() => evaluate("a ; b", {}), /unexpected character/);
  });
});

describe("templates", () => {
  it("renders placeholders into strings", () => {
    assert.equal(renderString("Hello {{ vars.name }}!", scope), "Hello World!");
    assert.equal(renderString("{{ steps.page.json.items[0] }}", scope), '{"id":1,"title":"a"}');
    assert.equal(renderString("missing: [{{ steps.nope }}]", scope), "missing: []");
  });

  it("keeps the raw type for a whole-value placeholder", () => {
    assert.deepEqual(renderValue("{{ steps.page.json.items }}", scope), scope.steps.page.json.items);
    assert.deepEqual(renderValue({ n: "{{ vars.threshold }}", s: "t={{ vars.threshold }}" }, scope), { n: 2500, s: "t=2500" });
    assert.equal(renderValue("{{ 1 }}{{ 2 }}", scope), "12");
  });
});
