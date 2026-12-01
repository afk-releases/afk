import { describe, expect, it } from "vitest";
import { matchDocs, matchSentences, sentenceMatcher, sentencesOf } from "./sweep-sentences";

/** The documents' sentences `read_sweep` lists, and the thread it reads them on (AFK-10938). */

describe("the documents' sentences", () => {
  it("splits a line at its stops and tokens each sentence, a ref's possessive and a path's trailing stop dropped", () => {
    const got = sentencesOf({ id: "d", content: "First names AFK-12's change. Then `src/lib/landings.ts`.\n\nFrom the `hub` delivery that carries AFK-12's change, it reads." });
    expect(got.map((s) => s.text)).toEqual(["First names AFK-12's change.", "Then `src/lib/landings.ts`.", "From the `hub` delivery that carries AFK-12's change, it reads."]);
    expect(got[0].tokens).toContain("AFK-12");
    expect(got[1].tokens).toContain("src/lib/landings.ts");
    expect(got.map((s) => s.hubTie)).toEqual([false, false, true]);
  });

  it("matches a ref and a name as whole tokens, a file by its name or a path that ends a changed path, and a hub item only on a tied sentence", () => {
    const sentences = sentencesOf({
      id: "d",
      content: [
        "AFK-12 changed it.",
        "AFK-123 is another.",
        "`landings.ts` keeps them.",
        "`src/lib/store/landings.ts` keeps them too.",
        "`other/landings.ts` is not it.",
        "`readSweep` reads.",
        "From the `hub` delivery that carries AFK-12's change, it reads.",
      ].join("\n"),
    });
    const [landing, hub] = matchSentences(sentences, [
      { words: new Set(["AFK-12", "readSweep"]), paths: ["src/lib/store/landings.ts"], hubTie: false },
      { words: new Set(["AFK-12"]), paths: [], hubTie: true },
    ]);
    expect(landing.map((m) => [m.sentence.text, m.names])).toEqual([
      ["AFK-12 changed it.", ["AFK-12"]],
      ["`landings.ts` keeps them.", ["landings.ts"]],
      ["`src/lib/store/landings.ts` keeps them too.", ["src/lib/store/landings.ts"]],
      ["`readSweep` reads.", ["readSweep"]],
      ["From the `hub` delivery that carries AFK-12's change, it reads.", ["AFK-12"]],
    ]);
    expect(hub.map((m) => m.sentence.text)).toEqual(["From the `hub` delivery that carries AFK-12's change, it reads."]);
  });
});

/** The longest one document's read may hold the thread: half the stall log's 500 ms (`AFK_STALL_MS`), the rest room for a collection. */
const HOLD_MS = 250;

describe("the server's thread (rule 2.20)", () => {
  it("reads the documents one at a time, each well under the stall log's 500 ms at the real board's size", async () => {
    // afk's own product held 458 documents and 8,978,090 characters on the hub on 27 Nov 2026, and its largest held 501,468 characters (461 documents then): so 460 of about 19,500 and one past the largest.
    const para = (i: number) => `Sentence ${i} names AFK-${i % 900} and \`src/lib/file-${i % 300}.ts\`, beside \`nameNumber${i % 500}\`. From the \`hub\` delivery that carries AFK-${i % 900}'s change, it reads.`;
    const docs = Array.from({ length: 460 }, (_, d) => ({ id: `d${d}`, content: Array.from({ length: 140 }, (_, i) => para(d * 140 + i)).join("\n") }));
    docs.push({ id: "largest", content: Array.from({ length: 3_600 }, (_, i) => para(i)).join("\n") });
    expect(docs.at(-1)!.content.length).toBeGreaterThan(501_468);
    expect(docs.reduce((n, d) => n + d.content.length, 0)).toBeGreaterThan(8_978_090);
    const items = [
      ...Array.from({ length: 60 }, (_, i) => ({ words: new Set([`AFK-${i}`, `nameNumber${i}`]), paths: Array.from({ length: 30 }, (_, p) => `src/lib/file-${(i * 30 + p) % 300}.ts`), hubTie: false })),
      ...Array.from({ length: 8 }, (_, i) => ({ words: new Set(Array.from({ length: 40 }, (_, r) => `AFK-${i * 40 + r}`)), paths: [], hubTie: true })),
    ];
    const m = sentenceMatcher(items);
    let longest = 0;
    for (const d of docs) {
      // Each document's work is the shortest of three reads, so a collection that lands in one read (128 to 161 ms seen on a 19,500-character document, 27 Nov 2026) isn't taken for the matcher's hold.
      const reads = [0, 1, 2].map(() => {
        const started = performance.now();
        sentenceMatcher(items).read(sentencesOf(d));
        return performance.now() - started;
      });
      m.read(sentencesOf(d));
      longest = Math.max(longest, Math.min(...reads));
    }
    // The largest document's read took 24 to 36 ms on 27 Nov 2026.
    expect(longest).toBeLessThan(HOLD_MS);
    expect(m.out[0].length).toBeGreaterThan(0);
    // matchDocs gives the thread back between them: a timer set before it fires before it ends.
    let fired = false;
    setTimeout(() => (fired = true), 0);
    const all = await matchDocs(docs, items);
    expect(fired).toBe(true);
    expect(all.map((x) => x.length)).toEqual(m.out.map((x) => x.length));
  });
});
