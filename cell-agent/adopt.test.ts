import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";

/**
 * A check a hub that restarted asks for again (AFK-4042): the agent joins
 * the pod it still watches, answers with what it kept of one that ended, or
 * removes what is left and says it is lost, never making a pod. A fake kube
 * stands in for the cluster.
 */

vi.stubEnv("CELL_CHECK_POLL_MS", "10");
vi.stubEnv("CELL_CHECK_PROGRESS_MS", "0");
const { Agent, answerKeepBytes, CHECK_LOG_TAIL, CheckAnswers, logTail, pastKeepWords, readConfig } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
const client = { id: "c1", slug: "personal", name: "Personal" };
const NS = "fixture-personal-checks";
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "pnpm test",
  setup: null,
  setupImage: "node:24",
  env: { CI: "1" },
  memoryBytes: 512 * 1024 ** 2,
  cpuMillis: null,
  setupMemoryBytes: 512 * 1024 ** 2,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
  candidate: "f".repeat(40),
};
const PASSED = { status: { phase: "Succeeded", containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0, reason: "Completed" } } }] } };
const RUNNING = { metadata: { labels: { "afk.dev-squad.com/task": "check" } }, status: { phase: "Running", containerStatuses: [{ name: "check", state: { running: {} } }] } };

/** An agent over a fake cluster of pods by name: `ends` says whether a running pod has ended yet. */
function agentWith(pods: Map<string, Record<string, any>>, ends: () => boolean = () => false) {
  const events: string[] = [];
  const kube = {
    create: async (p: string, body: Record<string, any>) => {
      if (body.kind === "Pod") {
        events.push(`create ${body.metadata.name}`);
        pods.set(body.metadata.name, RUNNING);
      }
      return body;
    },
    get: async (p: string) => {
      const name = p.split("/pods/")[1];
      if (!name) return null;
      const pod = pods.get(name) ?? null;
      if (pod === RUNNING && ends()) pods.set(name, PASSED);
      return pods.get(name) ?? null;
    },
    text: async () => "1240 passed",
    remove: async (p: string) => {
      const name = p.split("/pods/")[1];
      if (name) {
        events.push(`remove ${name}`);
        pods.delete(name);
      }
    },
    list: async () => [],
  } as unknown as Kube;
  const agent = new Agent(cfg, kube);
  agent.served.set(client.id, client);
  agent.call = async () => ({}) as never;
  return { agent, events };
}

const adopt = (since = new Date(Date.now() + 1_000).toISOString(), over: Partial<CheckArgs> = {}): CheckArgs => ({ ...args, ...over, adopt: { since } });

describe("a check asked for again by a hub that restarted (AFK-4042)", () => {
  it("joins the pod it still watches, making none, and answers both asks with its one outcome", async () => {
    let done = false;
    const { agent, events } = agentWith(new Map(), () => done);
    const first = agent.check(args, "cell/old");
    await vi.waitFor(() => expect(events).toEqual([`create ${args.name}`]));
    const joined = agent.check(adopt(), "cell/new");
    // Its progress goes to the new task as well as the old.
    await vi.waitFor(() => expect([...agent.inflight.values()][0].listeners).toEqual(new Set(["cell/old", "cell/new"])));
    done = true;
    const [a, b] = await Promise.all([first, joined]);
    expect(a.check).toMatchObject({ code: 0 });
    expect(b).toMatchObject({ check: { code: 0 }, adopted: { how: "joined", pod: args.name } });
    expect(events.filter((e) => e.startsWith("create"))).toHaveLength(1);
  });

  it("answers with what it kept of a check that ended while no hub listened", async () => {
    const { agent, events } = agentWith(new Map(), () => true);
    await agent.check(args, "cell/old");
    const r = await agent.check(adopt(), "cell/new");
    expect(r).toMatchObject({ check: { code: 0 }, adopted: { how: "kept", pod: args.name } });
    expect(events.filter((e) => e.startsWith("create"))).toHaveLength(1);
  });

  it("joins the retry where the run had moved on to it", async () => {
    let done = false;
    const { agent } = agentWith(new Map(), () => done);
    const retry = agent.check({ ...args, name: `${args.name}-retry` }, "cell/old");
    await vi.waitFor(() => expect(agent.inflight.size).toBe(1));
    const joined = agent.check(adopt(), "cell/new");
    done = true;
    await retry;
    expect(await joined).toMatchObject({ adopted: { how: "joined", pod: `${args.name}-retry` } });
  });

  it("removes a running pod of another tree, or of none, and says it is lost only once the pod is gone", async () => {
    for (const candidate of ["e".repeat(40), undefined]) {
      const { agent, events } = agentWith(new Map());
      // A run that named no tree is told from the asker's by its offer's token (AFK-4200): another server's, here.
      const first = agent.check({ ...args, candidate, ...(candidate ? {} : { tree: "u".repeat(32) }) }, "cell/old");
      await vi.waitFor(() => expect(events).toEqual([`create ${args.name}`]));
      const r = await agent.check(adopt(), "cell/new");
      expect(r.adopted).toMatchObject({ how: "lost", pod: args.name });
      expect(r.adopted?.why).toMatch(candidate ? /another tree/ : /named no tree/);
      // The pod was gone before the answer: the run the hub starts next has its room.
      expect(events).toContain(`remove ${args.name}`);
      expect(await first).toMatchObject({ error: "the check's pod was removed before it finished" });
    }
  });

  it("removes a pod no task of its own watches and waits until it is gone, then says it is lost", async () => {
    const pods = new Map<string, Record<string, any>>([[args.name, RUNNING]]);
    const { agent, events } = agentWith(pods);
    let gets = 0;
    const get = agent.kube.get.bind(agent.kube);
    // The pod lingers a few reads after its removal, terminating.
    let lingering = 0;
    agent.kube.get = async (p: string) => {
      gets++;
      if (p.endsWith(`/pods/${args.name}`) && events.includes(`remove ${args.name}`) && lingering++ < 3) return RUNNING;
      return get(p);
    };
    const r = await agent.check(adopt(), "cell/new");
    expect(r.adopted).toMatchObject({ how: "lost", pod: args.name });
    expect(lingering).toBeGreaterThanOrEqual(3);
    expect(pods.has(args.name)).toBe(false);
    expect(gets).toBeGreaterThan(3);
    expect(events.some((e) => e.startsWith("create"))).toBe(false);
  });

  it("removes only a pod labelled as a check", async () => {
    const pods = new Map<string, Record<string, any>>([[args.name, { metadata: { labels: {} }, status: { phase: "Running" } }]]);
    const { agent, events } = agentWith(pods);
    const r = await agent.check(adopt(), "cell/new");
    expect(events).toEqual([]);
    expect(r.adopted?.how).toBe("unstarted");
  });

  it("says a run it never made a pod for never started, so the hub runs it under the same name", async () => {
    const { agent, events } = agentWith(new Map());
    expect(await agent.check(adopt(), "cell/new")).toEqual({ setup: null, check: null, error: null, adopted: { how: "unstarted", pod: args.name } });
    expect(events).toEqual([]);
  });

  it("says a run is lost where a pod of it was made and its answer has gone, or it can't know, having started after the run", async () => {
    const { agent } = agentWith(new Map(), () => true);
    await agent.check(args, "cell/old");
    agent.checkAnswers.answers.clear();
    agent.checkAnswers.bytes = 0;
    expect((await agent.check(adopt(), "cell/new")).adopted).toMatchObject({ how: "lost", why: expect.stringMatching(/no longer kept/) });
    const fresh = agentWith(new Map()).agent;
    expect((await fresh.check(adopt("2026-11-02T09:00:00.000Z"), "cell/new")).adopted).toMatchObject({ how: "lost", why: expect.stringMatching(/started after the run did/) });
  });

  it("says at each hello that it adopts", async () => {
    const { agent } = agentWith(new Map());
    const calls: [string, any][] = [];
    agent.call = async (_o: string, route: string, body: any) => (calls.push([route, body]), {}) as never;
    agent.nodeArchitectures = async () => ["arm64"];
    agent.readCluster = async () => null as never;
    agent.registryDisk = async () => null as never;
    await agent.hello();
    expect(calls.at(-1)).toEqual(["/api/cells/agent/hello", expect.objectContaining({ adoptsChecks: true })]);
  });
});

describe("what the agent keeps of ended checks (AFK-4042)", () => {
  const answer = (bytes: number) => ({ setup: null, check: { code: 0, reason: "Completed", output: "x".repeat(bytes) }, error: null });

  it("keeps answers within a bound of bytes, the oldest going first, and one past the bound by itself not at all", () => {
    const keep = new CheckAnswers(10_000);
    keep.keep("ns/a", "t", answer(4_000));
    keep.keep("ns/b", "t", answer(4_000));
    keep.keep("ns/c", "t", answer(4_000));
    expect(keep.get("ns/a")).toBeNull();
    expect(keep.get("ns/b")).not.toBeNull();
    expect(keep.get("ns/c")).not.toBeNull();
    expect(keep.bytes).toBeLessThanOrEqual(10_000);
    keep.keep("ns/d", "t", answer(20_000));
    expect(keep.get("ns/d")).toBeNull();
    // Each one the bound dropped is recorded lost with why, which a hub that asks again is told (AFK-8998).
    expect(keep.lostWhy("ns/a")).toBe("its answer was dropped for newer ones, past the 10 KiB the agent keeps of ended checks' answers");
    expect(keep.lostWhy("ns/d")).toBe(pastKeepWords(Buffer.byteLength(JSON.stringify(answer(20_000))), 10_000));
    expect(keep.lostWhy("ns/b")).toBeNull();
  });

  it("keeps a tenth of the agent's own memory limit, the chart's 1Gi where its pod doesn't say (AFK-8998)", () => {
    expect(answerKeepBytes(1024 ** 3)).toBe(107_374_182);
    expect(answerKeepBytes(2 * 1024 ** 3)).toBe(214_748_364);
    expect(answerKeepBytes(null)).toBe(107_374_182);
    expect(pastKeepWords(20 * 1024 ** 2, 96 * 1024 ** 2)).toBe("its answer, 20 MiB, was past the 96 MiB the agent keeps of ended checks' answers");
    // The cell chart hands the agent its own container's limit, whatever sets it.
    const chart = readFileSync(path.join(process.cwd(), "deploy/cell/chart/templates/agent.yaml"), "utf8");
    expect(chart).toContain("- { name: CELL_AGENT_MEMORY, valueFrom: { resourceFieldRef: { containerName: agent, resource: limits.memory } } }");
  });

  it("forgets an answer after half an hour, and that a pod was made only after far longer", () => {
    let now = 0;
    const keep = new CheckAnswers(10_000, () => now);
    keep.ran("ns/a");
    keep.keep("ns/a", "t", answer(10));
    now = 31 * 60_000;
    expect(keep.get("ns/a")).toBeNull();
    // Gone with its time, not the bound: nothing to tell beyond that it's no longer kept.
    expect(keep.lostWhy("ns/a")).toBeNull();
    expect(keep.hasRun("ns/a")).toBe(true);
    now = 13 * 3600_000;
    expect(keep.hasRun("ns/a")).toBe(false);
  });
});

describe("what the agent sends of a check's log (AFK-8998)", () => {
  it("sends as much as the hub keeps of a run's output, marked where it cut", () => {
    expect(CHECK_LOG_TAIL).toBe(16_000);
    expect(logTail("short")).toBe("short");
    const long = `${"a".repeat(20_000)}the end`;
    const sent = logTail(long);
    expect(sent).toHaveLength(CHECK_LOG_TAIL);
    expect(sent.startsWith("…a")).toBe(true);
    expect(sent.endsWith("the end")).toBe(true);
  });
});
