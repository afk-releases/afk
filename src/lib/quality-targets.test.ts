import { describe, expect, it } from "vitest";
import { parseLandingTargets, parseTargetsLine, readQualityTargets, targetWords } from "./quality-targets";

const REGISTER = `| # | Quality | Target |\n|---|---|---|\n| Q1 | Page speed | First paint under 1 s at p95. |\n\ntargets: Q1 1 s p95; Q2 2 s p95; Q5 0.1% of a route's requests in a day\n`;

describe("the register's targets: line", () => {
  it("reads Q1 and Q2 in ms and Q5 as a share, from that line only", () => {
    expect(parseTargetsLine(REGISTER)).toEqual({
      ok: true,
      targets: { Q1: 1000, Q2: 2000, Q5: 0.001 },
      line: "targets: Q1 1 s p95; Q2 2 s p95; Q5 0.1% of a route's requests in a day",
    });
    expect(parseTargetsLine("`targets: Q1 800 ms p95; Q2 1.5 s p95; Q5 1% of a route's requests in a day`")).toMatchObject({ targets: { Q1: 800, Q2: 1500, Q5: 0.01 } });
  });

  it("holds where the line is missing or names no number for a row, never reading the table's prose", () => {
    expect(parseTargetsLine("| Q1 | Page speed | under 1 s at p95 |")).toEqual({ ok: false, why: "it has no targets: line" });
    expect(parseTargetsLine("targets: Q1 1 s p95; Q5 0.1% of a route's requests in a day")).toEqual({ ok: false, why: "its targets: line names no Q2" });
    expect(parseTargetsLine("targets: Q1 1% ; Q2 2 s p95; Q5 3 s")).toEqual({ ok: false, why: "its targets: line names no Q1, Q5" });
  });

  // Since AFK-2359 the route targets are read only in their own shape, so a
  // landing part numbered as a route row moves no route target: a bare
  // `Q5 1%`, or a speed without `p95`, reads as no target and the gate holds.
  it("takes Q1 and Q2 only from a p95 part and Q5 only from a share of a route's requests (AFK-2359)", () => {
    expect(parseTargetsLine("targets: Q1 1 s p95; Q2 2 s p95; Q5 2% of suite runs lost")).toEqual({ ok: false, why: "its targets: line names no Q5" });
    expect(parseTargetsLine("targets: Q1 15 min landing p50; Q2 2 s p95; Q5 0.1% of a route's requests in a day")).toEqual({ ok: false, why: "its targets: line names no Q1" });
    expect(parseTargetsLine("targets: Q1 1 s; Q2 2 s p95; Q5 0.1%")).toEqual({ ok: false, why: "its targets: line names no Q1, Q5" });
    // afk's own line, with its landing targets beside: Q1, Q2 and Q5 as before.
    expect(
      parseTargetsLine("targets: Q1 1 s p95; Q2 2 s p95; Q5 0.1% of a route's requests in a day; Q11 15 min landing p50; Q11 6 min suite p50; Q11 2% of suite runs lost"),
    ).toMatchObject({ ok: true, targets: { Q1: 1000, Q2: 2000, Q5: 0.001 } });
  });
});

describe("the register's landing targets (AFK-2359)", () => {
  it("reads each part by keyword, whatever the row's number, and none of the route parts", () => {
    expect(parseLandingTargets(`${REGISTER.trim()}; Q11 15 min landing p50; Q11 6 min suite p50; Q11 2% of suite runs lost`)).toEqual({
      landingMs: 15 * 60_000,
      checkMs: { suite: 6 * 60_000 },
      lost: { suite: 0.02 },
    });
    expect(parseLandingTargets(REGISTER)).toEqual({ landingMs: null, checkMs: {}, lost: {} });
  });

  it("yields them from a register with no Q1, and where its row is numbered Q5", () => {
    expect(parseLandingTargets("`targets: Q5 12.5 min landing p50; Q5 10 min suites p50; Q5 1.5% of test runs lost`")).toEqual({
      landingMs: 12.5 * 60_000,
      checkMs: { suites: 10 * 60_000 },
      lost: { test: 0.015 },
    });
    expect(parseLandingTargets("no line here")).toEqual({ landingMs: null, checkMs: {}, lost: {} });
  });

  it("is read from the accepted register alone", async () => {
    const world = (acceptedAt: string | null, content = REGISTER) => ({
      signedDocFor: async () => ({ id: "d", acceptedAt }) as never,
      getDoc: async () => ({ content }),
    });
    expect(await readQualityTargets("p", world("2026-10-22T23:18:42.718Z"))).toMatchObject({ ok: true });
    expect(await readQualityTargets("p", world(null))).toEqual({ ok: false, why: "its Quality register isn't accepted" });
    expect(await readQualityTargets("p", world("2026-10-22T23:18:42.718Z", "no line"))).toEqual({ ok: false, why: "its Quality register: it has no targets: line" });
    expect(await readQualityTargets("p", { signedDocFor: async () => null, getDoc: async () => null })).toEqual({ ok: false, why: "the product has no Quality register" });
  });

  it("says a target as the register writes it", () => {
    expect([targetWords("Q1", 1000), targetWords("Q2", 800), targetWords("Q5", 0.001)]).toEqual(["1 s", "800 ms", "0.1%"]);
  });
});
