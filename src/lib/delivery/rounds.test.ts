import { describe, expect, it } from "vitest";
import type { JourneyReplay } from "../store/journey-replays";
import { attemptReason, judgeRounds, lastEnded, LOST_RETRY_MS, nextAttempt, ROUND_GAP_MS, type RoundJourney } from "./rounds";

/** A candidate's rounds judged from its replays (AFK-5510): pure, so every edge is a row list. */
const SHA = "a".repeat(40);
const A: RoundJourney = { journeyId: "ja", ref: "X-1", repo: "app", sha: SHA };
const B: RoundJourney = { journeyId: "jb", ref: "X-2", repo: "app", sha: SHA };
const T0 = Date.parse("2026-11-08T12:00:00Z");
let n = 0;
const row = (j: RoundJourney, round: number, attempt: number, state: JourneyReplay["state"], opts: { lost?: boolean; endedAt?: number } = {}): JourneyReplay => ({
  id: `r${++n}`,
  journeyId: j.journeyId,
  repoName: "app",
  sha: j.sha,
  place: "Acme's staging",
  state,
  failedStep: null,
  error: null,
  peakBytes: null,
  steps: null,
  targetMs: null,
  target: "stg",
  round,
  attempt,
  lost: opts.lost ?? false,
  toldAt: null,
  startedAt: new Date(T0).toISOString(),
  endedAt: state === "running" ? null : new Date(opts.endedAt ?? T0).toISOString(),
});

describe("a candidate's rounds (AFK-5510)", () => {
  it("starts round 1 with the first journey, and runs each journey in turn", () => {
    expect(nextAttempt([A, B], judgeRounds([A, B], []), T0)).toEqual({ kind: "attempt", journey: A, round: 1, attempt: 1 });
    const rounds = judgeRounds([A, B], [row(A, 1, 1, "passed")]);
    expect(rounds[0].state).toBe("running");
    expect(nextAttempt([A, B], rounds, T0)).toEqual({ kind: "attempt", journey: B, round: 1, attempt: 1 });
  });

  it("waits while an attempt runs", () => {
    expect(nextAttempt([A, B], judgeRounds([A, B], [row(A, 1, 1, "running")]), T0)).toEqual({ kind: "busy" });
  });

  it("lets the next journey run while a lost one waits its retry, then retries it", () => {
    const rows = [row(A, 1, 1, "failed", { lost: true, endedAt: T0 })];
    expect(nextAttempt([A, B], judgeRounds([A, B], rows), T0)).toEqual({ kind: "attempt", journey: B, round: 1, attempt: 1 });
    const more = [...rows, row(B, 1, 1, "passed")];
    expect(nextAttempt([A, B], judgeRounds([A, B], more), T0 + 1000)).toEqual({ kind: "due", at: T0 + LOST_RETRY_MS });
    expect(nextAttempt([A, B], judgeRounds([A, B], more), T0 + LOST_RETRY_MS)).toEqual({ kind: "attempt", journey: A, round: 1, attempt: 2 });
  });

  it("passes a round once every journey passed, a failure and a pass included, and starts the next after the gap", () => {
    const rounds = judgeRounds([A, B], [row(A, 1, 1, "failed"), row(A, 1, 2, "passed", { endedAt: T0 + 60_000 }), row(B, 1, 1, "passed")]);
    expect(rounds[0]).toMatchObject({ state: "passed", endedAt: new Date(T0 + 60_000).toISOString() });
    expect(nextAttempt([A, B], rounds, T0 + 60_000)).toEqual({ kind: "due", at: T0 + 60_000 + ROUND_GAP_MS });
    expect(nextAttempt([A, B], rounds, T0 + 60_000 + ROUND_GAP_MS)).toEqual({ kind: "attempt", journey: A, round: 2, attempt: 1 });
  });

  it("refuses on a journey's second failure, and asks nothing more", () => {
    const rounds = judgeRounds([A, B], [row(A, 1, 1, "failed"), row(A, 1, 2, "failed")]);
    expect(rounds[0].state).toBe("refused");
    expect(nextAttempt([A, B], rounds, T0 + 10 * ROUND_GAP_MS)).toEqual({ kind: "refused" });
  });

  it("holds a round on a journey's third lost attempt, ending it, and judges by the newest round that ended", () => {
    const held = [1, 2, 3].map((a) => row(A, 1, a, "failed", { lost: true }));
    const rounds = judgeRounds([A, B], held);
    expect(rounds[0].state).toBe("held");
    expect(rounds[0].journeys.map((e) => e.at.state)).toEqual(["held", "waiting"]);
    const later = judgeRounds([A, B], [...held, row(A, 2, 1, "running")]);
    expect(lastEnded(later)?.round).toBe(1);
  });

  it("reads only rows of these journeys at their commits", () => {
    const other = { ...row(A, 1, 1, "passed"), sha: "b".repeat(40) };
    expect(judgeRounds([A], [other])).toEqual([]);
  });
});

describe("attemptReason (AFK-6080)", () => {
  it("is the error's first line", () => {
    expect(attemptReason("page.goto: net::ERR_NAME_NOT_RESOLVED at https://stg.example.test\n  at e2e/x.spec.ts:4")).toBe("page.goto: net::ERR_NAME_NOT_RESOLVED at https://stg.example.test");
  });

  it("is the first [afk] line under the pod's check where the first line is a header ending in a colon", () => {
    const error = ["its test a guest pays never ran (it failed):", "[afk] setup:", "[afk] copied the kept copy", "Lockfile is up to date", "[afk] check:", "", "[afk] the staging place didn't answer at https://stg.example.test (status 000), so its test didn't run", "[afk] memory peak: 1"].join("\n");
    expect(attemptReason(error)).toBe("the staging place didn't answer at https://stg.example.test (status 000), so its test didn't run");
  });

  it("keeps the header where no check says why, and is null with no error", () => {
    expect(attemptReason("its replay didn't come back from its cell (it error):\npod output")).toBe("its replay didn't come back from its cell (it error):");
    expect(attemptReason("its test x never ran (it failed):\n[afk] check:\nsome output")).toBe("its test x never ran (it failed):");
    expect(attemptReason(null)).toBeNull();
  });
});
