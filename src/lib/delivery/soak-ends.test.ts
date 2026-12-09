import { describe, expect, it } from "vitest";
import { reportLines } from "../../../scripts/soak-load-script.mjs";
import { readLoadReport } from "../load-spec";
import { makeRules } from "../redaction";
import { claimSoakEvent, endSoakEvent, soakEventsOf } from "../store/bound/soak-events";
import type { SoakEndReport } from "../store/soak-events";
import { stagingFreedTask } from "../wakes";
import { readingLines } from "./soak";
import { endWords } from "./soak-ends";
import { keptEnds } from "./soak-runs";

/**
 * A staging crash's figures from the place's own store to the ops manager's
 * words (AFK-13579): `GET /api/status/soak`'s ends, printed by afk's load as
 * `afk-soak: end` lines, read into the run's report, kept with the run in
 * `soak_events` with its error read against afk's redaction, and named
 * beneath the `soak:crashes` line the *Staging freed* wake lists.
 */

const MiB = 2 ** 20;
const SECRET = "fixture-lease-password-value";
const AT = new Date("2026-12-09T17:00:00.000Z");

const end = (over: Partial<SoakEndReport> = {}): SoakEndReport => ({
  holder: "afk-hub-tf4n4/1/abcd1234",
  role: "leader",
  foundAt: "2026-12-09T16:39:12.443Z",
  lastAt: "2026-12-09T16:38:40.100Z",
  cgBytes: 594 * MiB,
  cgMax: 2048 * MiB,
  rssBytes: 700 * MiB,
  heapBytes: 276 * MiB,
  heapLimit: 1116 * MiB,
  liveHeapBytes: 210 * MiB,
  leaseFailedAt: "2026-12-09T16:38:30.000Z",
  leaseError: `renewal refused for ${SECRET}`,
  ...over,
});

describe("a staging crash's figures, from the place's store to the Staging freed wake (AFK-13579)", () => {
  it("carries each end from a load run's report into the hub's record and the wake's words, its error redacted", async () => {
    const output = ["soak-load: filed FIX-1", ...reportLines(2, { memoryMib: 545, crashes: 1, ends: [end()], stalls: 0 })].join("\n");
    const report = readLoadReport(output);
    expect(report.ends).toEqual([end()]);

    const productId = `p-${Math.random()}`;
    const e = (await claimSoakEvent({ productId, target: "stg", version: "v1", kind: "load", round: 1 }))!;
    await endSoakEvent(e.id, { state: "passed", ...report, ends: keptEnds(report.ends, makeRules([[SECRET, "fixture key"]])) });
    const [kept] = await soakEventsOf(productId, "stg", "v1");
    expect(kept.ends).toHaveLength(1);
    expect(kept.ends![0]).toMatchObject({ holder: end().holder, role: "leader", cgBytes: 594 * MiB, heapBytes: 276 * MiB, liveHeapBytes: 210 * MiB });
    expect(kept.ends![0].leaseError).not.toContain(SECRET);
    expect(kept.ends![0].leaseError).toMatch(/^renewal refused for \[redacted/);

    const crashes = readingLines({ events: [kept], floorMs: 3_600_000, where: "stg", loadWhy: null, restartsOwed: false, at: AT }).find((l) => l.item.key === "soak:crashes")!;
    expect(crashes.item.label).toBe("crashes: 1 on stg");
    expect(crashes.item.detail).toEqual(["after round 1: 1", `after round 1, ${endWords(kept.ends![0])}`]);
    expect(crashes.item.detail![1]).toContain(
      "the leader afk-hub-tf4n4/1/abcd1234 ended with no stop mark after its last write at 2026-12-09 16:38:40 UTC, found by the process after it at 2026-12-09 16:39:12 UTC: working set 594 MiB of 2048 MiB, RSS 700 MiB, heap 276 MiB of 1116 MiB, live heap 210 MiB; last lease failure at 2026-12-09 16:38:30 UTC: renewal refused for [redacted",
    );

    const free = { staging: "stg", version: "df3dfbff93f4", line: "soak:crashes", why: "crashes: 1 on stg", detail: crashes.item.detail!, at: AT.toISOString(), placed: null };
    const words = stagingFreedTask({ productName: "Acme", steps: [{ staging: "stg", next: "prd", nextTookAt: null, cap: null, fresh: [free], frees: [free] }] });
    expect(words).toContain(`  - after round 1, the leader afk-hub-tf4n4/1/abcd1234 ended with no stop mark after its last write at 2026-12-09 16:38:40 UTC`);
    expect(words).not.toContain(SECRET);
  });

  it("names each end once, beneath the first run that showed it", async () => {
    const productId = `p-${Math.random()}`;
    const one = (await claimSoakEvent({ productId, target: "stg", version: "v1", kind: "load", round: 1 }))!;
    const two = (await claimSoakEvent({ productId, target: "stg", version: "v1", kind: "load", round: 2 }))!;
    const later = end({ holder: "afk-hub-tf4n4/2/ef567890", lastAt: "2026-12-09T16:55:00.000Z", leaseFailedAt: null, leaseError: null, heapBytes: null, heapLimit: null, liveHeapBytes: null });
    await endSoakEvent(one.id, { state: "passed", load: 2, memoryMib: 500, crashes: 1, stalls: 0, ends: [end()] });
    await endSoakEvent(two.id, { state: "passed", load: 2, memoryMib: 500, crashes: 2, stalls: 0, ends: [end(), later] });
    const crashes = readingLines({ events: await soakEventsOf(productId, "stg", "v1"), floorMs: 3_600_000, where: "stg", loadWhy: null, restartsOwed: false, at: AT }).find((l) => l.item.key === "soak:crashes")!;
    expect(crashes.item.detail).toEqual([
      "after round 1: 1",
      `after round 1, ${endWords(end())}`,
      "after round 2: 1",
      "after round 2, the leader afk-hub-tf4n4/2/ef567890 ended with no stop mark after its last write at 2026-12-09 16:55:00 UTC, found by the process after it at 2026-12-09 16:39:12 UTC: working set 594 MiB of 2048 MiB, RSS 700 MiB; no lease failure in its last row",
    ]);
  });

  it("keeps a run that gave no ends apart from one that gave none counted, and an older run's row as none given", async () => {
    // A board before AFK-13579 gives no `ends`: the script prints no line, and the report reads none given.
    expect(readLoadReport(reportLines(1, { memoryMib: 500, crashes: 0, stalls: 0 }).join("\n")).ends).toBeNull();
    expect(readLoadReport(reportLines(1, { memoryMib: 500, crashes: 0, ends: [], stalls: 0 }).join("\n")).ends).toEqual([]);
    const productId = `p-${Math.random()}`;
    const e = (await claimSoakEvent({ productId, target: "stg", version: "v1", kind: "load", round: 1 }))!;
    await endSoakEvent(e.id, { state: "passed", load: 2, memoryMib: 500, crashes: 1, stalls: 0 });
    const [kept] = await soakEventsOf(productId, "stg", "v1");
    expect(kept.ends).toBeNull();
    const crashes = readingLines({ events: [kept], floorMs: 3_600_000, where: "stg", loadWhy: null, restartsOwed: false, at: AT }).find((l) => l.item.key === "soak:crashes")!;
    expect(crashes.item.detail).toEqual(["after round 1: 1"]);
  });
});
