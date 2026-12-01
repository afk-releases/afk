// AFK-4735: one outage pushes once, however often the hub restarts during it,
// and however long it is down. The watch's clock keeps each cell's watch in
// the store's settings, and the Inbox push reads the item it takes back up
// as the one that left.

import { beforeAll, describe, expect, it, vi } from "vitest";

const live = vi.hoisted(() => ({ nudge: vi.fn() }));
vi.mock("../live", async (actual) => ({ ...(await actual<typeof import("../live")>()), nudge: live.nudge }));

import { addCell } from "@/lib/store/bound/cells";
import { getSetting } from "@/lib/store/bound/settings";
import type { InboxPayload } from "../domain/activity";
import { EVERYTHING } from "../sight";
import { inboxPushTick, RETURN_MS, WINDOW_MS, type InboxPushWorld } from "../inbox-push";
import { cellStartAlerts, cellStartWatchClock, KEPT_KEY, resetStartWatchForTests, startFailed, startFirstTurn } from "./start-watch";

const T0 = Date.parse("2026-11-03T14:00:00Z");
const min = (m: number) => new Date(T0 + m * 60_000);

let cellId = "";
const notify = vi.fn(async () => 1);
const world: InboxPushWorld = {
  read: async (): Promise<InboxPayload> => ({ items: cellStartAlerts(now.getTime()) }),
  watched: () => false,
  notify,
  close: async () => {},
  sightOf: async () => EVERYTHING,
};
let now = min(0);
async function at(m: number, what: () => Promise<unknown> = async () => {}) {
  now = min(m);
  await what();
}
const watch = async () => { await cellStartWatchClock.tick(now); };
const push = () => inboxPushTick(world, now);

beforeAll(async () => {
  const cell = await addCell("cell-acme", "acme");
  cellId = cell.id;
  resetStartWatchForTests(min(-120).getTime());
  // The push record starts with nothing standing.
  await at(-60, push);
});

describe("a cell-start alert across hub restarts (AFK-4735)", () => {
  it("pushes once for one outage spanning a short restart and one longer than 10 minutes", async () => {
    startFirstTurn(cellId, min(-30).getTime());
    startFailed(cellId, "acme", "s1", "hello", null, min(0).getTime());
    startFailed(cellId, "acme", "s2", "pod", null, min(1).getTime());
    await at(1, watch);
    const [first] = cellStartAlerts(min(1).getTime());
    expect(first.at).toBe(min(-30).toISOString());
    await at(1.5, push);
    await at(1.5 + WINDOW_MS / 60_000, push);
    expect(notify).toHaveBeenCalledOnce();
    expect(await getSetting(KEPT_KEY)).not.toBeNull();

    // A landing restarts the hub: the new leader's push tick runs before its watch's first.
    resetStartWatchForTests(min(20).getTime());
    await at(20, push);
    await at(20.5, watch);
    await at(21, push);
    await at(22, push);
    expect(cellStartAlerts(now.getTime())[0]).toMatchObject({ key: first.key, at: first.at });

    // The hub is down for 30 minutes, longer than the Inbox's return allowance.
    expect(30 * 60_000).toBeGreaterThan(RETURN_MS);
    resetStartWatchForTests(min(52).getTime());
    await at(52, push);
    await at(52.5, watch);
    await at(53, push);
    await at(55, push);
    expect(cellStartAlerts(now.getTime())[0]).toMatchObject({ key: first.key, at: first.at });
    expect(notify).toHaveBeenCalledOnce();

    // It lifts once the cell has recovered for 10 minutes, and its leaving pushes nothing.
    startFirstTurn(cellId, min(56).getTime());
    await at(66, watch);
    await at(66.5, push);
    expect(cellStartAlerts(now.getTime())).toEqual([]);
    expect(notify).toHaveBeenCalledOnce();
  });
});
