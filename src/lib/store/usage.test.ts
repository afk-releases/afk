import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { TEST_DB } from "./test-store";

describe("the UI usage record (AFK-660)", () => {
  it("counts page views and actions per route, action and viewport", async () => {
    const store = openStore(TEST_DB);
    await store.recordUsage({ kind: "view", route: "/spend", action: "ignored", viewport: "desktop", at: "2026-10-09T10:00:00.000Z" });
    await store.recordUsage({ kind: "view", route: "/spend", action: null, viewport: "desktop", at: "2026-10-09T11:00:00.000Z" });
    await store.recordUsage({ kind: "view", route: "/spend", action: null, viewport: "phone", at: "2026-10-09T11:00:00.000Z" });
    await store.recordUsage({ kind: "action", route: "/backlog", action: "menu: Ice #", viewport: "desktop", at: "2026-10-10T09:00:00.000Z" });

    expect(await store.usageCounts()).toEqual([
      { kind: "view", route: "/spend", action: null, viewport: "desktop", count: 2, firstAt: "2026-10-09T10:00:00.000Z", lastAt: "2026-10-09T11:00:00.000Z" },
      { kind: "action", route: "/backlog", action: "menu: Ice #", viewport: "desktop", count: 1, firstAt: "2026-10-10T09:00:00.000Z", lastAt: "2026-10-10T09:00:00.000Z" },
      { kind: "view", route: "/spend", action: null, viewport: "phone", count: 1, firstAt: "2026-10-09T11:00:00.000Z", lastAt: "2026-10-09T11:00:00.000Z" },
    ]);
    expect(await store.usageCounts({ from: "2026-10-10T00:00:00.000Z" })).toHaveLength(1);
    expect(await store.usageCounts({ to: "2026-10-09T10:30:00.000Z" })).toHaveLength(1);
  });

  it("does not nudge the browser when it writes", async () => {
    let nudges = 0;
    const store = openStore(TEST_DB, { onWrite: () => nudges++ });
    nudges = 0;
    await store.recordUsage({ kind: "view", route: "/", action: null, viewport: "phone" });
    expect(nudges).toBe(0);
  });
});
