// The kill switch's gateway step across bundles (AFK-2339): the engagement
// watches for a quiet cell's report through one copy of cells/coordinator.ts,
// and the agent's poll route serves that report through its own copy, as
// they do on a hub, so the watchers live on globalThis. A file of its own,
// since vi.resetModules gives every module after it a second copy.

import { afterEach, describe, expect, it, vi } from "vitest";
import { addCell, forgetCell } from "./store/bound/cells";
import { latestKillSwitchAct, recordKillSwitchAct } from "./store/bound/kill-switch";
import { hello, poll } from "./cells/coordinator";
import { ordersDigest } from "./cells/gateway-applied";
import type { CellOrders, CellSessionReport } from "./cells/types";
import { carryOut, cellActs, killSwitchEngaged, releaseKillSwitch, type KillSwitchActs } from "./kill-switch";
import type { Actor } from "./domain/jobs";

const ada: Actor = { id: "person-ada", name: "Ada Okafor" };
const cells: string[] = [];

afterEach(async () => {
  if (await killSwitchEngaged()) await releaseKillSwitch({ person: ada, why: "test over" });
  for (const id of cells.splice(0)) await forgetCell(id);
});

const sessions = (gateway: Record<string, unknown> = {}): CellSessionReport => ({
  budget: { memoryBytes: 1, reserveBytes: 0 },
  server: "",
  sandboxes: [],
  gateway: { host: "afk-gateway.cell.svc.cluster.local", ...gateway },
});

/** Its agent's poll, as the hub's clock read it `agoMs` before now. */
async function pollAgo(id: string, agoMs: number, report: CellSessionReport): Promise<CellOrders> {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now - agoMs);
  try {
    return (await poll(id, 0, report)) as CellOrders;
  } finally {
    clock.mockRestore();
  }
}

describe("a quiet gateway cell's report through the poll route's own bundle", () => {
  it("turns the gateway step held, timed to it", async () => {
    const id = `bundles-${Date.now().toString(36)}`;
    cells.push(id);
    await addCell(id, "Cell through the route");
    await hello(id, {
      name: "Cell through the route",
      provider: null,
      cluster: null,
      poolType: null,
      sessionBudget: 2,
      chartVersion: "0.2.160",
      agentVersion: "test",
      architectures: ["arm64"],
      environments: null,
      gatewayConfig: { bytes: 1, largest: "lds.yaml", largestBytes: 1, at: "2026-11-21T00:00:00.000Z" },
    });
    // Its agent polled a minute and a half ago, running nothing, and has said nothing since.
    const before = (await pollAgo(id, 90_000, sessions())).gateway!;
    await pollAgo(id, 89_000, sessions({ applied: ordersDigest(before) }));
    const a = (await recordKillSwitchAct({ act: "engage", person: ada, why: "a poll in another bundle" }))!;
    const since = Math.min(Date.parse(a.at), Date.now());
    const line: KillSwitchActs = {
      live: async () => [],
      stop: async () => {},
      stopResearch: async () => 0,
      ...(await cellActs()),
    };
    const steps = await carryOut(a, line, 200);
    expect(steps.map((s) => s.held)).toEqual([false, true, true]);

    // The poll route's own copy of coordinator.ts, apart from the one the engagement watches through.
    vi.resetModules();
    const route = await import("./cells/coordinator");
    expect(route.poll).not.toBe(poll);
    const stop = ((await route.poll(id, 0, sessions({ applied: ordersDigest(before) }))) as CellOrders).gateway!;
    expect(stop.stopped).toBe(true);
    const reportedAt = Date.now();
    await route.poll(id, 0, sessions({ applied: ordersDigest(stop) }));
    await vi.waitFor(async () => expect((await latestKillSwitchAct())!.steps[0].held).toBe(true));
    const gw = (await latestKillSwitchAct())!.steps[0];
    expect(gw.ms).toBeGreaterThanOrEqual(reportedAt - since);
    expect(gw.note).toMatch(new RegExp(`read by what its agent applied on ${id}$`));
  });
});
