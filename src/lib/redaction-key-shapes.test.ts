import { describe, expect, it } from "vitest";
import { KEY_SHAPES_ENV, keyShapeRule, keyShapesEnv, keyShapesFromEnv, makeRules, PATTERNS, redactText } from "./redaction";
import { keyShapesProblem, keyShapeText, type KeyShape } from "./domain/click-op-platforms";

/** A declared platform's key shapes (AFK-11820, part 5 of AFK-11782's plan). */

const SHAPE: KeyShape = { prefix: "fxbo_", chars: "alphanumeric", min: 40, max: 40 };
const KEY = `fxbo_${"Ab3".repeat(13)}Z`;

const redact = (text: string, shapes: KeyShape[] = [SHAPE]) => redactText(text, makeRules([], [...PATTERNS, ...shapes.map((s, i) => keyShapeRule(s, "Fixture box office key", i))])).text;

describe("a declared key shape's form (criterion 1)", () => {
  it("takes a literal prefix, one named set and a length range, up to five", () => {
    expect(keyShapesProblem(undefined)).toBeNull();
    expect(keyShapesProblem([SHAPE, { prefix: "fxbo.test-", chars: "base64url", min: 16, max: 512 }])).toBeNull();
    expect(keyShapeText(SHAPE)).toBe("fxbo_ then 40 alphanumeric characters");
    expect(keyShapeText({ prefix: "tk-", chars: "lower_alphanumeric", min: 20, max: 32 })).toBe("tk- then 20 to 32 lower alphanumeric characters");
  });

  it.each([
    [{ ...SHAPE, prefix: "fx" }, /prefix is 3 to 32/],
    [{ ...SHAPE, prefix: "fx[a-z]+" }, /prefix is 3 to 32/],
    [{ ...SHAPE, prefix: "x".repeat(33) }, /prefix is 3 to 32/],
    [{ ...SHAPE, chars: "anything" }, /characters are one of alphanumeric, lower_alphanumeric, hex, base64url, base64/],
    [{ ...SHAPE, min: 8 }, /from 16 to 512 characters/],
    [{ ...SHAPE, max: 513 }, /from 16 to 512 characters/],
    [{ ...SHAPE, min: 41 }, /its least no more than its most/],
    [{ ...SHAPE, min: 20.5 }, /from 16 to 512 characters/],
  ])("refuses %j", (shape, why) => {
    expect(keyShapesProblem([shape as KeyShape])).toMatch(why);
  });

  it("refuses six shapes, and one named twice", () => {
    expect(keyShapesProblem(Array.from({ length: 6 }, (_, i) => ({ ...SHAPE, prefix: `fx${i}_` })))).toMatch(/5 key shapes at most/);
    expect(keyShapesProblem([SHAPE, { ...SHAPE }])).toMatch(/named twice/);
  });
});

describe("a declared key shape, matched (criterion 2)", () => {
  it("takes a key of the shape out as the platform's key, its tail kept as afk's placeholders keep one", () => {
    const out = redact(`- pre "API key": ${KEY}\n- button "Make an API key"`);
    expect(out).not.toContain(KEY);
    expect(out).toMatch(/\[redacted: Fixture box office key/);
    expect(out).toContain('button "Make an API key"');
  });

  it("leaves a run too short, too long, inside a longer word, or after another key character", () => {
    for (const text of [`fxbo_${"a".repeat(39)}`, `fxbo_${"a".repeat(41)}`, `xfxbo_${"a".repeat(40)}`, `fxbo_${"a".repeat(40)}_more`.replace("_more", "b")]) {
      expect(redact(text)).toBe(text);
    }
  });

  it("matches a key at either end of a line and between punctuation", () => {
    expect(redact(KEY)).not.toContain(KEY);
    expect(redact(`"${KEY}",`)).not.toContain(KEY);
  });

  it("reads its shapes from the proxy's env, and refuses shapes it doesn't take, so no driver reads a page without them", () => {
    expect(keyShapesFromEnv(undefined)).toEqual([]);
    const rules = keyShapesFromEnv(keyShapesEnv("Fixture box office", [SHAPE]));
    expect(redactText(KEY, makeRules([], [...PATTERNS, ...rules])).text).toMatch(/\[redacted: Fixture box office key/);
    expect(() => keyShapesFromEnv(keyShapesEnv("Fixture box office", [{ ...SHAPE, prefix: "f" }]))).toThrow(KEY_SHAPES_ENV);
    expect(() => keyShapesFromEnv("{")).toThrow(`${KEY_SHAPES_ENV} is not JSON`);
  });
});

describe("a declared key shape's matching stays linear (criterion 4)", () => {
  /** How long the rules take over a text, in milliseconds, the fastest of three. */
  const timed = (text: string, shape: KeyShape) => {
    const rules = makeRules([], [keyShapeRule(shape, "key", 0)]);
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      redactText(text, rules);
      best = Math.min(best, performance.now() - t);
    }
    return best;
  };

  // The texts a backtracking pattern meets worst: prefixes over and over, each followed by a run just past the most or short of the least.
  const hostile: [string, KeyShape, (n: number) => string][] = [
    ["a run of the set after one prefix", { prefix: "abc", chars: "alphanumeric", min: 16, max: 512 }, (n) => `abc${"a".repeat(n)}`],
    ["prefixes over and over, each in the set", { prefix: "aaa", chars: "alphanumeric", min: 16, max: 512 }, (n) => "a".repeat(n)],
    ["prefixes ending outside the set", { prefix: "a_a", chars: "alphanumeric", min: 16, max: 512 }, (n) => "a_".repeat(n / 2)],
    ["runs just past the most", { prefix: "k__", chars: "hex", min: 16, max: 32 }, (n) => `k__${"f".repeat(33)} `.repeat(n / 37)],
  ];

  it.each(hostile)("reads %s in time linear in its length", (_what, shape, text) => {
    const small = timed(text(50_000), shape);
    const large = timed(text(400_000), shape);
    // Eight times the text: a linear match takes about eight times as long, a quadratic one 64.
    expect(large).toBeLessThan(Math.max(small, 1) * 24);
    expect(large).toBeLessThan(500);
  });
});
