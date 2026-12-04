import { describe, expect, it } from "vitest";
import type { CellAction, CellTasks } from "../src/lib/cells/types.ts";
import { Agent, FENCES, readConfig, wayOut, type Kube, type WayOut } from "./agent.mts";

const NODE = { metadata: { name: "n1", labels: {} }, status: { nodeInfo: { architecture: "amd64" } } };

// Which cell runs are unreviewed, and how each gets out, is decided once, in
// FENCES and wayOut (AFK-2043): an unreviewed run in a cell with a gateway
// leaves only through it with its own token, on its client's fenced BuildKit
// where it builds, or is refused; every other run is open.

const env = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_SESSIONS: JSON.stringify({ memory: "4Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
  CELL_GATEWAY: "1",
  CELL_BUILDKIT_FENCED: "1",
};
const cfg = readConfig(env);
const unfencedBuildkit = readConfig({ ...env, CELL_BUILDKIT_FENCED: "" });
const open = readConfig({ ...env, CELL_GATEWAY: "0", CELL_BUILDKIT_FENCED: "" });
const client = { id: "c1", slug: "acme", name: "Acme" };
const gateway = { token: "afkgw1.run-1.c1.p1.check.1700000000.1700003600.abcdef", id: "run-1" };
const FENCED = "tcp://buildkit-fenced-acme.afk-cell-fixture.svc:1234";

/** How a run gets out of a cell with a gateway: open, fenced (on its client's BuildKit where it builds), or the refusal's words. */
type Expected = "open" | "fenced" | "fenced, building";
/** Each action's cases: its args, with a gateway token where the hub sends one, and how it gets out. Keyed by every action, so a new one needs its case. */
const CASES: { [A in CellAction]: { args: Partial<CellTasks[A]["args"]>; way: Expected; refused?: RegExp }[] } = {
  check: [{ args: { gateway }, way: "fenced", refused: /^this cell's checks leave only through its gateway, and the hub sent no gateway token for this one: its hub is older than its cell$/ }],
  "toolchain-build": [{ args: { gateway }, way: "fenced, building", refused: /^this cell's builds leave only through its gateway, and the hub sent no gateway token for this one: its hub is older than its cell$/ }],
  "check-stop": [{ args: {}, way: "open" }],
  "click-op-run": [{ args: { gateway }, way: "fenced", refused: /^this cell's click op runs leave only through its gateway, and the hub sent no gateway token for this one: its hub is older than its cell$/ }],
  "click-op-run-stop": [{ args: {}, way: "open" }],
  "click-op-run-code": [{ args: {}, way: "open" }],
  "check-head": [{ args: {}, way: "open" }],
  "check-keep": [{ args: {}, way: "open" }],
  session: [{ args: {}, way: "fenced" }],
  "image-build": [
    { args: { purpose: "check", gateway }, way: "fenced, building", refused: /^this cell's checks leave only through its gateway, and the hub sent no gateway token for this one's images: its hub is older than its cell$/ },
    { args: { purpose: "release" }, way: "open" },
  ],
  "env-build": [
    { args: { env: "do-afk-1562", gateway }, way: "fenced, building", refused: /^this cell's Dos' environments build only behind its gateway, and the hub sent no gateway token for this one: its hub is older than its cell$/ },
    { args: { env: "integration" }, way: "open" },
    { args: { env: "demo" }, way: "open" },
  ],
  "env-install": [
    { args: { env: "do-afk-1562", gateway }, way: "fenced", refused: /^this cell's Dos' environments leave only through its gateway, and the hub sent no gateway token for this one: its hub is older than its cell$/ },
    { args: { env: "integration" }, way: "open" },
  ],
  "env-restart": [{ args: { env: "do-afk-1562" }, way: "open" }],
  "env-stop": [{ args: { env: "do-afk-1562" }, way: "open" }],
  "env-status": [{ args: { env: "do-afk-1562" }, way: "open" }],
  "env-logs": [{ args: { env: "do-afk-1562" }, way: "open" }],
  "env-report": [{ args: { env: "do-afk-1562" }, way: "open" }],
  "env-remove": [{ args: { env: "do-afk-1562" }, way: "open" }],
  "env-door": [{ args: { env: "do-afk-1683" }, way: "open" }],
  "env-exec": [{ args: { env: "do-copy-151eb7e-942f" }, way: "open" }],
  "env-secret": [{ args: { env: "do-copy-151eb7e-942f" }, way: "open" }],
  "check-service": [{ args: { port: 8080 }, way: "open" }],
  "delivery-build": [{ args: {}, way: "open" }],
  "release-sign": [{ args: {}, way: "open" }],
  "release-keep": [{ args: {}, way: "open" }],
  "release-drop": [{ args: {}, way: "open" }],
  "release-unhold": [{ args: {}, way: "open" }],
  "env-hold": [{ args: {}, way: "open" }],
  copy: [{ args: {}, way: "open" }],
  digest: [{ args: {}, way: "open" }],
  images: [{ args: {}, way: "open" }],
  "pool-room": [{ args: {}, way: "open" }],
  probe: [{ args: {}, way: "open" }],
  "cell-read": [{ args: {}, way: "open" }],
};
const rows = (Object.keys(CASES) as CellAction[]).flatMap((action) => CASES[action].map((c) => ({ action, ...c, args: c.args as never })));
const openWay: WayOut = { fenced: false, buildkit: { addr: cfg.buildkit, client: null }, gateway: null, proxy: {} };

describe("every cell run's way out (AFK-2043)", () => {
  it("has a case for every action the table holds", () => {
    expect(Object.keys(CASES).sort()).toEqual(Object.keys(FENCES).sort());
  });

  it.each(rows.map((r) => [`${r.action} ${JSON.stringify(r.args)}`, r] as const))("%s, in a cell with a gateway", (_, r) => {
    const way = wayOut(cfg, r.action, r.args, client);
    if (r.way === "open") return expect(way).toEqual(openWay);
    expect(way.fenced).toBe(true);
    expect(way.buildkit).toEqual(r.way === "fenced, building" ? { addr: FENCED, client } : null);
    const token = (r.args as { gateway?: typeof gateway }).gateway;
    expect(way.gateway).toEqual(token ?? null);
    if (token) expect(way.proxy.HTTPS_PROXY).toBe(`http://run-1:${gateway.token}@afk-gateway.afk-cell-fixture.svc.cluster.local:3128`);
    else expect(way.proxy).toEqual({});
  });

  it.each(rows.filter((r) => r.refused).map((r) => [`${r.action} ${JSON.stringify(r.args)}`, r] as const))("%s is refused, never run open, without its token", (_, r) => {
    const { gateway: _token, ...args } = r.args as { gateway?: unknown };
    expect(() => wayOut(cfg, r.action, args as never, client)).toThrow(r.refused!);
  });

  it.each(rows.filter((r) => r.way === "fenced, building").map((r) => [`${r.action} ${JSON.stringify(r.args)}`, r] as const))("%s is refused where the cell runs no fenced BuildKit", (_, r) => {
    expect(() => wayOut(unfencedBuildkit, r.action, r.args, client)).toThrow(/^this cell runs a gateway but no fenced BuildKit, so it builds no (toolchain|check's images|Do's environment)$/);
  });

  it.each(rows.map((r) => [`${r.action} ${JSON.stringify(r.args)}`, r] as const))("%s is open in a cell with no gateway", (_, r) => {
    const { gateway: _token, ...args } = r.args as { gateway?: unknown };
    expect(wayOut(open, r.action, args as never, client)).toEqual({ ...openWay, buildkit: { addr: open.buildkit, client: null } });
  });
});

describe("a check's images (AFK-1457), built through the agent", () => {
  const image = { name: "web", dockerfile: "Dockerfile", context: ".", target: null, args: {} };
  const build = { clientId: "c1", product: "shop", sha: "a".repeat(40), tree: "t".repeat(32), images: [image] };
  const agentOf = (c: typeof cfg) => {
    // Its one node runs its BuildKit, whose architecture a check's images are built for (AFK-12688).
    const a = new Agent(c, { list: async (p: string) => (p === "/api/v1/nodes" ? [NODE] : []) } as unknown as Kube);
    a.buildkitPods = async () => [{ spec: { nodeName: "n1" }, status: { phase: "Running" } }];
    a.served.set(client.id, client);
    a.unpackTree = async () => {};
    const seen: { scaled: WayOut; addressed: WayOut | null }[] = [];
    a.withBuildKit = (async (way: WayOut, fn: () => Promise<unknown>) => (seen.push({ scaled: way, addressed: null }), fn())) as never;
    // The attestations' host is cleared by its own test (release-attestations.test.ts), so this BuildKit's index is the release.
    a.releaseHostCleared = (async (_b: unknown, _n: string, d: string) => d) as never;
    a.buildctl = (async (_d: string, _i: unknown, _r: string, way: WayOut) => ((seen[seen.length - 1].addressed = way), { digest: `sha256:${"0".repeat(64)}`, output: "" })) as never;
    return { a, seen };
  };

  it("builds on the client's fenced BuildKit, through the gateway with the check's token", async () => {
    const { a, seen } = agentOf(cfg);
    await a.imageBuild({ ...build, purpose: "check", gateway });
    expect(seen[0].addressed).toBe(seen[0].scaled);
    expect(seen[0].scaled.buildkit).toEqual({ addr: FENCED, client });
    expect(seen[0].scaled.proxy.HTTPS_PROXY).toContain(`run-1:${gateway.token}@`);
  });

  it("refuses a check's images with no token, or with no fenced BuildKit, before building anything", async () => {
    const { a, seen } = agentOf(cfg);
    await expect(a.imageBuild({ ...build, purpose: "check" })).rejects.toThrow(/no gateway token for this one's images/);
    await expect(agentOf(unfencedBuildkit).a.imageBuild({ ...build, purpose: "check", gateway })).rejects.toThrow(/so it builds no check's images/);
    expect(seen).toEqual([]);
  });

  it("builds a release, from main, on the open BuildKit", async () => {
    const { a, seen } = agentOf(cfg);
    await a.imageBuild({ ...build, purpose: "release" });
    expect(seen[0].scaled).toEqual(openWay);
    expect(seen[0].addressed).toBe(seen[0].scaled);
  });
});
