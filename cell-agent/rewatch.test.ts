import { describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";

/**
 * A check pod the line ended, and one an agent's restart left running
 * (AFK-4200): the agent says why a pod ended, and a new agent watches again
 * the pods it can join, so the hub's ask again joins one rather than the
 * sweep removing it. A fake kube stands in for the cluster; the pods are
 * made by `checkPod` itself, so a change to what the agent reads from them
 * fails here rather than quietly ending every join.
 */

// Read at import, so set first.
vi.stubEnv("CELL_CHECK_POLL_MS", "10");
vi.stubEnv("CELL_CHECK_PROGRESS_MS", "0");
vi.stubEnv("CELL_HAND_BACK_WAIT_MS", "50");
vi.stubEnv("CELL_REWATCH_CLAIM_MS", "300");
vi.stubEnv("CELL_CHECK_LOG_GAP_MS", "5");
const { Agent, checkPod, checkPodEndOf, podEndOf, readConfig, rewatchOf } = await import("./agent.mts");
const { HAND_BACK_TOO_LARGE_EXIT } = await import("./templates.mts");
type Kube = import("./agent.mts").Kube;

const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
const client = { id: "c1", slug: "personal", name: "Personal" };
const NS = "fixture-personal-checks";
const TOKEN = "r".repeat(32);
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "pnpm test",
  setup: "pnpm install",
  setupImage: "node:24",
  env: { CI: "1" },
  memoryBytes: 3.5 * 1024 ** 3,
  cpuMillis: null,
  setupMemoryBytes: 1.5 * 1024 ** 3,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
  candidate: "f".repeat(40),
};

/** A pod as `checkPod` makes it, as the cluster shows it running. */
function running(over: Partial<CheckArgs> = {}, handBack: string | null = null): Record<string, any> {
  const pod = checkPod(cfg, client, { ...args, ...over }, { net: null, gatewayCa: null, handBack });
  return {
    ...pod,
    metadata: { ...pod.metadata, creationTimestamp: new Date().toISOString() },
    status: {
      phase: "Running",
      initContainerStatuses: [
        { name: "tree", state: { terminated: { exitCode: 0, reason: "Completed" } } },
        { name: "setup", state: { terminated: { exitCode: 0, reason: "Completed" } } },
      ],
      containerStatuses: [{ name: "check", state: { running: { startedAt: new Date().toISOString() } } }],
    },
  };
}

const ended = (pod: Record<string, any>, code: number, reason = "Completed") => ({
  ...pod,
  status: { ...pod.status, phase: code === 0 ? "Succeeded" : "Failed", containerStatuses: [{ name: "check", state: { terminated: { exitCode: code, reason } } }] },
});

/** An agent over a fake cluster of pods and Secrets by name. */
function agentWith(pods: Map<string, Record<string, any>>, secrets = new Set<string>(), text: (p: string) => Promise<string> = async () => "1240 passed") {
  const events: string[] = [];
  const kube = {
    create: async (_p: string, body: Record<string, any>) => {
      if (body.kind === "Pod") {
        events.push(`create ${body.metadata.name}`);
        pods.set(body.metadata.name, running({ name: body.metadata.name }));
      }
      return body;
    },
    get: async (p: string) => pods.get(p.split("/pods/")[1] ?? "") ?? null,
    text,
    remove: async (p: string) => {
      const [, kind, name] = /\/(pods|secrets)\/([^/]+)$/.exec(p) ?? [];
      events.push(`remove ${kind} ${name}`);
      if (kind === "pods") pods.delete(name);
      else secrets.delete(name);
    },
    list: async (p: string) => (p.includes("/pods?") ? [...pods.values()] : [...secrets].map((name) => ({ metadata: { name } }))),
  } as unknown as Kube;
  const agent = new Agent(cfg, kube);
  agent.served.set(client.id, client);
  agent.call = async () => ({}) as never;
  return { agent, events };
}

describe("why a check's pod ended (AFK-4200)", () => {
  it("names a kill at its limit with the container and its limit, setup's or the check's", () => {
    const pod = running();
    const killed = { ...pod, status: { ...pod.status, phase: "Failed", containerStatuses: [{ name: "check", state: { terminated: { exitCode: 137, reason: "OOMKilled", finishedAt: "2026-11-01T04:30:00Z" } } }] } };
    expect(checkPodEndOf(killed, false)).toEqual({ reason: "oom_killed", container: "check", limitBytes: 3.5 * 1024 ** 3 });
    const setupKilled = { ...pod, status: { phase: "Failed", initContainerStatuses: [{ name: "setup", state: { terminated: { exitCode: 137, reason: "OOMKilled" } } }] } };
    expect(checkPodEndOf(setupKilled, false)).toEqual({ reason: "oom_killed", container: "setup", limitBytes: 1.5 * 1024 ** 3 });
  });

  it("reads an eviction, a drain, a lost node, and a pod gone with nothing to say", () => {
    const pod = running();
    expect(checkPodEndOf({ ...pod, status: { ...pod.status, phase: "Failed", reason: "Evicted" } }, false)).toEqual({ reason: "evicted" });
    const drained = { ...pod, status: { ...pod.status, conditions: [{ type: "DisruptionTarget", status: "True", reason: "EvictionByEvictionAPI" }] } };
    expect(checkPodEndOf(drained, true)).toEqual({ reason: "deleted" });
    const lost = { ...pod, status: { ...pod.status, conditions: [{ type: "DisruptionTarget", status: "True", reason: "DeletionByTaintManager" }] } };
    expect(checkPodEndOf(lost, true)).toEqual({ reason: "node_lost" });
    expect(checkPodEndOf(pod, true)).toEqual({ reason: "deleted" });
    expect(checkPodEndOf(null, true)).toEqual({ reason: "deleted" });
  });

  it("says nothing of a pod that passed or failed on its own", () => {
    expect(checkPodEndOf(ended(running(), 0), false)).toBeNull();
    expect(checkPodEndOf(ended(running(), 1, "Error"), false)).toBeNull();
  });

  it("reads a session's pod as it did, through the same reader", () => {
    const pod = { metadata: { uid: "u1" }, spec: { containers: [{ name: "session", resources: { limits: { memory: "4Gi" } } }] }, status: { containerStatuses: [{ name: "session", lastState: { terminated: { reason: "OOMKilled", finishedAt: "2026-11-01T04:30:00Z" } } }] } };
    expect(podEndOf(pod, "s1")).toEqual({ key: "u1/oom_killed", session: "s1", reason: "oom_killed", at: "2026-11-01T04:30:00Z", limitBytes: 4 * 1024 ** 3, message: null });
    const evicted = { metadata: { uid: "u2" }, spec: pod.spec, status: { reason: "Evicted" } };
    expect(podEndOf(evicted, "s1")).toMatchObject({ reason: "evicted", limitBytes: 4 * 1024 ** 3 });
  });

  it("answers a check whose pod was removed mid-run with how it ended", async () => {
    const pods = new Map<string, Record<string, any>>();
    const { agent, events } = agentWith(pods);
    const r = agent.check(args, "cell/t");
    await vi.waitFor(() => expect(events).toContain(`create ${args.name}`));
    const pod = pods.get(args.name)!;
    pods.set(args.name, { ...pod, metadata: { ...pod.metadata, deletionTimestamp: new Date().toISOString() } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    pods.delete(args.name);
    expect(await r).toMatchObject({ error: "the check's pod was removed before it finished", podEnd: { reason: "deleted" } });
  });

  it("answers a check killed at its limit with its container and limit", async () => {
    const pods = new Map<string, Record<string, any>>();
    const { agent, events } = agentWith(pods);
    const r = agent.check(args, "cell/t");
    await vi.waitFor(() => expect(events).toContain(`create ${args.name}`));
    pods.set(args.name, ended(pods.get(args.name)!, 137, "OOMKilled"));
    expect(await r).toMatchObject({ check: { code: 137, reason: "OOMKilled" }, podEnd: { reason: "oom_killed", container: "check", limitBytes: 3.5 * 1024 ** 3 } });
  });
});

describe("a check pod an agent's restart left running (AFK-4200)", () => {
  it("is read from the pod checkPod makes: its tree's offer, its report's token and its setup", () => {
    expect(rewatchOf(running())).toMatchObject({ tree: args.tree, report: null, handBack: null, setup: true });
    expect(rewatchOf(running({ report: "test-results/vitest.json" }, TOKEN))).toMatchObject({ tree: args.tree, report: TOKEN });
  });

  it("reads its tree's offer whether its pod asked for the tree gzipped or, made by an agent before AFK-13362, plain", () => {
    const pod = running();
    const tree = pod.spec.initContainers.find((c: Record<string, any>) => c.name === "tree");
    expect(tree.command[2]).toContain(`/trees/${args.tree}?packed=gzip"`);
    const older = { ...pod, spec: { ...pod.spec, initContainers: pod.spec.initContainers.map((c: Record<string, any>) => (c === tree ? { ...c, command: [c.command[0], c.command[1], c.command[2].replaceAll("?packed=gzip", "")] } : c)) } };
    expect(rewatchOf(older)).toMatchObject({ tree: args.tree });
    const other = { ...pod, spec: { ...pod.spec, initContainers: pod.spec.initContainers.map((c: Record<string, any>) => (c === tree ? { ...c, command: [c.command[0], c.command[1], c.command[2].replaceAll("?packed=gzip", "?packed=zstd")] } : c)) } };
    expect(rewatchOf(other)).toMatchObject({ why: "its tree's offer can't be read from it" });
  });

  it("carries the candidate the hub named, from its annotation, and nothing but a tree hash (AFK-5010)", () => {
    expect(rewatchOf(running())).toMatchObject({ candidate: args.candidate });
    expect(rewatchOf(running({ candidate: undefined }))).toMatchObject({ candidate: null });
    const pod = running();
    expect(rewatchOf({ ...pod, metadata: { ...pod.metadata, annotations: { "afk.dev-squad.com/candidate": "not a hash" } } })).toMatchObject({ candidate: null });
  });

  it("reads a hand-back pod's token, unless its check passed and its hand-back has already ended (AFK-5010)", () => {
    expect(rewatchOf(running({ handsBack: true }, TOKEN))).toMatchObject({ handBack: TOKEN });
    const pod = running({ handsBack: true }, TOKEN);
    const sent = { ...pod, status: { ...pod.status, containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0 } } }, { name: "hand-back", state: { terminated: { exitCode: 0 } } }] } };
    expect(rewatchOf(sent)).toMatchObject({ why: expect.stringMatching(/hand-back ended/) });
  });

  it("isn't watched again where its pod needs a token only the last life held, runs services, or is going", () => {
    const back = running({ handsBack: true }, TOKEN);
    const recording = { ...back, spec: { ...back.spec, containers: back.spec.containers.map((c: Record<string, any>) => (c.name === "hand-back" ? { ...c, env: [...c.env, { name: "RECORD_URL", value: `http://agent:8082/recordings/${TOKEN}` }] } : c)) } };
    expect(rewatchOf(recording)).toMatchObject({ why: expect.stringMatching(/hands a recording back/) });
    expect(rewatchOf(running({ services: [{ name: "pg", image: "postgres:17", command: null, env: {}, ports: [5432], files: [], aliases: [], health: null, memoryBytes: 1 << 28, cpuMillis: null }] }))).toMatchObject({ why: "it runs services" });
    const going = running();
    expect(rewatchOf({ ...going, metadata: { ...going.metadata, deletionTimestamp: new Date().toISOString() } })).toMatchObject({ why: "it is going" });
  });

  it("is read for its answer where it ended while no agent watched it (AFK-7730)", async () => {
    expect(rewatchOf(ended(running(), 0))).toMatchObject({ tree: "t".repeat(32), candidate: "f".repeat(40) });
    const pods = new Map<string, Record<string, any>>([[args.name, ended(running(), 1, "Error")]]);
    const { agent } = agentWith(pods);
    await agent.rewatchCheckPods();
    await vi.waitFor(() => expect(agent.inflight.size).toBe(0));
    const since = new Date(Date.now() - 60_000).toISOString();
    expect(await agent.check({ ...args, tree: "n".repeat(32), adopt: { since } }, "cell/new-server")).toMatchObject({ check: { code: 1, output: "1240 passed" }, adopted: { how: "kept", pod: args.name } });
  });

  it("reads an ended pod's log across a kubelet's EOF once watched again after a handover (AFK-7730, AFK-8597)", async () => {
    const pods = new Map<string, Record<string, any>>([[args.name, ended(running(), 0)]]);
    let reads = 0;
    // The API server's 500 with the kubelet's EOF, as AFK-8597 read it, twice before the log answers.
    const text = async (p: string) => {
      if (++reads <= 2) throw new Error(`GET ${p}: 500 Get "https://10.0.0.4:10250/containerLogs/${NS}/${args.name}/check?tailLines=2000": EOF`);
      return "1240 passed";
    };
    const { agent } = agentWith(pods, new Set(), text);
    await agent.rewatchCheckPods();
    await vi.waitFor(() => expect(agent.inflight.size).toBe(0));
    expect(reads).toBeGreaterThan(2);
    const since = new Date(Date.now() - 60_000).toISOString();
    expect(await agent.check({ ...args, adopt: { since } }, "cell/new-server")).toMatchObject({ check: { code: 0, output: "1240 passed" }, adopted: { how: "kept", pod: args.name } });
  });

  it("names why it wasn't watched again to the adopt that asks for it, once the sweep has removed it (AFK-7730)", async () => {
    const pods = new Map<string, Record<string, any>>([[args.name, running({ services: [{ name: "pg", image: "postgres:17", command: null, env: {}, ports: [5432], files: [], aliases: [], health: null, memoryBytes: 1 << 28, cpuMillis: null }] })]]);
    const { agent } = agentWith(pods);
    await agent.rewatchCheckPods();
    await agent.sweepCheckPods();
    expect(pods.size).toBe(0);
    const since = new Date(Date.now() - 60_000).toISOString();
    expect((await agent.check({ ...args, adopt: { since } }, "cell/new-server")).adopted).toEqual({ how: "lost", pod: args.name, why: "this agent didn't watch its pod again after its restart, as it runs services" });
  });

  it("is joined by the hub's ask again, adopt or plain, and answers it; the sweep spares it and its Secret while it runs", async () => {
    const pods = new Map<string, Record<string, any>>([[args.name, running()]]);
    const secrets = new Set([args.name]);
    const { agent, events } = agentWith(pods, secrets);
    await agent.rewatchCheckPods();
    await agent.sweepCheckPods();
    expect(events).toEqual([]);
    expect(agent.checking.has(`${NS}/${args.name}`)).toBe(true);
    // The hub that lost the task asks again with the same offer; another task asks plainly for the same name.
    const adopted = agent.check({ ...args, adopt: { since: new Date(Date.now() - 60_000).toISOString() } }, "cell/again");
    const plain = agent.check(args, "cell/plain");
    await vi.waitFor(() => expect([...agent.inflight.values()][0].listeners).toEqual(new Set(["cell/again", "cell/plain"])));
    pods.set(args.name, ended(pods.get(args.name)!, 0));
    const [a, b] = await Promise.all([adopted, plain]);
    expect(a).toMatchObject({ check: { code: 0, output: "1240 passed" }, adopted: { how: "joined", pod: args.name } });
    expect(b).toMatchObject({ check: { code: 0 } });
    // Never made a second time; gone, with its Secret, once it ended.
    expect(events.filter((e) => e.startsWith("create"))).toEqual([]);
    await vi.waitFor(() => expect(events).toEqual([`remove pods ${args.name}`, `remove secrets ${args.name}`]));
    expect(agent.checking.size).toBe(0);
  });

  it("answers from its keep once it ended unasked, by its offer's token, and not for another offer", async () => {
    const pods = new Map<string, Record<string, any>>([[args.name, running()]]);
    const { agent } = agentWith(pods);
    await agent.rewatchCheckPods();
    pods.set(args.name, ended(pods.get(args.name)!, 1, "Error"));
    await vi.waitFor(() => expect(agent.inflight.size).toBe(0));
    const since = new Date(Date.now() - 60_000).toISOString();
    expect(await agent.check({ ...args, adopt: { since } }, "cell/again")).toMatchObject({ check: { code: 1 }, adopted: { how: "kept" } });
    expect((await agent.check({ ...args, candidate: undefined, tree: "u".repeat(32), adopt: { since } }, "cell/other")).adopted).toMatchObject({ how: "lost" });
  });

  it("sweeps a pod it can't join, and removes one nobody asks for within its claim", async () => {
    const other = "afk-check-9f8e7d6c";
    const pods = new Map<string, Record<string, any>>([
      [args.name, running()],
      [other, running({ name: other, services: [{ name: "pg", image: "postgres:17", command: null, env: {}, ports: [5432], files: [], aliases: [], health: null, memoryBytes: 1 << 28, cpuMillis: null }] })],
    ]);
    const { agent, events } = agentWith(pods);
    await agent.rewatchCheckPods();
    await agent.sweepCheckPods();
    expect(events).toEqual([`remove pods ${other}`]);
    // CELL_REWATCH_CLAIM_MS is 300 ms here: unclaimed, it goes.
    await vi.waitFor(() => expect(events).toContain(`remove pods ${args.name}`), { timeout: 2_000 });
    await vi.waitFor(() => expect(agent.checking.size).toBe(0));
  });
});

describe("a check pod both the hub's and the agent's restarts met (AFK-5010)", () => {
  const since = () => new Date(Date.now() - 60_000).toISOString();
  /** The new server's ask again: the same run and candidate, under a tree offer it minted itself. */
  const newServer = { ...args, tree: "n".repeat(32) };

  it("is joined by a new server's adopt by its candidate, keeps its run and passes", async () => {
    const pods = new Map<string, Record<string, any>>([[args.name, running()]]);
    const { agent, events } = agentWith(pods);
    await agent.rewatchCheckPods();
    const adopted = agent.check({ ...newServer, adopt: { since: since() } }, "cell/new-server");
    await vi.waitFor(() => expect([...agent.inflight.values()][0].listeners).toEqual(new Set(["cell/new-server"])));
    pods.set(args.name, ended(pods.get(args.name)!, 0));
    expect(await adopted).toMatchObject({ check: { code: 0, output: "1240 passed" }, error: null, adopted: { how: "joined", pod: args.name } });
    expect(events.filter((e) => e.startsWith("create"))).toEqual([]);
  });

  it("answers from its keep by its candidate once it ended unasked", async () => {
    const pods = new Map<string, Record<string, any>>([[args.name, running()]]);
    const { agent } = agentWith(pods);
    await agent.rewatchCheckPods();
    pods.set(args.name, ended(pods.get(args.name)!, 0));
    await vi.waitFor(() => expect(agent.inflight.size).toBe(0));
    expect(await agent.check({ ...newServer, adopt: { since: since() } }, "cell/new-server")).toMatchObject({ check: { code: 0 }, adopted: { how: "kept" } });
    expect((await agent.check({ ...newServer, candidate: "e".repeat(40), adopt: { since: since() } }, "cell/other")).adopted).toMatchObject({ how: "lost", why: "it checked another tree than this run's" });
  });

  it("answers with the tree's words where the pod it watched again fails its fetch on the old server's offer (AFK-5702)", async () => {
    const fetching = running();
    const pending = { ...fetching, status: { phase: "Pending", initContainerStatuses: [{ name: "tree", state: { running: {} } }], containerStatuses: [] } };
    const pods = new Map<string, Record<string, any>>([[args.name, pending]]);
    const { agent } = agentWith(pods);
    const kube = (agent as unknown as { kube: Kube }).kube as unknown as Record<string, unknown>;
    kube.text = async (p: string) => (p.includes("container=tree") ? "wget: server returned error: HTTP/1.1 404 Not Found" : "");
    await agent.rewatchCheckPods();
    const adopted = agent.check({ ...newServer, adopt: { since: since() } }, "cell/new-server");
    await vi.waitFor(() => expect([...agent.inflight.values()][0].listeners.size).toBe(1));
    pods.set(args.name, { ...pending, status: { phase: "Failed", initContainerStatuses: [{ name: "tree", state: { terminated: { exitCode: 1, reason: "Error" } } }], containerStatuses: [] } });
    const r = await adopted;
    expect(r).toMatchObject({ setup: null, check: null, adopted: { how: "joined", pod: args.name } });
    expect(r.error).toBe("the candidate's tree did not reach the pod: wget: server returned error: HTTP/1.1 404 Not Found");
  });

  it("keeps a pod watched again that passed its deadline fetching its tree as its deadline, not its tree", async () => {
    const fetching = running();
    const pending = { ...fetching, status: { phase: "Pending", initContainerStatuses: [{ name: "tree", state: { running: {} } }], containerStatuses: [] } };
    const pods = new Map<string, Record<string, any>>([[args.name, pending]]);
    const { agent } = agentWith(pods);
    await agent.rewatchCheckPods();
    const adopted = agent.check({ ...newServer, adopt: { since: since() } }, "cell/new-server");
    await vi.waitFor(() => expect([...agent.inflight.values()][0].listeners.size).toBe(1));
    pods.set(args.name, { ...pending, status: { phase: "Failed", reason: "DeadlineExceeded", initContainerStatuses: [{ name: "tree", state: { terminated: { exitCode: 137, reason: "Error" } } }], containerStatuses: [] } });
    expect((await adopted).error).toBe("the check's pod passed its deadline");
  });

  it("hands back the files a hand-back pod sends the agent that watched it again", async () => {
    const pods = new Map<string, Record<string, any>>([[args.name, running({ handsBack: true }, TOKEN)]]);
    const { agent } = agentWith(pods);
    await agent.rewatchCheckPods();
    const adopted = agent.check({ ...newServer, handsBack: true, adopt: { since: since() } }, "cell/new-server");
    await vi.waitFor(() => expect([...agent.inflight.values()][0].listeners.size).toBe(1));
    const pod = pods.get(args.name)!;
    pods.set(args.name, { ...pod, status: { ...pod.status, containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0 } } }, { name: "hand-back", state: { running: {} } }] } });
    const body = { files: [{ path: "src/x.ts", content: "eA==" }], removed: [], odd: [] };
    agent.handBacks.get(TOKEN)!.body = body;
    expect(await adopted).toMatchObject({ check: { code: 0 }, error: null, handBack: body, adopted: { how: "joined" } });
    await vi.waitFor(() => expect(agent.handBacks.size).toBe(0));
  });

  it("is lost, not failed, where its files never reached the agent that watched it again", async () => {
    const pods = new Map<string, Record<string, any>>([[args.name, running({ handsBack: true }, TOKEN)]]);
    const { agent } = agentWith(pods);
    await agent.rewatchCheckPods();
    const adopted = agent.check({ ...newServer, handsBack: true, adopt: { since: since() } }, "cell/new-server");
    await vi.waitFor(() => expect([...agent.inflight.values()][0].listeners.size).toBe(1));
    pods.set(args.name, ended(pods.get(args.name)!, 0));
    expect((await adopted).adopted).toMatchObject({ how: "lost", why: expect.stringMatching(/never reached the agent that watched it again/) });
    // Never kept as a pass either: an adopt after it ended reads it as lost.
    expect((await agent.check({ ...newServer, handsBack: true, adopt: { since: since() } }, "cell/later")).adopted).toMatchObject({ how: "lost" });
  });

  it("ends failed, the change's, not lost, where the agent that watched it again finds its hand-back refused for its size (AFK-12596)", async () => {
    const pods = new Map<string, Record<string, any>>([[args.name, running({ handsBack: true }, TOKEN)]]);
    const { agent } = agentWith(pods);
    await agent.rewatchCheckPods();
    const adopted = agent.check({ ...newServer, handsBack: true, adopt: { since: since() } }, "cell/new-server");
    await vi.waitFor(() => expect([...agent.inflight.values()][0].listeners.size).toBe(1));
    const pod = pods.get(args.name)!;
    pods.set(args.name, { ...pod, status: { ...pod.status, phase: "Failed", containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0, reason: "Completed" } } }, { name: "hand-back", state: { terminated: { exitCode: HAND_BACK_TOO_LARGE_EXIT } } }] } });
    const r = await adopted;
    expect(r.adopted).toMatchObject({ how: "joined" });
    expect(r.check).toMatchObject({ code: null, reason: "HandBackTooLarge" });
    expect(r.error).toMatch(/^the check passed, but .+: commit what the check regenerates on the branch, so its landing hands nothing back$/);
    expect(r.handBack).toBeUndefined();
  });

  it("answers a plain ask again HandBackLost with its hand-back's words, never passed without its files", async () => {
    const pods = new Map<string, Record<string, any>>([[args.name, running({ handsBack: true }, TOKEN)]]);
    const { agent } = agentWith(pods);
    await agent.rewatchCheckPods();
    const plain = agent.check({ ...args, handsBack: true }, "cell/plain");
    await vi.waitFor(() => expect([...agent.inflight.values()][0].listeners.size).toBe(1));
    pods.set(args.name, ended(pods.get(args.name)!, 0));
    const r = await plain;
    expect(r.check).toMatchObject({ code: null, reason: "HandBackLost" });
    expect(r.error).toMatch(/^the check passed, but what it handed back never reached the cell's agent: 1240 passed/);
    expect(r.handBack).toBeUndefined();
  });
});

describe("a pod's end on the wire (AFK-4200)", () => {
  it("reaches the hub's reader whole, through JSON, as the agent says it", async () => {
    const { checkResultOf } = await import("../src/lib/cells/checks.ts");
    const pod = running();
    const killed = { ...pod, status: { ...pod.status, phase: "Failed", containerStatuses: [{ name: "check", state: { terminated: { exitCode: 137, reason: "OOMKilled" } } }] } };
    for (const end of [checkPodEndOf(killed, false), checkPodEndOf(pod, true)]) {
      const sent = { setup: null, check: null, error: null, podEnd: end };
      expect(checkResultOf(JSON.parse(JSON.stringify(sent))).podEnd).toEqual(end);
    }
    expect(checkResultOf({ setup: null, check: null, error: null, podEnd: { reason: "gone" } }).podEnd).toBeUndefined();
  });
});
