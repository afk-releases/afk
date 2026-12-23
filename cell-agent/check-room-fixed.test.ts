import { describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";

/**
 * A check pod no node takes on a cell whose sessions' room is fixed
 * (AFK-14853): on the cell's own pool, where no autoscaler adds a node, its
 * hub hears it waits for room at its first poll, so no new Do takes the room
 * first. On a pool that can add a node, and on a fixed-room cell's checks
 * pool of its own, it waits out the autoscaler's grace as before. The grace
 * is left at its default here, far longer than any case.
 */

// Read at import, so set first: quick polls, and the grace not set.
vi.stubEnv("CELL_CHECK_POLL_MS", "10");
const { Agent, readConfig } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

const CHECKS = { key: "afk.dev-squad.com/checks", value: "fx", arch: "amd64" };
const base = {
  CELL_NAME: "fx",
  CELL_NAMESPACE: "afk-cell-fx",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fx.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fx-client",
  CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "fx" }),
  CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "fx" }),
};
const sessions = JSON.stringify({ memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" });
// One node sized by `sessions.memory` with a reserve and no pool, as the local sample: a fixed room (AFK-14623).
const oneNode = readConfig({ ...base, CELL_SESSIONS: sessions });
const oneNodeWithChecksPool = readConfig({ ...base, CELL_SESSIONS: sessions, CELL_CHECKS_POOL: JSON.stringify(CHECKS) });
// A pool sized by node, which can add one.
const growing = readConfig({ ...base, CELL_SESSIONS: sessions, CELL_POOL_NODE: JSON.stringify({ memory: "57Gi", most: 4 }) });

const client = { id: "c1", slug: "acme", name: "A client" };
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "pnpm test",
  setup: null,
  setupImage: "node:24",
  env: { CI: "1" },
  memoryBytes: 512 * 1024 ** 2,
  cpuMillis: 2000,
  setupMemoryBytes: 512 * 1024 ** 2,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
};
const MADE = "2026-12-23T02:04:22Z";
const PENDING = {
  metadata: { creationTimestamp: MADE },
  status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/1 nodes are available: 1 Insufficient memory" }] },
};
const ENDED = {
  metadata: { creationTimestamp: MADE },
  spec: { nodeName: "node-1" },
  status: {
    phase: "Succeeded",
    containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0, reason: "Completed", startedAt: "2026-12-23T02:05:00Z", finishedAt: "2026-12-23T02:06:00Z" } } }],
  },
};

/** What a check pod Pending for its first `polls` polls, then placed, says to its hub, with the autoscaler saying nothing. */
async function said(cfg: typeof oneNode, polls = 3): Promise<unknown[]> {
  let reads = 0;
  const kube = {
    create: async (_p: string, body: Record<string, any>) => body,
    get: async (p: string) => {
      if (p.startsWith("/apis/scheduling.k8s.io/")) return { metadata: { name: p.split("/").pop() } };
      if (!p.endsWith(`/pods/${args.name}`)) return null;
      return ++reads > polls ? ENDED : PENDING;
    },
    text: async () => "",
    remove: async () => {},
    list: async () => [],
  } as unknown as Kube;
  const agent = new Agent(cfg, kube);
  agent.served.set(client.id, client);
  const out: unknown[] = [];
  agent["call"] = (async (_to: unknown, route: string, body: Record<string, unknown>) => {
    if (route === "/api/cells/agent/progress" && "pod" in body) out.push(body.pod);
    return {};
  }) as never;
  const r = await agent.check(args, "task-1");
  expect(r.error).toBeNull();
  return out;
}

describe("a check pod no node takes where the cell's room is fixed (AFK-14853)", () => {
  it("waits for room from its first poll on the cell's own pool, with no grace for a word that never comes", async () => {
    expect(await said(oneNode)).toEqual(["room", "placed"]);
  });

  it("says nothing before the grace on a pool that can add a node", async () => {
    expect(await said(growing)).toEqual(["placed"]);
  });

  it("says nothing before the grace on a fixed-room cell's checks pool of its own, whose autoscaler's word still comes", async () => {
    expect(await said(oneNodeWithChecksPool)).toEqual(["placed"]);
  });
});
