import { describe, expect, it } from "vitest";
import { Agent, checkImageRefusal, checkPod, checkPoolOf, readConfig, type Kube, type WayOut } from "./agent.mts";
import type { CheckArgs } from "../src/lib/cells/types.ts";

// A check's `build:` images are built natively for the architecture of the
// node running its BuildKit, never under emulation (AFK-12688), and the hub
// pins the pod to the platform each answer names (AFK-12328), which the
// agent places on a pool of it a check may use. The cell below is shaped as
// one whose BuildKit runs on Arm nodes of its own while its sessions and
// check pods share an x86 pool, and its environments' pool is Arm.

const base = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_SESSIONS: JSON.stringify({ memory: "4Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
};
const ENV_POOL = { key: "pools.example.test/environments", value: "fixture", spot: true };
const sharedEnv = (envPool: Record<string, unknown>) => ({
  ...base,
  CELL_NODE_SELECTOR: JSON.stringify({ "pools.example.test/checks": "fixture" }),
  CELL_TOLERATION: JSON.stringify({ key: "pools.example.test/checks", value: "fixture" }),
  CELL_CHECKS_POOL: JSON.stringify({ key: "pools.example.test/checks", value: "fixture", arch: "amd64" }),
  CELL_ENV_POOL: JSON.stringify(envPool),
});
// Its environments' pool names no architecture: only its nodes up say it.
const shared = readConfig(sharedEnv(ENV_POOL));
// Its environments' pool names its nodes' architecture, so it says it with none up.
const named = readConfig(sharedEnv({ ...ENV_POOL, arch: "arm64" }));
// A cell with no checks pool of its own, whose pool has nodes of both architectures.
const mixed = readConfig({ ...base, CELL_NODE_SELECTOR: JSON.stringify({ "pools.example.test/cell": "fixture" }) });

const node = (name: string, arch: string, labels: Record<string, string>) => ({ metadata: { name, labels }, status: { nodeInfo: { architecture: arch } } });
const work = node("wk-1", "amd64", { "pools.example.test/checks": "fixture" });
const env = node("env-1", "arm64", { "pools.example.test/environments": "fixture" });
const builds = node("bk-1", "arm64", { "pools.example.test/builds": "fixture" });
const RECORD = {} as CheckArgs["record"];

describe("the environments' pool's architecture (AFK-12688)", () => {
  it("is the one its chart names, and none where it names none or another", () => {
    expect(named.environmentsArch).toBe("arm64");
    expect(shared.environmentsArch).toBeNull();
    expect(readConfig(sharedEnv({ ...ENV_POOL, arch: "s390x" })).environmentsArch).toBeNull();
  });
});

describe("the pool a check's pod runs on (AFK-6471, AFK-12688)", () => {
  it("is the checks pool for a check of its architecture, or naming none", () => {
    expect(checkPoolOf(shared, {}, null)).toEqual({ onPool: shared.checksPool, archOff: false, poolArches: null, toEnvironments: false });
    expect(checkPoolOf(shared, { arch: "amd64" }, [work])).toMatchObject({ onPool: shared.checksPool, toEnvironments: false });
  });

  it("is the environments' pool for an Arm check or held pod off an x86 pool, by its chart's arch or its nodes up", () => {
    expect(checkPoolOf(named, { arch: "arm64" }, [work, builds])).toEqual({ onPool: null, archOff: true, poolArches: ["amd64"], toEnvironments: true });
    expect(checkPoolOf(named, { hold: true, arch: "arm64" }, [work])).toMatchObject({ onPool: null, archOff: false, toEnvironments: true });
    expect(checkPoolOf(shared, { hold: true, arch: "arm64" }, [work, env])).toMatchObject({ toEnvironments: true });
  });

  it("leaves a record run on the environments' pool it is placed on, and a check on a cell pool of its architecture", () => {
    expect(checkPoolOf(named, { record: RECORD, arch: "arm64" }, [work])).toMatchObject({ onPool: null, toEnvironments: false });
    const pool = { "pools.example.test/cell": "fixture" };
    expect(checkPoolOf(mixed, { arch: "arm64" }, [node("a", "arm64", pool), node("b", "amd64", pool)])).toMatchObject({ onPool: null, toEnvironments: false, poolArches: ["amd64", "arm64"] });
  });

  it("refuses one no pool has nodes of, naming its architecture and every pool's", () => {
    expect(checkPoolOf(shared, { hold: true, arch: "arm64" }, [work, builds])).toEqual({
      refused: "the check names arch: arm64, and this cell has no arm64 node (its pools are amd64, and its environments' pool names no architecture and has no node up), so it wasn't run elsewhere",
    });
    expect(checkPoolOf(mixed, { arch: "arm64" }, [node("b", "amd64", { "pools.example.test/cell": "fixture" })])).toEqual({
      refused: "the check names arch: arm64, and this cell has no arm64 node (its pools are amd64), so it wasn't run elsewhere",
    });
  });

  it("places it pinned, unrefused, where the cell's nodes couldn't be read", () => {
    expect(checkPoolOf(shared, { hold: true, arch: "arm64" }, null)).toEqual({ onPool: null, archOff: false, poolArches: null, toEnvironments: false });
  });
});

describe("a check's pod on the environments' pool (AFK-12688)", () => {
  const client = { id: "c1", slug: "acme", name: "Acme" };
  const args: CheckArgs = {
    clientId: "c1",
    name: "afk-check-0a1b2c3d",
    image: "node:24",
    run: "pnpm test",
    setup: null,
    setupImage: "node:24",
    env: {},
    memoryBytes: 512 * 1024 ** 2,
    cpuMillis: 2000,
    setupMemoryBytes: 512 * 1024 ** 2,
    setupCpuMillis: null,
    timeoutMs: 60_000,
    services: [],
    tree: "t".repeat(32),
    repos: [],
    arch: "arm64",
  };

  it("selects that pool's nodes by its taint's label, pinned to the architecture, and tolerates its taints", () => {
    const pod = checkPod(named, client, args, { toEnvironments: true });
    expect(pod.spec.nodeSelector).toEqual({ "pools.example.test/environments": "fixture", "kubernetes.io/arch": "arm64" });
    expect(pod.spec.tolerations).toEqual([
      { key: "pools.example.test/environments", operator: "Equal", value: "fixture", effect: "NoSchedule" },
      { key: "kubernetes.azure.com/scalesetpriority", operator: "Equal", value: "spot", effect: "NoSchedule" },
    ]);
  });

  it("is where a journey's record run goes, selecting that pool's nodes by its taint's label (AFK-12776)", () => {
    const pod = checkPod(shared, client, { ...args, record: "r".repeat(32), compose: { image: "afk/runner:689cdc740d75" } } as CheckArgs, {});
    expect(pod.spec.nodeSelector).toEqual({ "pools.example.test/environments": "fixture", "kubernetes.io/arch": "arm64" });
    expect(pod.spec.tolerations).toEqual([
      { key: "pools.example.test/environments", operator: "Equal", value: "fixture", effect: "NoSchedule" },
      { key: "kubernetes.azure.com/scalesetpriority", operator: "Equal", value: "spot", effect: "NoSchedule" },
    ]);
  });

  it("is where the agent places a held pod its cell's x86 pool can't run", async () => {
    const a = new Agent(named, { list: async (p: string) => (p === "/api/v1/nodes" ? [work, builds] : []) } as unknown as Kube);
    const placed = await (a as unknown as { checkPlace: (args: CheckArgs) => Promise<Record<string, unknown>> }).checkPlace({ ...args, hold: true });
    expect(placed).toMatchObject({ onPool: null, toEnvironments: true });
  });
});

describe("why a check's images aren't built (AFK-12688)", () => {
  it("is nothing where a pool a check may use runs its BuildKit's architecture", () => {
    expect(checkImageRefusal(named, { hold: true }, "arm64", [work, builds])).toBeNull();
    expect(checkImageRefusal(named, {}, "arm64", [work, builds])).toBeNull();
    expect(checkImageRefusal(shared, { record: true }, "arm64", [work, env, builds])).toBeNull();
    expect(checkImageRefusal(shared, {}, "amd64", [work])).toBeNull();
  });

  it("refuses a check naming another architecture than its BuildKit's, which would build under emulation", () => {
    expect(checkImageRefusal(named, { arch: "amd64" }, "arm64", [work, builds])).toBe(
      "the check names arch: amd64, and this cell's BuildKit runs on arm64, so its images weren't built: they would build under emulation",
    );
  });

  it("refuses where no pool a check may use runs it, naming the architecture and the pools", () => {
    expect(checkImageRefusal(shared, { hold: true }, "arm64", [work, builds])).toBe(
      "its images build for arm64, its BuildKit's architecture, and this cell has no arm64 node (its pools are amd64, and its environments' pool names no architecture and has no node up), so they weren't built under emulation",
    );
  });

  it("refuses where its BuildKit's node can't say", () => {
    expect(checkImageRefusal(named, {}, null, null)).toBe("its BuildKit's node's architecture couldn't be read, so its images weren't built");
    expect(checkImageRefusal(named, {}, "s390x", [work])).toBe("its BuildKit's node is s390x, no architecture a check's pod may run on, so its images weren't built");
  });
});

describe("a check's images, built natively for its BuildKit's node (AFK-12688)", () => {
  const image = { name: "web", dockerfile: "Dockerfile", context: ".", target: null, args: {} };
  const build = { clientId: "c1", product: "shop", sha: "a".repeat(40), tree: "t".repeat(32), images: [image] };
  const agentOf = (cfg: typeof shared, nodes: Record<string, any>[]) => {
    const a = new Agent(cfg, { list: async (p: string) => (p === "/api/v1/nodes" ? nodes : []) } as unknown as Kube);
    a.served.set("c1", { id: "c1", slug: "acme", name: "Acme" });
    a.unpackTree = async () => {};
    a.withBuildKit = (async (_way: WayOut, fn: () => Promise<unknown>) => fn()) as never;
    // Its BuildKit's running pod, on its Arm node.
    a.buildkitPods = async () => [{ metadata: { name: "buildkit-1" }, spec: { nodeName: "bk-1" }, status: { phase: "Running" } }];
    const asked: (string[] | undefined)[] = [];
    // buildctl's options are its fifth argument.
    // The attestations' host is cleared by its own test (release-attestations.test.ts), so this BuildKit's index is the release.
    a.releaseHostCleared = (async (_b: unknown, _n: string, d: string) => d) as never;
    a.buildctl = (async (...args: unknown[]) => (asked.push((args[4] as { platforms?: string[] }).platforms), { digest: `sha256:${"0".repeat(64)}`, output: "" })) as never;
    return { a, asked };
  };

  it("builds a held pod's service for Arm, its BuildKit's, though the pool it would land on is x86, and answers the platform", async () => {
    const { a, asked } = agentOf(named, [work, builds]);
    const held = await a.imageBuild({ ...build, purpose: "check", pod: { hold: true } });
    expect(asked).toEqual([["linux/arm64"]]);
    expect(held.images.web).toMatchObject({ digest: `sha256:${"0".repeat(64)}`, platform: "linux/arm64" });
    expect(held.output).toContain("▶ building web for linux/arm64");
  });

  it("builds a pod check's, and one where a hub from before names no pod, for Arm too", async () => {
    const pod = agentOf(named, [work, builds]);
    expect((await pod.a.imageBuild({ ...build, purpose: "check", pod: {} })).images.web.platform).toBe("linux/arm64");
    expect((await pod.a.imageBuild({ ...build, purpose: "check" })).images.web.platform).toBe("linux/arm64");
    expect(pod.asked).toEqual([["linux/arm64"], ["linux/arm64"]]);
  });

  it("builds nothing where no pool a check may use is Arm, or the check names x86, and says so", async () => {
    const none = agentOf(shared, [work, builds]);
    await expect(none.a.imageBuild({ ...build, purpose: "check", pod: { hold: true } })).rejects.toThrow(/its images build for arm64, its BuildKit's architecture, and this cell has no arm64 node/);
    const x86 = agentOf(named, [work, builds]);
    await expect(x86.a.imageBuild({ ...build, purpose: "check", pod: { hold: true, arch: "amd64" } })).rejects.toThrow(/would build under emulation/);
    expect([...none.asked, ...x86.asked]).toEqual([]);
  });

  it("leaves a release's platforms its own, and names none on its images", async () => {
    const { a, asked } = agentOf(shared, [work, builds]);
    (a as unknown as { releaseCacheBytes: () => Promise<null> }).releaseCacheBytes = async () => null;
    (a as unknown as { releaseImageConfig: () => Promise<void> }).releaseImageConfig = async () => {};
    const r = await a.imageBuild({ ...build, purpose: "release", sha: "b".repeat(40), images: [{ ...image, platforms: ["linux/arm64", "linux/amd64"] }] });
    expect(asked).toEqual([["linux/arm64", "linux/amd64"]]);
    expect(r.images.web).not.toHaveProperty("platform");
  });
});
