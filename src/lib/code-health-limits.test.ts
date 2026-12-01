import { describe, expect, it } from "vitest";
import { CODE_HEALTH_LIMITS, LARGE_ASSERTION_BLOCK, codeHealthLimit, limitIn, limitsTable, sourceAllows, type CodeHealthLimit } from "./code-health-limits";

/** Every language some source names a default of its own for, and null for every other language. */
function languagesOf(limit: CodeHealthLimit): (string | null)[] {
  const named = new Set<string>(Object.keys(limit.byLanguage));
  for (const s of limit.sources) for (const l of Object.keys(s.byLanguage ?? {})) named.add(l);
  return [null, ...named];
}

describe("the Code health limits (AFK-10363)", () => {
  it("are each the most that every source run out of the box lets pass, in every language", () => {
    for (const limit of CODE_HEALTH_LIMITS) {
      for (const language of languagesOf(limit)) {
        const counted = limit.sources.filter((s) => s.onByDefault);
        const derived = Math.min(...counted.map((s) => sourceAllows(s, language, limit.step)));
        expect(limitIn(limit, language), `${limit.key} in ${language ?? "every other language"}`).toBe(derived);
      }
    }
  });

  it("name a language of their own only where a source's default for it differs", () => {
    for (const limit of CODE_HEALTH_LIMITS) {
      for (const [language, value] of Object.entries(limit.byLanguage)) {
        expect(value, `${limit.key} in ${language}`).not.toBe(limit.limit);
      }
    }
  });

  it("each count at least one source on by default, and say where and when every source was read", () => {
    for (const limit of CODE_HEALTH_LIMITS) {
      expect(limit.sources.some((s) => s.onByDefault), limit.key).toBe(true);
      for (const s of limit.sources) expect(s.read, `${limit.key} ${s.rule}`).toMatch(/read \d+ \w+ 2026$/);
    }
  });

  it("read a source that flags at its default as letting one step less pass", () => {
    const at = { analyser: "Qlty", rule: "r", value: 18, flags: "at", onByDefault: true, languages: null, read: "" } as const;
    expect(sourceAllows(at, null, 1)).toBe(17);
    expect(sourceAllows({ ...at, flags: "past" }, null, 1)).toBe(18);
    expect(sourceAllows({ ...at, value: 4, byLanguage: { Go: 5 } }, "Go", 0.1)).toBe(4.9);
    expect(sourceAllows({ ...at, value: 4, byLanguage: { Go: 5 } }, "Rust", 0.1)).toBe(3.9);
  });

  it("make one table row a smell, a constructor's arguments beside a function's", () => {
    const rows = limitsTable().split("\n");
    expect(rows).toHaveLength(2 + CODE_HEALTH_LIMITS.length - 1);
    expect(rows).toContain("| arguments | a function's arguments | 4 (a constructor's 5) |");
    expect(rows).toContain("| lines | a function's lines of code | 69 (Clojure 49; Go and Perl 79) |");
  });

  it("say in their words what a large assertion block is, and which hold only in a new file", () => {
    const { asserts, byLanguage } = LARGE_ASSERTION_BLOCK;
    const [[language, own]] = Object.entries(byLanguage);
    expect(codeHealthLimit("assertionBlocks").counts).toContain(`blocks of ${asserts} or more asserts in a row (in ${language}, ${own})`);
    for (const limit of CODE_HEALTH_LIMITS) expect(limit.counts.includes("a new file"), limit.key).toBe(limit.newFilesOnly === true);
  });
});
