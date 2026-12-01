import { describe, expect, it } from "vitest";
import type { MainCounts } from "../domain/code-health";
import { openStore } from "./index";
import { TEST_DB } from "./test-store";

/** The daily readings of each repo at main (AFK-11278): marked running, then kept or failed, with the failures in a row that space the next try. */

const counts: MainCounts = {
  filesRead: 10,
  filesUnread: 2,
  functionsRead: 40,
  functionsPast: 3,
  filesPast: 1,
  changedWithFindings: 2,
  filesWithFindings: 3,
  hotspots: [{ path: "a.ts", functions: 2, ownFigures: 1, landings: 4 }],
  peakBytes: 188 * 1024 ** 2,
};

describe("code_health_readings", () => {
  it("counts failures in a row, resets them on a kept reading, and reads each repo's newest", async () => {
    const store = openStore(TEST_DB);
    const at = (h: number) => new Date(Date.UTC(2026, 10, 27, h)).toISOString();
    const run = async (id: string, h: number, repo = "app") => store.startMainReading({ id, productId: "p", repo, at: at(h) });
    await run("r1", 0);
    await store.failMainReading("r1", at(0), "no room", null);
    await run("r2", 1);
    await store.failMainReading("r2", at(1), "no room again", "abc");
    await run("r3", 3);
    await store.keepMainReading("r3", at(3), "def", counts);
    await run("r4", 4);
    await store.failMainReading("r4", at(4), "pod killed");
    // A reading in the same millisecond as another still counts on from the one before it.
    await run("r5", 4);
    await store.failMainReading("r5", at(4), "pod killed again");
    await run("other", 5, "site");

    const rows = await store.mainReadings("p", at(0));
    expect(rows.map((r) => [r.id, r.state, r.failures])).toEqual([
      ["other", "running", 0],
      ["r5", "failed", 2],
      ["r4", "failed", 1],
      ["r3", "read", 0],
      ["r2", "failed", 2],
      ["r1", "failed", 1],
    ]);
    expect(rows.find((r) => r.id === "r3")).toMatchObject({ sha: "def", startedAt: at(3), endedAt: at(3), counts });
    expect(rows.find((r) => r.id === "r2")).toMatchObject({ sha: "abc", why: "no room again" });
    expect((await store.latestMainReadings()).map((r) => r.id).sort()).toEqual(["other", "r5"]);
  });

  it("leaves a reading already settled as it was, as a stale mark failed before its job came back", async () => {
    const store = openStore(TEST_DB);
    await store.startMainReading({ id: "s", productId: "p", repo: "app", at: "2026-11-27T00:00:00.000Z" });
    await store.failMainReading("s", "2026-11-27T00:30:00.000Z", "stale");
    await store.keepMainReading("s", "2026-11-27T00:31:00.000Z", "late", counts);
    expect(await store.latestMainReadings()).toMatchObject([{ id: "s", state: "failed", why: "stale", failures: 1, sha: null }]);
  });
});
