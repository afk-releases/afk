import { describe, expect, it } from "vitest";
import { Agent, readConfig, RELEASE_KEEP_MS, type Kube, type WayOut } from "./agent.mts";

// A release build in flight across a hub takeover (AFK-5290): the new
// leader asks the agent for it again with `adopt`, and the agent joins the
// build it still runs rather than building it twice, so the hub's next build
// never waits in BuildKit's line behind one nobody waits on.

const cfg = readConfig({
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_SESSIONS: JSON.stringify({ memory: "4Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
});
const client = { id: "c1", slug: "acme", name: "Acme" };
const image = { name: "hub", dockerfile: "images/hub/Dockerfile", context: ".", target: "hub", args: {}, platforms: ["linux/arm64"] };
const SHA = "a".repeat(40);
const release = { clientId: "c1", product: "afk", purpose: "release" as const, sha: SHA, tree: "t".repeat(32), images: [image] };

/** An agent whose BuildKit takes its real turns, and whose one buildctl call waits until `finish` is called. */
function agentOf() {
  const a = new Agent(cfg, {} as Kube);
  a.served.set(client.id, client);
  a.unpackTree = async () => {};
  a.call = (async () => ({})) as never;
  const turns: string[] = [];
  a.withBuildKit = (async (_way: WayOut, fn: () => Promise<unknown>, ask: { turn?: { sha: string } }) => {
    const { release: done } = await a.turns.take("buildkit", ask.turn as never);
    turns.push(ask.turn!.sha);
    try {
      return await fn();
    } finally {
      done();
    }
  }) as never;
  const builds: string[] = [];
  let finish!: (fail?: Error) => void;
  // The attestations' host is cleared by its own test (release-attestations.test.ts), so this BuildKit's index is the release.
  a.releaseHostCleared = (async (_b: unknown, _n: string, d: string) => d) as never;
  a.buildctl = (async (_d: string, _i: unknown, ref: string) => {
    builds.push(ref);
    await new Promise<void>((resolve, reject) => (finish = (fail) => (fail ? reject(fail) : resolve())));
    return { digest: `sha256:${"0".repeat(64)}`, output: "built" };
  }) as never;
  return { a, turns, builds, finish: (fail?: Error) => finish(fail) };
}

const settle = () => new Promise((r) => setTimeout(r, 5));

describe("a release build asked again (AFK-5290)", () => {
  it("joins the build under way when a restarted hub adopts it: one turn on BuildKit, one build, both answered", async () => {
    const { a, turns, builds, finish } = agentOf();
    const first = a.imageBuild(release, "task-old-leader");
    await settle();
    const adopted = a.imageBuild({ ...release, adopt: true }, "task-new-leader");
    await settle();
    expect(builds).toHaveLength(1);
    finish();
    const [x, y] = await Promise.all([first, adopted]);
    expect(y).toEqual(x);
    expect(y.lost).toBeUndefined();
    expect(y.images.hub.digest).toBe(`sha256:${"0".repeat(64)}`);
    expect(turns).toEqual([SHA]);
    expect(builds).toHaveLength(1);
  });

  it("never leaves a build nobody waits on ahead of the next in BuildKit's line: a repeated ask without adopt joins too", async () => {
    const { a, turns, builds, finish } = agentOf();
    const first = a.imageBuild(release, "task-1");
    await settle();
    const again = a.imageBuild(release, "task-2");
    await settle();
    expect(a.turns.lines.get("buildkit")).toHaveLength(1);
    finish();
    await Promise.all([first, again]);
    expect(turns).toEqual([SHA]);
    expect(builds).toHaveLength(1);
  });

  it("answers a build that ended within the hour from memory, and builds again after it", async () => {
    const { a, builds, finish } = agentOf();
    const first = a.imageBuild(release, "task-1");
    await settle();
    finish();
    const built = await first;
    expect(await a.imageBuild({ ...release, adopt: true }, "task-2")).toEqual(built);
    expect(builds).toHaveLength(1);
    a.releaseBuilds.get(`c1/${SHA}`)!.endedAt = Date.now() - RELEASE_KEEP_MS - 1;
    const later = a.imageBuild(release, "task-3");
    await settle();
    expect(builds).toHaveLength(2);
    finish();
    await later;
  });

  it("answers lost to an adopt it holds nothing of, building nothing", async () => {
    const { a, builds, turns } = agentOf();
    expect(await a.imageBuild({ ...release, adopt: true }, "task-1")).toMatchObject({ images: {}, chart: null, lost: expect.stringMatching(/holds no build of it/) });
    expect(builds).toEqual([]);
    expect(turns).toEqual([]);
  });

  it("builds a release that failed again when asked again, never answering the failure from memory", async () => {
    const { a, builds, finish } = agentOf();
    const first = a.imageBuild(release, "task-1");
    await settle();
    finish(new Error("BuildKit said no"));
    await expect(first).rejects.toThrow(/BuildKit said no/);
    expect(await a.imageBuild({ ...release, adopt: true }, "task-2")).toMatchObject({ lost: expect.any(String) });
    const again = a.imageBuild(release, "task-3");
    await settle();
    expect(builds).toHaveLength(2);
    finish();
    await again;
  });
});
