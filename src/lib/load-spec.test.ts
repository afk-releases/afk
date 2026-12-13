import { describe, expect, it } from "vitest";
import { END_REASON_CHARS, parseLoad, readLoadReport } from "./load-spec";

/** `.afk/load.yaml` and what a load run's output reports (AFK-5515). */
describe("a product's load (AFK-5515)", () => {
  it("reads its command, the variable it takes the place's URL from, and the check it runs in", () => {
    expect(parseLoad("base_url: LOAD_BASE_URL\nrun: pnpm soak\ncheck: e2e\n")).toEqual({ baseUrl: "LOAD_BASE_URL", run: "pnpm soak", check: "e2e", timeoutMs: null });
  });

  it("reads a timeout of the load's own, in place of its check's (AFK-12647)", () => {
    expect(parseLoad("base_url: U\nrun: x\ncheck: e2e\ntimeout: 45m\n").timeoutMs).toBe(45 * 60_000);
    expect(() => parseLoad("base_url: U\nrun: x\ncheck: e2e\ntimeout: soon\n")).toThrow(/timeout: is "soon"/);
  });

  it("refuses what it would misread, saying where", () => {
    expect(() => parseLoad("run: x\ncheck: e2e\n")).toThrow(/base_url: is missing/);
    expect(() => parseLoad("base_url: not a name\nrun: x\ncheck: e2e\n")).toThrow(/base_url: is not a name/);
    expect(() => parseLoad("base_url: U\nrun: x\ncheck: e2e\nusers: 40\n")).toThrow(/has users:, which it doesn't know/);
    expect(() => parseLoad("- a list\n")).toThrow(/must be a map/);
    expect(() => parseLoad("base_url: U\nrun: x\ncheck: Not A Check\n")).toThrow(/check: is Not A Check/);
  });

  it("reads each figure from its own line, the last of each counting, and leaves out what it never printed", () => {
    expect(readLoadReport("starting\nafk-soak: load 40\nafk-soak: load 120\n  afk-soak: memory 312  \nafk-soak: crashes 0\nsomething afk-soak: stalls 9\n")).toEqual({ load: 120, memoryMib: 312, heapMib: null, nativeMib: null, externalMib: null, crashes: 0, stalls: null, proof: null, proofSpend: null, build: null, setup: null, ends: null });
    expect(readLoadReport("")).toEqual({ load: null, memoryMib: null, heapMib: null, nativeMib: null, externalMib: null, crashes: null, stalls: null, proof: null, proofSpend: null, build: null, setup: null, ends: null });
    // What the place holds and can't give back (AFK-13490), each on its own line, the last counting.
    expect(readLoadReport("afk-soak: memory 781\nafk-soak: heap 140\nafk-soak: heap 153\nafk-soak: external 12\nafk-soak: native 386\n")).toMatchObject({ memoryMib: 781, heapMib: 153, externalMib: 12, nativeMib: 386 });
    expect(readLoadReport("afk-soak: heap 1.5\nafk-soak: native -3\nafk-soak: external x\n")).toMatchObject({ heapMib: null, nativeMib: null, externalMib: null });
    // The place's release proof (AFK-5519): its state and todo, the last line counting.
    expect(readLoadReport("afk-soak: proof running PRF-3\nafk-soak: proof passed PRF-3\n").proof).toEqual({ state: "passed", todo: "PRF-3", cause: null });
    expect(readLoadReport("afk-soak: proof unrun\n").proof).toEqual({ state: "unrun", todo: null, cause: null });
    expect(readLoadReport("afk-soak: proof maybe PRF-3\nafk-soak: proof passed prf-3\n").proof).toBeNull();
    // Why an unrun one couldn't run, on a line of its own, before or after it (AFK-10322); on any other state, or a word it doesn't know, none.
    expect(readLoadReport("afk-soak: proof-cause cap\nafk-soak: proof unrun PRF-4\n").proof).toEqual({ state: "unrun", todo: "PRF-4", cause: "cap" });
    expect(readLoadReport("afk-soak: proof unrun\nafk-soak: proof-cause spent\n").proof).toEqual({ state: "unrun", todo: null, cause: "spent" });
    expect(readLoadReport("afk-soak: proof passed PRF-4\nafk-soak: proof-cause cap\n").proof).toEqual({ state: "passed", todo: "PRF-4", cause: null });
    expect(readLoadReport("afk-soak: proof unrun\nafk-soak: proof-cause broke\n").proof).toEqual({ state: "unrun", todo: null, cause: null });
    expect(readLoadReport("afk-soak: proof-cause cap\n").proof).toBeNull();
  });

  it("reads the place's ends after its `ends` line, the last ten, each field checked, and none given without that line (AFK-13579)", () => {
    const end = (i: number, over: object = {}) => `afk-soak: end ${JSON.stringify({ holder: `pod/${i}/x`, role: "leader", foundAt: "2026-12-09T16:39:12.443Z", lastAt: "2026-12-09T16:38:40Z", cgBytes: 1, cgMax: 2, rssBytes: 3, heapBytes: 4, heapLimit: 5, liveHeapBytes: 6, leaseFailedAt: null, leaseError: null, ...over })}`;
    expect(readLoadReport(end(1)).ends).toBeNull();
    const twelve = readLoadReport(["afk-soak: ends 12", ...Array.from({ length: 12 }, (_, i) => end(i))].join("\n")).ends!;
    expect(twelve.map((e) => e.holder)).toEqual(Array.from({ length: 10 }, (_, i) => `pod/${i + 2}/x`));
    expect(twelve[0]).toEqual({ holder: "pod/2/x", role: "leader", foundAt: "2026-12-09T16:39:12.443Z", lastAt: "2026-12-09T16:38:40Z", cgBytes: 1, cgMax: 2, rssBytes: 3, heapBytes: 4, heapLimit: 5, liveHeapBytes: 6, leaseFailedAt: null, leaseError: null, exitCause: null, exitReason: null });
    const odd = readLoadReport(
      [
        "afk-soak: ends 6",
        "afk-soak: end {not json}",
        "afk-soak: end [1, 2]",
        end(1, { holder: "" }),
        end(2, { lastAt: "yesterday" }),
        end(3, { cgBytes: -1, cgMax: 1.5, rssBytes: "3", foundAt: "16:39", leaseFailedAt: "2026-12-09T16:38:30Z", leaseError: `lost\u0001${"e".repeat(600)}`, exitCause: 7, exitReason: `fenced\u0002${"r".repeat(400)}` }),
      ].join("\n"),
    ).ends!;
    expect(odd).toHaveLength(1);
    expect(odd[0]).toMatchObject({ holder: "pod/3/x", cgBytes: null, cgMax: null, rssBytes: null, foundAt: null, leaseFailedAt: "2026-12-09T16:38:30Z" });
    expect(odd[0].leaseError).toBe(`lost ${"e".repeat(495)}`);
    // Why it exited (AFK-13589): a cause that isn't text is none, and the reason is cut as the place's note keeps it.
    expect(odd[0].exitCause).toBeNull();
    expect(odd[0].exitReason).toBe(`fenced ${"r".repeat(END_REASON_CHARS - 7)}`);
    expect(readLoadReport("afk-soak: ends 0").ends).toEqual([]);
  });
});
