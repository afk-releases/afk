import { describe, expect, it } from "vitest";
import { KEPT, keptAveragesOf, projectionReads } from "./projection-reads";
import { keepReading } from "./store/bound/settings";
import { averagesFrom } from "./projection";

const TO = "2026-10-16T16:00:00.000Z";
const EMPTY = { done: [], inboxWaits: [], filerAnswers: [], askStays: [], wakes: [] };

describe("the averages the store keeps, by version (AFK-5795)", () => {
  it("reads back what it kept under this version's key, and never another version's row", async () => {
    const [mine, old, other] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const a = averagesFrom(EMPTY, TO);
    await projectionReads.keepAverages!(mine, a);
    // The unversioned key the first branch of this wrote, and a later version's.
    await keepReading("projection_averages:", old, JSON.stringify(a));
    await keepReading("projection_averages:v999:", other, JSON.stringify(a));

    const found = await projectionReads.keptAverages!([mine, old, other]);
    expect([...found.keys()]).toEqual([mine]);
    expect(found.get(mine)).toEqual(a);
    expect(KEPT).not.toBe("projection_averages:");
  });

  it("leaves out a row that doesn't parse or holds no reading time, so its product's record is read", () => {
    const a = JSON.stringify(averagesFrom(EMPTY, TO));
    const found = keptAveragesOf(new Map([["good", a], ["torn", a.slice(0, 20)], ["null", "null"], ["bare", "{}"]]));
    expect([...found.keys()]).toEqual(["good"]);
  });
});
