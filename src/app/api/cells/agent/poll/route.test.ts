import { afterEach, describe, expect, it, vi } from "vitest";
import { DO_SESSION, pooledAgent, pooledEnv } from "../../../../../../cell-agent/pooled-cell.fixture";
import type { Placement } from "@/lib/cells/sessions";
import type { CellSessionReport } from "@/lib/cells/types";

/**
 * A pooled cell's poll, read by the route as a hub reads it (AFK-2014): the
 * agent's own report, through JSON and the route's reader, reaches admission
 * by node (AFK-1292). The poll's store and long hold are stood in for; it
 * reports what it was given, as `poll` does first.
 */

vi.mock("@/lib/cells/http", async () => {
  const { NextResponse } = await import("next/server");
  return {
    agentCell: async (req: Request) => ({ cellId: req.headers.get("x-cell") ?? "cell-1" }),
    body: async (req: Request) => req.json(),
    refused: (status: number, error: string) => NextResponse.json({ error }, { status }),
  };
});
vi.mock("@/lib/cells/coordinator", () => ({
  askCell: async () => ({}),
  poll: async (cellId: string, _hold: number | undefined, sessions?: CellSessionReport) => {
    if (sessions) (await import("@/lib/cells/sessions")).reportSessions(cellId, sessions);
    return { clients: [] };
  },
}));

const { POST } = await import("./route");
const { admit, cellPools, clampedSize, neverHeld, released, sizeFor, warmPoolFor } = await import("@/lib/cells/sessions");

async function pollFrom(cellId: string, env = pooledEnv()) {
  const sessions = await pooledAgent(env).sessionReport();
  const res = await POST(new Request("http://hub/api/cells/agent/poll", { method: "POST", headers: { "x-cell": cellId }, body: JSON.stringify({ sessions }) }));
  expect(res.status).toBe(200);
}

const placement = (sessionId: string, cellId: string): Placement => ({
  sessionId,
  cellId,
  cellName: "the fixture cell",
  clientId: "c1",
  clientSlug: "personal",
  productId: "p",
  productSlug: "afk",
  job: "do",
  size: sizeFor("do", "afk"),
  warm: warmPoolFor("do", "afk"),
});

describe("a pooled cell's poll", () => {
  afterEach(() => released("d-new"));

  it("admits a Do by node, onto the burst pool, from the pools and places its agent reported", async () => {
    await pollFrom("pooled");
    const pools = cellPools("pooled")!;
    expect(pools).not.toBeNull();
    // The Do it holds waits for a node, and the Do whose pod the quota refused
    // (AFK-4374) has none, so both are counted as unplaced; the conversation is on steady-1.
    expect(pools.burst.unplaced).toHaveLength(2);
    expect([...pools.steady!.onNodes.keys()]).toEqual(["steady-1"]);
    const p = placement("d-new", "pooled");
    expect(await admit(p, undefined, 1_000)).toBe("cold");
    expect(p.pool).toBe("burst");
    expect(DO_SESSION).not.toBe(p.sessionId);
  });

  it("admits a Do no node of its pool can hold at its size, its request clamped at a node (AFK-10860)", async () => {
    // Three nodes of 4 GiB: no node holds a Do's 4.5 GiB, so it asks at most a node's.
    await pollFrom("small", pooledEnv({ memory: "4Gi", most: 3 }));
    const asks = clampedSize("small", "do", sizeFor("do", "afk")).memoryBytes;
    expect(asks).toBeLessThanOrEqual(4 * 1024 ** 3);
    expect(neverHeld("small", "the fixture cell", "do", sizeFor("do", "afk"))).toBeNull();
    await expect(admit({ ...placement("d-new", "small"), size: { ...sizeFor("do", "afk"), memoryBytes: asks } }, undefined, 1_000)).resolves.toBe("cold");
  });
});
