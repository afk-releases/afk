import { describe, expect, it } from "vitest";
import { BROWSER_ERROR_GROUPS_PER_BUILD } from "../browser-errors";
import type { BrowserErrorEntry } from "./browser-errors";
import { openStore } from "./index";
import { TEST_DB } from "./test-store";

/** Browser errors, stored grouped (AFK-2872). */
const entry = (over: Partial<BrowserErrorEntry> = {}): BrowserErrorEntry => ({
  kind: "window",
  name: "TypeError",
  message: "x is undefined",
  stack: "TypeError: x is undefined\n    at Pane (https://b.example/_next/c.js:1:2)",
  digest: null,
  route: "/todos/[ref]",
  build: "b1",
  serverBuild: "b1",
  viewport: "desktop",
  hidden: false,
  automated: false,
  ...over,
});

describe("browser_errors", () => {
  it("counts ten throws of one fault in one group", async () => {
    const store = openStore(TEST_DB);
    for (let i = 0; i < 10; i++) await store.recordBrowserError(entry({ hidden: i < 3, serverBuild: i < 2 ? "b2" : "b1" }));
    const groups = await store.browserErrorGroups({ build: "b1" });
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ count: 10, hiddenCount: 3, behindCount: 2, kind: "window", automated: false });
    expect(groups[0].sampleMessage).toBe("x is undefined");
  });

  it("counts one fault naming ten different UUIDs in one group", async () => {
    const store = openStore(TEST_DB);
    for (let i = 0; i < 10; i++) {
      await store.recordBrowserError(entry({ message: `no todo ${crypto.randomUUID()}` }));
    }
    const groups = await store.browserErrorGroups({ build: "b1" });
    expect(groups.map((g) => g.count)).toEqual([10]);
  });

  it("keeps people's and automated browsers' throws apart, and each kind and route apart", async () => {
    const store = openStore(TEST_DB);
    await store.recordBrowserError(entry());
    await store.recordBrowserError(entry({ automated: true }));
    await store.recordBrowserError(entry({ kind: "rejection" }));
    await store.recordBrowserError(entry({ route: "/inbox" }));
    expect(await store.browserErrorGroups({ build: "b1" })).toHaveLength(4);
  });

  it("holds a build at 500 groups, counting the rest in its overflow row for each kind of browser", async () => {
    const store = openStore(TEST_DB);
    for (let i = 0; i < BROWSER_ERROR_GROUPS_PER_BUILD; i++) {
      await store.recordBrowserError(entry({ name: `E${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}` }));
    }
    // Two at once at the cap: neither takes a 501st place.
    await Promise.all([
      store.recordBrowserError(entry({ name: "Late" })),
      store.recordBrowserError(entry({ name: "Later" })),
    ]);
    await store.recordBrowserError(entry({ name: "Latest", automated: true }));
    // A group already held still counts in itself.
    await store.recordBrowserError(entry({ name: "EAA" }));
    // Another build has its own 500.
    await store.recordBrowserError(entry({ build: "b2", name: "Late" }));

    const groups = await store.browserErrorGroups({ build: "b1" });
    expect(groups.filter((g) => g.kind !== "overflow")).toHaveLength(BROWSER_ERROR_GROUPS_PER_BUILD);
    const overflow = groups.filter((g) => g.kind === "overflow");
    expect(overflow.map((g) => [g.automated, g.count]).sort()).toEqual([
      [false, 2],
      [true, 1],
    ]);
    expect(overflow.every((g) => g.sampleMessage === null && g.sampleStack === null)).toBe(true);
    expect(groups.find((g) => g.name === "EAA")?.count).toBe(2);
    expect((await store.browserErrorGroups({ build: "b2" })).map((g) => g.kind)).toEqual(["window"]);
  });

  it("deletes the groups last seen before a cutoff, and keeps the rest", async () => {
    const store = openStore(TEST_DB);
    await store.recordBrowserError(entry({ name: "Old", at: "2026-09-01T00:00:00.000Z" }));
    await store.recordBrowserError(entry({ name: "Seen again", at: "2026-09-01T00:00:00.000Z" }));
    await store.recordBrowserError(entry({ name: "Seen again", at: "2026-10-20T00:00:00.000Z" }));
    expect(await store.deleteBrowserErrorsBefore("2026-10-01T00:00:00.000Z")).toBe(1);
    expect((await store.browserErrorGroups()).map((g) => g.name)).toEqual(["Seen again"]);
  });
});
