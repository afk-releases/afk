import { describe, expect, it } from "vitest";
import { applyDelta, deltaLength, deltaSize, lineRuns, makeDelta } from "./doc-delta";

/** A small deterministic generator, so a failure names its seed. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const WORDS = ["the", "lander", "rebases", "a", "branch", "onto", "main", "\n", "\n\n", "- ", "**Why.**", "é", "🙂"];

function text(r: () => number, words: number): string {
  let out = "";
  for (let i = 0; i < words; i++) out += WORDS[Math.floor(r() * WORDS.length)] + (r() < 0.7 ? " " : "");
  return out;
}

/** An edit of `a` as a session makes one: a few runs replaced, inserted or cut. */
function edit(r: () => number, a: string): string {
  let b = a;
  const n = 1 + Math.floor(r() * 4);
  for (let i = 0; i < n; i++) {
    const at = Math.floor(r() * (b.length + 1));
    const cut = Math.floor(r() * Math.min(40, b.length - at + 1));
    b = b.slice(0, at) + (r() < 0.6 ? text(r, Math.floor(r() * 6)) : "") + b.slice(at + cut);
  }
  return b;
}

describe("doc-delta", () => {
  it("rebuilds the text exactly, for any pair", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed);
      const a = text(r, Math.floor(r() * 200));
      const b = r() < 0.2 ? text(r, Math.floor(r() * 200)) : edit(r, a);
      expect(applyDelta(a, makeDelta(a, b)), `seed ${seed}`).toBe(b);
    }
  });

  it("keeps a small edit of a long paragraph small", () => {
    const para = "A repo on afk's lander is landed by asking, not by a routine each session performs. ".repeat(30);
    const a = `# Title\n\n${para}\n\nAnother line.\n`;
    const b = a.replace("by asking", "by a request");
    const delta = makeDelta(a, b);
    expect(applyDelta(a, delta)).toBe(b);
    expect(deltaLength(delta)).toBeLessThan(60);
    expect(deltaSize(delta)).toEqual({ added: "a request".length - 1, removed: "asking".length - 1 });
  });

  it("is a single keep for an unchanged text, and empty for an empty one", () => {
    expect(makeDelta("abc\n", "abc\n")).toEqual([4]);
    expect(makeDelta("", "")).toEqual([]);
    expect(applyDelta("", makeDelta("", "new\n"))).toBe("new\n");
    expect(applyDelta("old\n", makeDelta("old\n", ""))).toBe("");
  });

  it("refuses a delta that doesn't fit the text before it", () => {
    expect(() => applyDelta("short", [10])).toThrow(/runs past/);
    expect(() => applyDelta("short", [2])).toThrow(/does not cover/);
  });

  it("finds the lines two texts share in the middle", () => {
    const runs = lineRuns("a\nb\nc\nd\n", "a\nx\nc\ny\n");
    expect(runs).toEqual([
      { kind: "same", lines: ["a\n"] },
      { kind: "change", removed: ["b\n"], added: ["x\n"] },
      { kind: "same", lines: ["c\n"] },
      { kind: "change", removed: ["d\n"], added: ["y\n"] },
    ]);
  });
});
