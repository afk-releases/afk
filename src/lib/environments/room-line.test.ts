import { beforeEach, describe, expect, it } from "vitest";
import { aheadOf, callAheadOf, clearLines, GONE_REFUSED_MS, heldFor, joinLine, KEEP_PLACE_MS, keepParked, leaveLine, MET_COUNTS_MS, metPlace, placeOf, placeWords, sweepAheadOf } from "./room-line";

/**
 * The line for room in a cell (AFK-5080): ordered by first ask, a place
 * kept for a while after a call gives up waiting, and given up once let in.
 */

beforeEach(() => clearLines());

describe("the line for room in a cell (AFK-5080)", () => {
  it("orders asks by when each first asked, and counts the needs ahead", () => {
    expect(joinLine("cell-1", "session:a", 5, 0)).toBe(0);
    joinLine("cell-1", "session:b", 4, 10);
    joinLine("cell-2", "session:x", 9, 5);
    expect(aheadOf("cell-1", "session:a", 20)).toMatchObject({ places: 0, need: 0 });
    expect(aheadOf("cell-1", "session:b", 20)).toMatchObject({ places: 1, need: 5 });
    // One not in the line has everyone ahead of it.
    expect(aheadOf("cell-1", "session:z", 20)).toMatchObject({ places: 2, need: 9 });
  });

  it("keeps a refused call's place for its while, and gives it up once let in", () => {
    joinLine("cell-1", "session:a", 5, 0);
    joinLine("cell-1", "session:b", 5, 1);
    leaveLine("cell-1", "session:a", false, 100);
    // a asks again within the while: its first ask still counts.
    expect(joinLine("cell-1", "session:a", 5, 100 + KEEP_PLACE_MS - 1)).toBe(0);
    expect(aheadOf("cell-1", "session:b", 100 + KEEP_PLACE_MS - 1).places).toBe(1);
    leaveLine("cell-1", "session:a", true, 100 + KEEP_PLACE_MS);
    expect(aheadOf("cell-1", "session:b", 100 + KEEP_PLACE_MS).places).toBe(0);
  });

  it("drops a kept place once its while is over, but never while a call of its holder waits", () => {
    joinLine("cell-1", "session:a", 5, 0);
    joinLine("cell-1", "session:b", 5, 1);
    leaveLine("cell-1", "session:a", false, 0);
    expect(aheadOf("cell-1", "session:b", KEEP_PLACE_MS).places).toBe(0);
    // b waits on past the while: its place stays.
    joinLine("cell-1", "session:c", 5, KEEP_PLACE_MS * 3);
    expect(aheadOf("cell-1", "session:c", KEEP_PLACE_MS * 3).places).toBe(1);
  });

  it("has a call wait behind only the places that stand: a call waiting, or a holder parked unmet (AFK-10768)", () => {
    // a parked, b refused and gone, c calling, d the call that asks.
    keepParked("cell-1", [{ who: "session:a", need: 5, since: 0 }], 10);
    joinLine("cell-1", "session:b", 4, 1);
    leaveLine("cell-1", "session:b", false, 2);
    joinLine("cell-1", "session:c", 3, 3);
    joinLine("cell-1", "session:d", 3, 4);
    expect(callAheadOf("cell-1", "session:d", 20)).toMatchObject({ places: 2, need: 8 });
    // a's wait is met: it gives way to d, keeping its first ask.
    metPlace("cell-1", "session:a", 20);
    expect(callAheadOf("cell-1", "session:d", 20)).toMatchObject({ places: 1, need: 3 });
    expect(placeOf("cell-1", "session:a", 20)).toEqual({ need: 5, since: 0 });
    // Every place ahead still counts in aheadOf, and in the park sweep's reading on the tick that met a.
    expect(aheadOf("cell-1", "session:d", 20)).toMatchObject({ places: 3, need: 12 });
    expect(sweepAheadOf("cell-1", "session:d", 20)).toMatchObject({ places: 3, need: 12 });
    // a calls again: it stands at its old place, ahead of d.
    joinLine("cell-1", "session:a", 5, 30);
    expect(callAheadOf("cell-1", "session:d", 30)).toMatchObject({ places: 2, need: 8 });
    // Refused again, a gives way until the sweep names it parked once more.
    leaveLine("cell-1", "session:a", false, 40);
    expect(callAheadOf("cell-1", "session:d", 40)).toMatchObject({ places: 1, need: 3 });
    keepParked("cell-1", [{ who: "session:a", need: 5, since: 0 }], 50);
    expect(callAheadOf("cell-1", "session:d", 50)).toMatchObject({ places: 2, need: 8 });
  });

  it("has a parked wait judged behind every place ahead but one met on an earlier tick or a refused call gone a while (AFK-11645)", () => {
    // a parked, b refused, c calling, d the parked wait judged.
    keepParked("cell-1", [{ who: "session:a", need: 5, since: 0 }], 10);
    joinLine("cell-1", "session:b", 4, 1);
    leaveLine("cell-1", "session:b", false, 2);
    joinLine("cell-1", "session:c", 3, 3);
    keepParked("cell-1", [{ who: "session:d", need: 3, since: 4 }], 10);
    metPlace("cell-1", "session:a", 20);
    expect(sweepAheadOf("cell-1", "session:d", 20 + MET_COUNTS_MS - 1)).toMatchObject({ places: 3, need: 12 });
    // A tick later a no longer counts; b counts until it has been gone a while.
    expect(sweepAheadOf("cell-1", "session:d", 20 + MET_COUNTS_MS)).toMatchObject({ places: 2, need: 7 });
    expect(sweepAheadOf("cell-1", "session:d", 2 + GONE_REFUSED_MS)).toMatchObject({ places: 1, need: 3 });
    // Calling or parked again, each stands once more.
    joinLine("cell-1", "session:a", 5, 2 + GONE_REFUSED_MS);
    keepParked("cell-1", [{ who: "session:b", need: 4, since: 1 }], 2 + GONE_REFUSED_MS);
    expect(sweepAheadOf("cell-1", "session:d", 2 + GONE_REFUSED_MS)).toMatchObject({ places: 3, need: 12 });
  });

  it("tells a refused call its place, and how long a holder has held its own", () => {
    expect(placeWords(0)).toBe("You are first in line for its room, and keep that place for 30 minutes: call again now to go on waiting from it, or park on wait_for({ room: true }) to be revived when your turn comes");
    expect(placeWords(1)).toMatch(/^You are second in line/);
    expect(placeWords(12)).toMatch(/^You are number 13 in line/);
    const now = Date.parse("2026-11-16T16:00:00Z");
    expect(heldFor({ createdAt: "2026-11-16T15:59:30Z" }, now)).toBe("0 min");
    expect(heldFor({ createdAt: null, startedAt: "2026-11-16T12:30:00Z" }, now)).toBe("3 h 30 min");
    expect(heldFor({ createdAt: null, startedAt: null }, now)).toBeNull();
  });
});

describe("one line for the route and the clock (Verification standard 2.15)", () => {
  it("is read by a second copy of the module, as a tool call and the park sweep load it in two bundles", async () => {
    const { vi } = await import("vitest");
    const first = await import("./room-line");
    first.joinLine("cell-1", "session:a", 5, 0);
    vi.resetModules();
    const second = await import("./room-line");
    expect(second).not.toBe(first);
    expect(second.placeOf("cell-1", "session:a", 1)).toEqual({ need: 5, since: 0 });
    expect(second.aheadOf("cell-1", "session:b", 1)).toMatchObject({ places: 1, need: 5 });
    second.clearLines();
    expect(first.placeOf("cell-1", "session:a", 1)).toBeNull();
  });
});
