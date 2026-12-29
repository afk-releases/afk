import { describe, expect, it } from "vitest";
import { SANDBOXES_KEPT, sessionReport, TRADES_KEPT } from "./session-report";
import { SESSION_PODS_MAX } from "./types";

/** A cell agent's poll body, as the hub reads it (AFK-639, AFK-966, AFK-1070). */
describe("a cell's session report", () => {
  const base = { budget: { memoryBytes: 9, reserveBytes: 4 }, server: "http://agent:8083", sandboxes: [{ session: "s1", job: "explore", mode: "Running", memoryBytes: 2, warm: true }] };

  it("keeps every Sandbox of a cell holding hundreds, Running ones first past the cap, so none goes unjudged (AFK-4339)", () => {
    const suspended = Array.from({ length: 605 }, (_, i) => ({ session: `s${String(i).padStart(4, "0")}`, job: "do", mode: "Suspended", memoryBytes: 2 }));
    const late = { session: "s9999", job: "do", mode: "Running", memoryBytes: 2 };
    expect(sessionReport({ ...base, sandboxes: [...suspended, late] })?.sandboxes.length).toBe(606);
    const over = Array.from({ length: SANDBOXES_KEPT }, (_, i) => ({ session: `x${i}`, job: "do", mode: "Suspended", memoryBytes: 2 }));
    const kept = sessionReport({ ...base, sandboxes: [...over, late] })!.sandboxes;
    expect(kept.length).toBe(SANDBOXES_KEPT);
    expect(kept[0].session).toBe("s9999");
    // How many it reported, counted by the hub, only past the cap (AFK-4375).
    expect(sessionReport({ ...base, sandboxes: [...over, late], pastCap: 1 })!.pastCap).toBe(SANDBOXES_KEPT + 1);
    expect(sessionReport({ ...base, sandboxes: [...suspended, late], pastCap: 9000 })!.pastCap).toBeUndefined();
  });

  it("keeps the listeners Envoy rejected on its gateway's replicas, each reason cut to a line, and drops what isn't one (AFK-10349)", () => {
    const one = { replica: "afk-gateway-7d9-x2", listener: "read-api.github.com", reason: "a regex's RE2 program size\n of 611" };
    const rejected = [one, { ...one, replica: "Not A Pod" }, { ...one, listener: "" }, { ...one, listener: "proxy", reason: "x".repeat(400) }, "afk-gateway-a"];
    const r = sessionReport({ ...base, gateway: { host: "gw", applied: null, rejected } })!;
    expect(r.gateway?.rejected).toEqual([
      { ...one, reason: "a regex's RE2 program size of 611" },
      { ...one, listener: "proxy", reason: "x".repeat(300) },
    ]);
    // An agent from before it says nothing of them.
    expect(sessionReport({ ...base, gateway: { host: "gw", applied: null } })!.gateway?.rejected).toBeUndefined();
  });

  it("keeps each Roles Anywhere trade failing on its gateway, its words cut to a line, and drops what isn't one (AFK-15210)", () => {
    const one = { credential: "c1-claude-a1-crt", account: "a1", why: "getaddrinfo\n EAI_AGAIN", since: "2026-12-24T11:04:00.000Z", live: false };
    const trades = [one, { ...one, credential: "" }, { ...one, why: " " }, { ...one, since: "soon" }, { ...one, account: undefined, live: true }, "c1-key"];
    expect(sessionReport({ ...base, gateway: { host: "gw", applied: null, trades } })!.gateway?.trades).toEqual([
      { ...one, why: "getaddrinfo EAI_AGAIN" },
      { credential: one.credential, why: "getaddrinfo EAI_AGAIN", since: one.since, live: true },
    ]);
    // An agent from before it says nothing of them, and at most 200 are read.
    expect(sessionReport({ ...base, gateway: { host: "gw", applied: null } })!.gateway?.trades).toBeUndefined();
    expect(sessionReport({ ...base, gateway: { host: "gw", applied: null, trades: Array.from({ length: TRADES_KEPT + 1 }, () => one) } })!.gateway?.trades).toHaveLength(TRADES_KEPT);
  });

  it("reads a sessions pod limit the agent derived from its pools, up to SESSION_PODS_MAX (AFK-7852)", () => {
    const pods = [
      { clientId: "c1", limit: 1250, used: 12 },
      { clientId: "c2", limit: SESSION_PODS_MAX, used: SESSION_PODS_MAX },
      { clientId: "c3", limit: SESSION_PODS_MAX + 1, used: 0 },
      { clientId: "c4", limit: 0, used: 0 },
    ];
    expect(sessionReport({ ...base, pods })!.pods).toEqual(pods.slice(0, 2));
  });

  it("keeps why a Sandbox's pod was refused, cut to a line, with when, and drops what isn't one (AFK-4374)", () => {
    const sb = { session: "s1", job: "do", mode: "Running", memoryBytes: 2 };
    const r = sessionReport({ ...base, sandboxes: [{ ...sb, refused: "exceeded  quota:\n afk-cell", refusedAt: 1_700_000_000_000 }, { ...sb, session: "s2", refused: "x".repeat(400) }, { ...sb, session: "s3", refused: 7, refusedAt: "soon" }, { ...sb, session: "s4", refused: "  " }] })!;
    expect(r.sandboxes.map((s) => [s.session, s.refused, s.refusedAt])).toEqual([
      ["s1", "exceeded quota: afk-cell", 1_700_000_000_000],
      ["s2", "x".repeat(300), undefined],
      ["s3", undefined, undefined],
      ["s4", undefined, undefined],
    ]);
  });

  it("keeps what a Sandbox's pod is stuck on, cut to lines, and drops what isn't one (AFK-9570)", () => {
    const sb = { session: "s1", job: "explore", mode: "Running", memoryBytes: 2 };
    const r = sessionReport({
      ...base,
      sandboxes: [
        { ...sb, stuck: { container: "runner", reason: "ErrImagePull", message: "failed  to pull:\n not found", since: "2026-11-23T13:26:02Z" } },
        { ...sb, session: "s2", stuck: { container: "runner", reason: "CrashLoopBackOff", message: "x".repeat(700), since: "later" } },
        { ...sb, session: "s3", stuck: { container: "runner", message: "no reason" } },
        { ...sb, session: "s4", stuck: "ErrImagePull" },
      ],
    })!;
    expect(r.sandboxes.map((s) => [s.session, s.stuck])).toEqual([
      ["s1", { container: "runner", reason: "ErrImagePull", message: "failed to pull: not found", since: "2026-11-23T13:26:02Z" }],
      ["s2", { container: "runner", reason: "CrashLoopBackOff", message: "x".repeat(600), since: null }],
      ["s3", undefined],
      ["s4", undefined],
    ]);
  });

  it("keeps its warm pools and its fence's refusals, so the hub can order pools and show a fence behind", () => {
    const r = sessionReport({ ...base, warm: [{ clientId: "c1", pool: "warm-conversation", ready: 1, total: 2 }], fence: ["warm pools"] });
    expect(r?.warm).toEqual([{ clientId: "c1", pool: "warm-conversation", ready: 1, total: 2 }]);
    expect(r?.fence).toEqual(["warm pools"]);
    expect(r?.sandboxes[0]).toEqual({ session: "s1", job: "explore", mode: "Running", memoryBytes: 2, warm: true });
  });

  it("keeps a sandboxed cell's runtime and its pods' overhead, and reads none from a cell that isn't (AFK-1135)", () => {
    const r = sessionReport({ ...base, budget: { ...base.budget, overheadBytes: 600 }, sandbox: "kata-vm-isolation" });
    expect(r?.budget).toEqual({ memoryBytes: 9, reserveBytes: 4, overheadBytes: 600 });
    expect(r?.sandbox).toBe("kata-vm-isolation");
    expect(sessionReport(base)?.budget).toEqual({ memoryBytes: 9, reserveBytes: 4 });
    expect(sessionReport(base)?.sandbox).toBeNull();
    expect(sessionReport({ ...base, sandbox: "Kata VM; rm" })?.sandbox).toBeNull();
  });

  it("orders no warm pools for an agent that sends none, and drops a pool that isn't one", () => {
    expect(sessionReport(base)?.warm).toBeUndefined();
    expect(sessionReport({ ...base, warm: [{ clientId: "c1", pool: "afk-cell-agent", ready: 1, total: 1 }] })?.warm).toEqual([]);
    expect(sessionReport({ sandboxes: [] })).toBeUndefined();
  });

  it("keeps its sessions' OOM kills, each a session, a container and when, and drops what isn't one (AFK-1291)", () => {
    const kill = { session: "s1", container: "svc-db", at: "2026-10-18T20:05:00Z", limitBytes: 805306368, exitCode: 137, key: "uid/svc-db/x" };
    const r = sessionReport({ ...base, oomKills: [kill, { session: "s1", container: "Bad Name", at: "2026-10-18T20:05:00Z" }, { session: "s1", container: "session", at: "whenever" }] });
    expect(r?.oomKills).toEqual([{ session: "s1", container: "svc-db", at: "2026-10-18T20:05:00.000Z", limitBytes: 805306368, exitCode: 137 }]);
    expect(sessionReport(base)?.oomKills).toBeUndefined();
  });

  it("keeps a pooled cell's pools and each Sandbox's pool, node and wait for one, and drops what isn't one (AFK-1292)", () => {
    const pools = { burst: { nodeBytes: 11, mostNodes: 2, nodes: ["aks-1", "Not A Node"] }, steady: { nodeBytes: 12, mostNodes: 1, nodes: ["steady-1"] } };
    const r = sessionReport({
      ...base,
      budget: { ...base.budget, pools },
      sandboxes: [
        { session: "s1", job: "do", mode: "Running", memoryBytes: 2, pool: "burst", node: null, waiting: "node" },
        { session: "s2", job: "explore", mode: "Running", memoryBytes: 1, pool: "steady", node: "steady-1" },
        { session: "s3", job: "do", mode: "Running", memoryBytes: 1, pool: "elsewhere", node: "a;b", waiting: "forever" },
      ],
    });
    expect(r?.budget.pools).toEqual({ burst: { nodeBytes: 11, mostNodes: 2, nodes: ["aks-1"] }, steady: { nodeBytes: 12, mostNodes: 1, nodes: ["steady-1"] } });
    expect(r?.sandboxes).toEqual([
      { session: "s1", job: "do", mode: "Running", memoryBytes: 2, pool: "burst", node: null, waiting: "node" },
      { session: "s2", job: "explore", mode: "Running", memoryBytes: 1, pool: "steady", node: "steady-1" },
      { session: "s3", job: "do", mode: "Running", memoryBytes: 1 },
    ]);
    // No burst pool is no pools.
    expect(sessionReport({ ...base, budget: { ...base.budget, pools: { steady: pools.steady } } })?.budget.pools).toBeUndefined();
    expect(sessionReport(base)?.budget.pools).toBeUndefined();
  });

  it("keeps a cell's queue depth and each pod's wait for room or a node, and drops what isn't one (AFK-2627)", () => {
    const r = sessionReport({
      ...base,
      queueDepth: 3,
      sandboxes: [
        { session: "s1", job: "do", mode: "Running", memoryBytes: 2, node: null, waiting: "room" },
        { session: "s2", job: "do", mode: "Running", memoryBytes: 2, node: null, waiting: "node" },
        // A pod no node there could take (AFK-7391), and a flag that isn't one.
        { session: "s3", job: "explore", mode: "Running", memoryBytes: 2, node: null, waiting: "room", nowhere: true },
        { session: "s4", job: "do", mode: "Running", memoryBytes: 2, node: null, waiting: "room", nowhere: "yes" },
      ],
    });
    expect(r?.queueDepth).toBe(3);
    expect(r?.sandboxes.map((s) => s.waiting)).toEqual(["room", "node", "room", "room"]);
    expect(r?.sandboxes.map((s) => s.nowhere)).toEqual([undefined, undefined, true, undefined]);
    for (const queueDepth of [0, 2.5, "2", 1000]) expect(sessionReport({ ...base, queueDepth })?.queueDepth).toBeUndefined();
  });

  it("keeps the percentile a cell's sessions ask of their products' use, from 50 to 99, and drops what isn't one (AFK-13695)", () => {
    for (const learnedPercentile of [50, 75, 99]) expect(sessionReport({ ...base, learnedPercentile })?.learnedPercentile).toBe(learnedPercentile);
    for (const learnedPercentile of [49, 100, 62.5, "75", null]) expect(sessionReport({ ...base, learnedPercentile })?.learnedPercentile).toBeUndefined();
    expect(sessionReport(base)?.learnedPercentile).toBeUndefined();
  });
});
