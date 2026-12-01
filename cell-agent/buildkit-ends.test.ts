import { describe, expect, it } from "vitest";
import { Agent, buildkitEndsOf, readConfig, type Kube } from "./agent.mts";

// A build lost with its BuildKit says how the BuildKit ended (AFK-4299):
// on 1 Nov the cell's node ran out of memory under builds holding 7 to 10 GiB
// against a 1Gi request, and every copy and release build that died with it
// read only `error reading from server: EOF`.

const since = Date.parse("2026-11-02T00:26:00Z");
const spec = { containers: [{ name: "buildkitd", resources: { requests: { memory: "1Gi" }, limits: { memory: "10Gi" } } }] };
// As the API showed buildkit-fenced-…-tdt4h, evicted at 00:59 on 2 Nov.
const evicted = {
  metadata: { name: "buildkit-fenced-c1-56d4579bbb-tdt4h" },
  spec,
  status: {
    phase: "Failed",
    reason: "Evicted",
    message: "The node was low on resource: memory. Threshold quantity: 100Mi, available: 94896Ki. Container buildkitd was using 10480108Ki, request is 1Gi, has larger consumption of memory. ",
    conditions: [{ type: "DisruptionTarget", status: "True", reason: "TerminationByKubelet", lastTransitionTime: "2026-11-02T00:59:00Z" }],
    containerStatuses: [{ name: "buildkitd", state: { terminated: { reason: "Error", exitCode: 137, startedAt: "2026-11-02T00:26:37Z", finishedAt: "2026-11-02T00:59:00Z" } } }],
  },
};
// As buildkit-fenced-…-9z559 showed at 01:32: killed for memory, restarted in place.
const restarted = {
  metadata: { name: "buildkit-fenced-c1-56d4579bbb-9z559" },
  spec,
  status: {
    phase: "Running",
    containerStatuses: [{ name: "buildkitd", state: { running: {} }, lastState: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: "2026-11-02T01:32:09Z" } } }],
  },
};

describe("how a BuildKit's pods ended under a build", () => {
  it("reads an eviction for node memory, with what the pod held against its request and what was left on the node", () => {
    expect(buildkitEndsOf([evicted], since)).toEqual([
      "buildkit-fenced-c1-56d4579bbb-tdt4h was evicted for node memory at 00:59 UTC, holding 9.99 GiB against its 1Gi request with 93 MiB left on the node",
    ]);
  });

  it("reads a kernel OOMKill, naming the limit beside it, oldest end first", () => {
    expect(buildkitEndsOf([restarted, evicted], since)).toEqual([
      expect.stringMatching(/tdt4h was evicted/),
      "buildkit-fenced-c1-56d4579bbb-9z559 was killed by the kernel for memory at 01:32 UTC (its limit is 10Gi)",
    ]);
  });

  it("leaves out what ended before the build began, and a pod still running that never ended", () => {
    expect(buildkitEndsOf([evicted, restarted], Date.parse("2026-11-02T01:40:00Z"))).toEqual([]);
    expect(buildkitEndsOf([{ metadata: { name: "bk" }, spec, status: { phase: "Running", containerStatuses: [{ name: "buildkitd", state: { running: {} } }] } }], since)).toEqual([]);
  });

  it("reads a pod lost with its node, as a Spot node's preemption leaves it", () => {
    const lost = { metadata: { name: "bk-c" }, spec, status: { phase: "Failed", conditions: [{ type: "DisruptionTarget", status: "True", reason: "DeletionByTaintManager", lastTransitionTime: "2026-11-02T00:40:00Z" }] } };
    expect(buildkitEndsOf([lost], since)).toEqual(["bk-c was lost with its node (a Spot node preempted, or one removed) at 00:40 UTC"]);
  });

  it("reads a preemption, and an exit that was neither", () => {
    const preempted = { metadata: { name: "bk-a" }, spec, status: { phase: "Failed", conditions: [{ type: "DisruptionTarget", status: "True", reason: "PreemptionByScheduler", lastTransitionTime: "2026-11-02T00:30:00Z" }] } };
    const exited = { metadata: { name: "bk-b" }, spec, status: { phase: "Running", containerStatuses: [{ name: "buildkitd", lastState: { terminated: { reason: "Error", exitCode: 2, finishedAt: "2026-11-02T00:31:00Z" } } }] } };
    expect(buildkitEndsOf([exited, preempted], since)).toEqual(["bk-a was preempted at 00:30 UTC", "bk-b's buildkitd exited at 00:31 UTC (Error, code 2)"]);
  });
});

describe("a build lost with its BuildKit (AFK-4299)", () => {
  const cfg = readConfig({
    CELL_NAME: "fixture",
    CELL_NAMESPACE: "afk-cell-fixture",
    HUB_MACHINES: "https://machines.example.test",
    HUB_JOIN: "https://join.example.test",
    CELL_ZOT_HOST: "zot.fixture.example.test",
    CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  });
  const client = { id: "c1", slug: "c1", name: "C1" };
  const image = { name: "hub", dockerfile: "images/hub/Dockerfile", context: ".", target: null, args: {} };
  const eof = "buildctl build: error: failed to solve: error reading from server: EOF";

  // A cell whose BuildKit's pods are `pods()` at each read, and whose builds go as `builds` says.
  const cellWith = (pods: () => Record<string, any>[], builds: (n: number) => Promise<{ digest: string; output: string }>) => {
    const listed: string[] = [];
    const kube = {
      get: async () => ({ spec: { selector: { matchLabels: { app: "buildkit" } } } }),
      list: async (p: string) => (listed.push(p), pods()),
    } as unknown as Kube;
    const agent = new Agent(cfg, kube);
    agent.served.set(client.id, client as never);
    agent.unpackTree = async () => {};
    agent.inBuildKit = (async (_w: unknown, _p: unknown, fn: () => Promise<unknown>) => fn()) as never;
    const progress: string[] = [];
    agent.call = (async (_o: string, route: string, body: any) => void (route === "/api/cells/agent/progress" && progress.push(body.output))) as never;
    let n = 0;
    agent.buildctl = (async () => builds(n++)) as never;
    return { agent, listed, progress, builds: () => n };
  };
  const ended = (at: string) => ({ ...evicted, status: { ...evicted.status, conditions: [{ ...evicted.status.conditions[0], lastTransitionTime: at }] } });
  const ask = (agent: Agent) => agent.envBuild({ clientId: client.id, product: "fixture", env: "do-copy-aaaaaaa-96da", sha: "a".repeat(40), tree: "t".repeat(20), images: [image] } as never, "task-1");

  it("builds again, alone, once an eviction took the first try, and says so in its output", async () => {
    const at = new Date(Date.now() + 1000).toISOString();
    const cell = cellWith(
      () => [ended(at)],
      async (n) => {
        if (n === 0) throw new Error(eof);
        return { digest: `sha256:${"a".repeat(64)}`, output: "built" };
      },
    );
    const got = await ask(cell.agent);
    expect(cell.builds()).toBe(2);
    // Read as each try starts, and once the first was lost.
    expect(cell.listed).toEqual(Array(3).fill(`/api/v1/namespaces/afk-cell-fixture/pods?labelSelector=${encodeURIComponent("app=buildkit")}`));
    expect(cell.progress).toEqual([expect.stringMatching(/^the cell's BuildKit died under the build \(buildkit-fenced-c1-56d4579bbb-tdt4h was evicted for node memory at .*, holding 9\.99 GiB against its 1Gi request with 93 MiB left on the node\): building it again, alone$/)]);
    expect(got.output).toMatch(/▶ the cell's BuildKit died under the build/);
  });

  it("fails with how the BuildKit ended both times where the build again is lost too, last in the error", async () => {
    // The pods as each try leaves them: an eviction under the first, an OOMKill under the second.
    let tries = 0;
    const cell = cellWith(
      () => (tries <= 1 ? [ended(new Date(Date.now() + 1000).toISOString())] : [ended(new Date(Date.now() - 60_000).toISOString()), restarted, { ...restarted, status: { ...restarted.status, containerStatuses: [{ name: "buildkitd", lastState: { terminated: { reason: "OOMKilled", finishedAt: new Date(Date.now() + 1000).toISOString() } } }] } }]),
      async () => {
        tries++;
        throw new Error(eof);
      },
    );
    const e = (await ask(cell.agent).then(() => new Error("it built"), (x) => x)) as Error;
    expect(cell.builds()).toBe(2);
    expect(e.message.startsWith(eof)).toBe(true);
    expect(e.message.split("\n").at(-1)).toMatch(
      /^the cell's BuildKit died under this build: buildkit-fenced-c1-56d4579bbb-9z559 was killed by the kernel for memory at \d\d:\d\d UTC \(its limit is 10Gi\)\. The build was lost with its BuildKit, not failed by a step\. It had died under the first try too \(.*tdt4h was evicted for node memory.*\), and this was the build again, alone\.$/,
    );
  });

  it("fails as it always did, building nothing again, where the BuildKit didn't end", async () => {
    const cell = cellWith(
      () => [restarted],
      async () => {
        throw new Error("buildctl build: error: failed to solve: process \"/bin/sh -c npm ci\" did not complete successfully: exit code: 1");
      },
    );
    await expect(ask(cell.agent)).rejects.toThrow(/^buildctl build: error: failed to solve: process "\/bin\/sh -c npm ci" did not complete successfully: exit code: 1$/);
    expect(cell.builds()).toBe(1);
  });

  it("names the end and builds nothing again where the caller doesn't ask for it", async () => {
    const cell = cellWith(() => [ended(new Date(Date.now() + 1000).toISOString())], async () => {
      throw new Error(eof);
    });
    const way = { buildkit: { addr: "tcp://buildkit.afk-cell-fixture.svc:1234", client: null } } as never;
    let n = 0;
    const e = await cell.agent.withBuildKit(way, async () => {
      n++;
      throw new Error(eof);
    }).catch((x) => x as Error);
    expect(n).toBe(1);
    expect(e.message).toMatch(/\nthe cell's BuildKit died under this build: .*tdt4h was evicted for node memory .*\. The build was lost with its BuildKit, not failed by a step\.$/);
  });

  it("names a pod that was running as the build started and is gone altogether, as a removed Spot node leaves none, and builds again", async () => {
    const running = { metadata: { name: "buildkit-5d58548ff4-qxfvb" }, spec, status: { phase: "Running" } };
    let reads = 0;
    const cell = cellWith(
      () => (reads++ === 0 ? [running] : []),
      async (n) => {
        if (n === 0) throw new Error(eof);
        return { digest: `sha256:${"c".repeat(64)}`, output: "built" };
      },
    );
    await ask(cell.agent);
    expect(cell.builds()).toBe(2);
    expect(cell.progress).toEqual(["the cell's BuildKit died under the build (buildkit-5d58548ff4-qxfvb is gone (deleted, or lost with a node preempted or removed)): building it again, alone"]);
  });
});
