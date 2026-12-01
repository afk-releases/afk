import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sourceText } from "./approvals";
import { resetWords as budgetResetWords, untilWords } from "./budget-periods";
import { groupReads } from "./client-reach";
import { preparingKickOffTitle, startedKickOffTitle } from "./domain/demo-deck";
import { placeNextLine } from "./inbox/proposals";
import { demoPushText } from "./push";
import { holdUntilWords } from "./release-hold-words";
import { missedRestLine, restAtLabel } from "./rest";
import { PREPARE_RELEASE_WAKE_TASK, releaseHoldPastTask } from "./wakes";

/**
 * What the server words for a person reads in the board's zone, never the
 * process's (AFK-8754). Each case runs with the process in UTC, as a hub's
 * container is, and the board's zone London's, at 23:30 UTC on Mon 14 Jun
 * 2027, under British Summer Time: 00:30 on Tue 15 Jun on the board. The
 * zones are set here, so the file reads alike wherever the suite runs.
 */

const LATE = "2027-06-14T23:30:00.000Z";
const EVENING = "2027-06-14T20:00:00.000Z";

let wasTz: string | undefined;
beforeEach(() => {
  wasTz = process.env.TZ;
  process.env.TZ = "UTC";
  vi.stubEnv("AFK_TIME_ZONE", "Europe/London");
});
afterEach(() => {
  if (wasTz === undefined) delete process.env.TZ;
  else process.env.TZ = wasTz;
  vi.unstubAllEnvs();
});

describe("a server line in the board's zone with the process in UTC", () => {
  it("rest.ts: a rest's time and day, where the server writes the line", () => {
    expect(restAtLabel(LATE, Date.parse("2027-06-14T23:10:00.000Z"), "Europe/London")).toBe("00:30");
    expect(restAtLabel(LATE, Date.parse(EVENING), "Europe/London")).toBe("15 Jun 2027");
    vi.useFakeTimers({ now: Date.parse("2027-06-14T23:10:00.000Z"), toFake: ["Date"] });
    try {
      expect(missedRestLine({ restAt: LATE }, "the kill switch is engaged")).toBe("missed 00:30 · the kill switch is engaged");
    } finally {
      vi.useRealTimers();
    }
  });

  it("release-hold-words.ts: a hold's time in London's zone for a person, and in UTC, saying so, for an agent", () => {
    expect(holdUntilWords({ kind: "time", at: LATE }, "Europe/London")).toBe("Tue 15 Jun, 00:30");
    expect(holdUntilWords({ kind: "time", at: LATE }, "UTC")).toBe("Mon 14 Jun, 23:30 UTC");
  });

  it("inbox/proposals.ts and domain/demo-deck.ts: a day the server names", () => {
    expect(placeNextLine(LATE)).toBe("Placed work runs out around 15 Jun");
    expect(preparingKickOffTitle({ createdAt: LATE })).toBe("Preparing the 15 Jun kick-off");
    expect(startedKickOffTitle({ createdAt: LATE })).toBe("The 15 Jun kick-off");
  });

  it("push.ts: the kick-off push's hour", () => {
    expect(demoPushText("shop", { state: "ready", since: LATE }, 3, LATE)!.body).toBe("3 slides for 00:30. Tap to start.");
  });

  it("client-reach.ts: a read is grouped on the board's day", () => {
    const read = (id: number, at: string) => ({ id, at, sessionId: "s", sessionLabel: "AFK-1", kind: "read" as const, what: "Read todo AFK-2", detail: null });
    expect(groupReads([read(2, LATE), read(1, EVENING)]).map((g) => [g.day, g.reads])).toEqual([
      ["2027-06-15", 1],
      ["2027-06-14", 1],
    ]);
  });

  it("approvals.ts: the day a grant was made, as Audit and an approval line name it (AFK-10044)", () => {
    expect(sourceText({ kind: "grant", grantId: "g-1", by: { id: "p-1", name: "Jo Acme" }, at: LATE })).toBe("added by Jo Acme, 15 Jun");
  });

  it("budget-periods.ts: a budget's reset, worded in London's zone by the same formatter", () => {
    const week = { period: "weekly" as const, start: "2027-09-05T23:00:00.000Z", end: "2027-09-12T23:00:00.000Z" };
    expect(budgetResetWords(week)).toBe("Mon 13 Sep");
    expect(untilWords({ period: "daily", start: "2027-09-12T23:00:00.000Z", end: "2027-09-13T23:00:00.000Z" })).toBe("00:00");
  });
});

describe("an agent's line in UTC whatever the process's zone", () => {
  it("wakes.ts: the past-hold wake says a time hold in UTC, and says so, with the process in London's summer", () => {
    process.env.TZ = "Europe/London";
    const hold = { until: { kind: "time" as const, at: LATE }, why: "Every recording fails in its cell.", setAt: "2027-06-14T18:00:00.000Z", setBy: "s-ops" };
    const task = releaseHoldPastTask(PREPARE_RELEASE_WAKE_TASK, { hold, standing: true, incidents: [{ ref: "AFK-1", repoName: "afk", sha: "abcdef1234567", by: "landed" }] });
    expect(task).toContain("Your hold on new releases still stands, set at 2027-06-14 18:00 UTC until Mon 14 Jun, 23:30 UTC.");
  });
});
