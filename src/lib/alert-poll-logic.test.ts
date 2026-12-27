import { describe, expect, it } from "vitest";
import { ALERT_PERSISTENCE_MS, episodeWorked, isPersistentBad, needsWake, recoveryHearer, turnHeardEnds, wakeLost, wakeState } from "./alert-poll-logic";
import type { AlertGroupStateRow } from "./store/alert-poll";

const NOW = new Date("2026-09-22T12:00:00.000Z");

function row(over: Partial<AlertGroupStateRow> = {}): AlertGroupStateRow {
  return {
    id: 1,
    sourceId: 1,
    groupKey: "Platform/capacity",
    label: "capacity",
    state: "ok",
    consecutiveBadReads: 0,
    firstBadAt: null,
    lastReadAt: NOW.toISOString(),
    details: null,
    lastWokenState: null,
    lastWokenAt: null,
    wokenSessionId: null,
    toldSessionId: null,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    ...over,
  };
}

describe("isPersistentBad", () => {
  it("is false for an ok reading, whatever its history", () => {
    expect(isPersistentBad(row({ state: "ok", consecutiveBadReads: 5 }), NOW)).toBe(false);
  });

  it("is false for a single bad reading well within the window — a real transient", () => {
    const firstBadAt = new Date(NOW.getTime() - 10_000).toISOString(); // 10s ago, like the provisioning-reload retry
    expect(isPersistentBad(row({ state: "bad", consecutiveBadReads: 1, firstBadAt }), NOW)).toBe(false);
  });

  it("is true on the second consecutive bad reading, however close together", () => {
    const firstBadAt = new Date(NOW.getTime() - 1_000).toISOString();
    expect(isPersistentBad(row({ state: "bad", consecutiveBadReads: 2, firstBadAt }), NOW)).toBe(true);
  });

  it("is true once the streak has held the full persistence window, even on the first counted read", () => {
    const firstBadAt = new Date(NOW.getTime() - ALERT_PERSISTENCE_MS).toISOString();
    expect(isPersistentBad(row({ state: "bad", consecutiveBadReads: 1, firstBadAt }), NOW)).toBe(true);
  });

  it("is false just short of the persistence window with only one read", () => {
    const firstBadAt = new Date(NOW.getTime() - ALERT_PERSISTENCE_MS + 1_000).toISOString();
    expect(isPersistentBad(row({ state: "bad", consecutiveBadReads: 1, firstBadAt }), NOW)).toBe(false);
  });
});

describe("needsWake", () => {
  it("does not wake on a transient bad reading", () => {
    const firstBadAt = new Date(NOW.getTime() - 10_000).toISOString();
    expect(needsWake(row({ state: "bad", consecutiveBadReads: 1, firstBadAt }), NOW)).toBe(false);
  });

  it("wakes once a bad reading turns persistent and was never told before", () => {
    const firstBadAt = new Date(NOW.getTime() - 1_000).toISOString();
    expect(needsWake(row({ state: "bad", consecutiveBadReads: 2, firstBadAt, lastWokenState: null }), NOW)).toBe(
      true,
    );
  });

  it("does not wake again for a persistent-bad group already woken bad and unchanged", () => {
    const firstBadAt = new Date(NOW.getTime() - 1_000).toISOString();
    expect(
      needsWake(row({ state: "bad", consecutiveBadReads: 2, firstBadAt, lastWokenState: "bad" }), NOW),
    ).toBe(false);
  });

  it("wakes on recovery, immediately, once it was woken bad before", () => {
    expect(needsWake(row({ state: "ok", lastWokenState: "bad" }), NOW)).toBe(true);
  });

  it("does not wake on an ok reading nobody was ever told was bad", () => {
    expect(needsWake(row({ state: "ok", lastWokenState: null }), NOW)).toBe(false);
  });

  it("does not wake again once the recovery has already been told", () => {
    expect(needsWake(row({ state: "ok", lastWokenState: "ok" }), NOW)).toBe(false);
  });
});

describe("wakeLost and wakeState (AFK-4468)", () => {
  const ended = (id: string) => id === "gone";

  it("is lost only while the mark names a session that has ended", () => {
    expect(wakeLost(row({ wokenSessionId: "gone" }), ended)).toBe(true);
    expect(wakeLost(row({ wokenSessionId: "live" }), ended)).toBe(false);
    expect(wakeLost(row({ wokenSessionId: null }), ended)).toBe(false);
  });

  it("sends a lost bad wake again as bad, though the group reads ok now", () => {
    expect(wakeState(row({ state: "ok", lastWokenState: "bad" }), NOW, true)).toBe("bad");
  });

  it("sends a lost ok wake with the state that needs a wake, else as it was", () => {
    const persistent = row({ state: "bad", consecutiveBadReads: 2, lastWokenState: "ok" });
    expect(wakeState(persistent, NOW, true)).toBe("bad");
    const transient = row({ state: "bad", consecutiveBadReads: 1, firstBadAt: NOW.toISOString(), lastWokenState: "ok" });
    expect(wakeState(transient, NOW, true)).toBe("ok");
  });

  it("marks a group that needs a wake, and was not lost, with its state", () => {
    expect(wakeState(row({ state: "ok", lastWokenState: "bad" }), NOW, false)).toBe("ok");
  });
});

describe("recoveryHearer (AFK-8902)", () => {
  const ended = (id: string) => id === "gone";

  it("is the live session told of the bad, for its recovery", () => {
    expect(recoveryHearer(row({ state: "ok", lastWokenState: "bad", toldSessionId: "live" }), false, ended)).toBe("live");
  });

  it("is none once that session has ended, for a lost resend, a bad, or an ok told ok", () => {
    expect(recoveryHearer(row({ state: "ok", lastWokenState: "bad", toldSessionId: "gone" }), false, ended)).toBeNull();
    expect(recoveryHearer(row({ state: "ok", lastWokenState: "bad", toldSessionId: "live", wokenSessionId: "live" }), true, ended)).toBeNull();
    expect(recoveryHearer(row({ state: "bad", consecutiveBadReads: 2, lastWokenState: "ok", toldSessionId: "live" }), false, ended)).toBeNull();
    expect(recoveryHearer(row({ state: "ok", lastWokenState: "ok", toldSessionId: "live" }), false, ended)).toBeNull();
    expect(recoveryHearer(row({ state: "ok", lastWokenState: "bad" }), false, ended)).toBeNull();
  });
});

describe("episodeWorked (AFK-11509)", () => {
  const start = "2026-11-28T08:41:21.000Z";

  it("is true where every end's last write came a write or more before the start, or there were none", () => {
    expect(episodeWorked(start, ["2026-11-28T08:35:36.427Z", "2026-11-28T08:36:55.452Z"], 60_000)).toBe(true);
    expect(episodeWorked(start, ["2026-11-28T08:40:21.000Z"], 60_000)).toBe(true);
    expect(episodeWorked(start, [], 60_000)).toBe(true);
  });

  it("is false where an end's last write came within a write of the start, or after it", () => {
    expect(episodeWorked(start, ["2026-11-28T08:36:55.452Z", "2026-11-28T08:40:21.001Z"], 60_000)).toBe(false);
    expect(episodeWorked(start, ["2026-11-28T08:45:00.000Z"], 60_000)).toBe(false);
  });
});

describe("turnHeardEnds (AFK-13281)", () => {
  const ends = ["2026-12-06T04:27:33.528Z", "2026-12-06T04:38:09.376Z"];

  it("is true where the turn ended a write or more after the last end's last write", () => {
    expect(turnHeardEnds("2026-12-06T04:39:09.376Z", ends, 60_000)).toBe(true);
    expect(turnHeardEnds("2026-12-06T04:45:37.440Z", ends, 60_000)).toBe(true);
  });

  it("is false where the turn ended within a write of the last end, where no turn ended, where no end is read, or where an end came after the turn", () => {
    expect(turnHeardEnds("2026-12-06T04:39:09.375Z", ends, 60_000)).toBe(false);
    expect(turnHeardEnds(null, ends, 60_000)).toBe(false);
    expect(turnHeardEnds("2026-12-06T04:45:37.440Z", [], 60_000)).toBe(false);
    expect(turnHeardEnds("2026-12-06T04:45:37.440Z", [...ends, "2026-12-06T04:46:10.000Z"], 60_000)).toBe(false);
  });
});
