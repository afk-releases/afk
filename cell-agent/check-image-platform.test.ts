import { describe, expect, it } from "vitest";
import { Agent, checkPodArch, readConfig, type Kube, type WayOut } from "./agent.mts";

// A check's `build:` images are built for the architecture of the nodes
// their pod lands on (AFK-12328), BuildKit emulating it where its own node
// is another, and the hub pins the pod to the platform each answer names.
// The cell below is shaped as one whose BuildKit runs on Arm nodes of its
// own while its sessions and check pods share an x86 pool, and its
// environments' pool is Arm.

const base = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_SESSIONS: JSON.stringify({ memory: "4Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
};
const shared = readConfig({
  ...base,
  CELL_NODE_SELECTOR: JSON.stringify({ "pools.example.test/checks": "fixture" }),
  CELL_TOLERATION: JSON.stringify({ key: "pools.example.test/checks", value: "fixture" }),
  CELL_CHECKS_POOL: JSON.stringify({ key: "pools.example.test/checks", value: "fixture", arch: "amd64" }),
  CELL_ENV_POOL: JSON.stringify({ key: "pools.example.test/environments", value: "fixture", spot: true }),
});
// A cell with no checks pool of its own, whose pool has nodes of both architectures.
const mixed = readConfig({ ...base, CELL_NODE_SELECTOR: JSON.stringify({ "pools.example.test/cell": "fixture" }) });

const node = (name: string, arch: string, labels: Record<string, string>) => ({ metadata: { name, labels }, status: { nodeInfo: { architecture: arch } } });
const work = node("wk-1", "amd64", { "pools.example.test/checks": "fixture" });
const env = node("env-1", "arm64", { "pools.example.test/environments": "fixture" });
const builds = node("bk-1", "arm64", { "pools.example.test/builds": "fixture" });

describe("the architecture of the nodes a check's pod lands on (AFK-12328)", () => {
  it("is the checks pool's for a check, and for a held pod on a pool the checks share, whatever nodes are up", () => {
    expect(checkPodArch(shared, {}, [work, env, builds])).toBe("amd64");
    expect(checkPodArch(shared, { hold: true }, [])).toBe("amd64");
    expect(checkPodArch(shared, { cellPool: true }, null)).toBe("amd64");
  });

  it("is the environments pool's nodes' for a record run there, and unsaid while that pool has none", () => {
    expect(checkPodArch(shared, { record: true }, [work, env, builds])).toBe("arm64");
    expect(checkPodArch(shared, { record: true }, [work, builds])).toBeNull();
    expect(checkPodArch(shared, { record: true }, null)).toBeNull();
  });

  it("is the one a check names, wherever it would otherwise go", () => {
    expect(checkPodArch(shared, { arch: "arm64" }, [work])).toBe("arm64");
    expect(checkPodArch(shared, { record: true, arch: "amd64" }, null)).toBe("amd64");
  });

  it("is one of the cell pool's, where it has both, for the hub to pin the pod to", () => {
    const pool = { "pools.example.test/cell": "fixture" };
    expect(checkPodArch(mixed, { hold: true }, [node("a", "arm64", pool), node("b", "amd64", pool)])).toBe("amd64");
    expect(checkPodArch(mixed, {}, [node("a", "arm64", pool)])).toBe("arm64");
  });
});

describe("a check's images, built for that platform (AFK-12328)", () => {
  const image = { name: "web", dockerfile: "Dockerfile", context: ".", target: null, args: {} };
  const build = { clientId: "c1", product: "shop", sha: "a".repeat(40), tree: "t".repeat(32), images: [image] };
  const agentOf = (nodes: Record<string, any>[]) => {
    const a = new Agent(shared, { list: async (p: string) => (p === "/api/v1/nodes" ? nodes : []) } as unknown as Kube);
    a.served.set("c1", { id: "c1", slug: "acme", name: "Acme" });
    a.unpackTree = async () => {};
    a.withBuildKit = (async (_way: WayOut, fn: () => Promise<unknown>) => fn()) as never;
    // Its BuildKit's running pod, on its Arm node.
    a.buildkitPods = async () => [{ metadata: { name: "buildkit-1" }, spec: { nodeName: "bk-1" }, status: { phase: "Running" } }];
    const asked: (string[] | undefined)[] = [];
    // buildctl's options are its fifth argument.
    a.buildctl = (async (...args: unknown[]) => (asked.push((args[4] as { platforms?: string[] }).platforms), { digest: `sha256:${"0".repeat(64)}`, output: "" })) as never;
    return { a, asked };
  };

  it("builds a held pod's service for the x86 pool it lands on, though BuildKit is on Arm, and answers the platform", async () => {
    const { a, asked } = agentOf([work, env, builds]);
    const held = await a.imageBuild({ ...build, purpose: "check", pod: { hold: true } });
    expect(asked).toEqual([["linux/amd64"]]);
    expect(held.images.web).toMatchObject({ digest: `sha256:${"0".repeat(64)}`, platform: "linux/amd64" });
    expect(held.output).toContain("▶ building web for linux/amd64");
  });

  it("builds a record run's for the environments pool's Arm nodes, and natively for BuildKit's own node where that pool has none up", async () => {
    const up = agentOf([work, env, builds]);
    expect((await up.a.imageBuild({ ...build, purpose: "check", pod: { record: true } })).images.web.platform).toBe("linux/arm64");
    const none = agentOf([work, builds]);
    expect((await none.a.imageBuild({ ...build, purpose: "check", pod: { record: true } })).images.web.platform).toBe("linux/arm64");
    expect(none.asked).toEqual([["linux/arm64"]]);
  });

  it("builds for the checks pool where a hub from before names no pod", async () => {
    const { a, asked } = agentOf([work, builds]);
    expect((await a.imageBuild({ ...build, purpose: "check" })).images.web.platform).toBe("linux/amd64");
    expect(asked).toEqual([["linux/amd64"]]);
  });

  it("leaves a release's platforms its own, and names none on its images", async () => {
    const { a, asked } = agentOf([work, builds]);
    (a as unknown as { releaseCacheBytes: () => Promise<null> }).releaseCacheBytes = async () => null;
    (a as unknown as { releaseImageConfig: () => Promise<void> }).releaseImageConfig = async () => {};
    const r = await a.imageBuild({ ...build, purpose: "release", sha: "b".repeat(40), images: [{ ...image, platforms: ["linux/arm64", "linux/amd64"] }] });
    expect(asked).toEqual([["linux/arm64", "linux/amd64"]]);
    expect(r.images.web).not.toHaveProperty("platform");
  });
});
