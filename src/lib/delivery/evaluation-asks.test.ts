import { describe, expect, it } from "vitest";
import type { EvidenceItem } from "../domain/declared-tools";
import type { RangeReview } from "../domain/chrome-status";
import { evaluationAsks } from "./evaluation-asks";
import { rangeLine } from "./range-gate";

/**
 * What afk's promotion evaluates its own evaluation again for (AFK-12481):
 * only what an evaluating call starts and nothing has started yet. The
 * range lines are `range-gate.ts`'s own; the replay lines are worded as
 * `journeys-gates.ts` words them.
 */

const line = (key: string, label: string, o: Partial<EvidenceItem> = {}): EvidenceItem => ({ key, label, met: false, overridable: true, ...o });
const COUNTED = "1 commit since a0a0a0a";
const ASK = { chain: "web", ranges: [], counted: COUNTED };
const range = (review: RangeReview | null): EvidenceItem => {
  const { untilReevaluated, ...read } = rangeLine(review, COUNTED);
  return { key: "range", overridable: true, ...read, ...(untilReevaluated ? { untilReevaluated: true as const } : {}) };
};
const review = (state: RangeReview["state"]) => ({ state, target: "prd", chain: "web", startedAt: "2026-11-30T12:00:00.000Z", findings: [{ id: "F1", severity: "high", kind: "bug", why: "w", where: "x" }], fixTodos: [] }) as unknown as RangeReview;
const NONE = line("journeys-replayed", "journeys replayed: no replay yet of the complete journey against v1aaaaa");

describe("what afk's own evaluation is evaluated again for (AFK-12481)", () => {
  it("a range no release Verify was asked for, and journeys never replayed on a step with no staging before it (criterion 2)", () => {
    const asked = range(null);
    expect(evaluationAsks({ evidence: [asked], askRange: ASK }, true)).toBe(asked.label);
    expect(evaluationAsks({ evidence: [NONE] }, false)).toBe(NONE.label);
  });

  it("never a check gate's line, whose run the release gate's sweep starts (criterion 3a)", () => {
    const check = line("check:afk/suite", "Whole suite hasn't run at afk 1a2b3c4 yet: evaluating the step starts it", { untilReevaluated: true });
    expect(evaluationAsks({ evidence: [check] }, false)).toBeNull();
  });

  it("never the step line while the step before hasn't delivered the version, which no override lifts (criterion 3b)", () => {
    expect(evaluationAsks({ evidence: [line("step", "stg hasn't run v1aaaaa", { overridable: false })] }, false)).toBeNull();
  });

  it("never a review, replay, round or soak still under way (criterion 3c)", () => {
    expect(evaluationAsks({ evidence: [range(review("running")), range(review("queued"))] }, false)).toBeNull();
    expect(evaluationAsks({ evidence: [line("journeys-replayed", "journeys replayed: 1 journey replaying against v1aaaaa")] }, false)).toBeNull();
    expect(evaluationAsks({ evidence: [line("journeys-replayed", "journeys replayed: round 2 replaying on stg against v1aaaaa")] }, true)).toBeNull();
    expect(evaluationAsks({ evidence: [line("soak", "soaked 3h of 24h on stg")] }, false)).toBeNull();
  });

  it("never a line only another build lifts: a failed review or replay, a refused round, a red run (criterion 3d)", () => {
    const failed = range(review("failed"));
    expect(failed.untilReevaluated).toBe(true);
    expect(evaluationAsks({ evidence: [failed] }, false)).toBeNull();
    expect(evaluationAsks({ evidence: [line("journeys-replayed", "journeys replayed: J-1 failed on copy at step 2", { untilReevaluated: true })] }, false)).toBeNull();
    expect(evaluationAsks({ evidence: [line("journeys-replayed", "journeys replayed: J-1 failed twice in round 1 on stg", { untilReevaluated: true })] }, true)).toBeNull();
    expect(evaluationAsks({ evidence: [line("check:afk/suite", "Whole suite failed at afk 1a2b3c4 in 3 test files (FIX-9)")] }, false)).toBeNull();
  });

  it("never replays where staging's rounds replay them, nor a line a person overrode", () => {
    expect(evaluationAsks({ evidence: [NONE] }, true)).toBeNull();
    expect(evaluationAsks({ evidence: [{ ...NONE, override: { by: "Laurence", reason: "r", at: "2026-11-30T12:00:00.000Z" } } as EvidenceItem] }, false)).toBeNull();
  });
});
