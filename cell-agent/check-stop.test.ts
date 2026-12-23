import { describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";

/**
 * A check the hub stops before its cell's agent holds it (AFK-14879): the
 * stop is kept, so the check's task, reaching the agent after it or while
 * its run is readied or its pod made, leaves no pod in the cell. The
 * cluster is stubbed.
 */

// Read at import, so set first: quick polls.
vi.stubEnv("CELL_CHECK_POLL_MS", "10");
const { Agent, STOPPED_UNMADE, STOPS_KEPT, checkPod, readConfig } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
const client = { id: "c1", slug: "acme", name: "Acme" };
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "pnpm test",
  setup: null,
  setupImage: "node:24",
  env: {},
  memoryBytes: 1024 ** 3,
  cpuMillis: null,
  setupMemoryBytes: 1024 ** 3,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
};
const ns = checkPod(cfg, client, args).metadata.namespace as string;
const path = `/api/v1/namespaces/${ns}/pods/${args.name}`;

/**
 * An agent on a cluster that makes and removes pods, each pod ending passed
 * unless it was removed: `making` runs as the pod is asked for, before the
 * cluster holds it, and `watched` as the agent first reads it.
 */
function agentOn(o: { making?: (agent: InstanceType<typeof Agent>) => Promise<void>; watched?: (agent: InstanceType<typeof Agent>) => Promise<void> } = {}) {
  const made: string[] = [];
  const pods = new Set<string>();
  const ended = { metadata: { name: args.name }, spec: { nodeName: "n1" }, status: { phase: "Succeeded", containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0, reason: "Completed" } } }] } };
  let read = false;
  const kube = {
    list: async () => [],
    create: async (p: string, body: Record<string, any>) => {
      if (p.endsWith("/pods")) {
        await o.making?.(agent);
        made.push(String(body.metadata?.name));
        pods.add(`${p}/${body.metadata?.name}`);
      }
      return body;
    },
    get: async (p: string) => {
      if (!read && pods.has(p)) {
        read = true;
        await o.watched?.(agent);
      }
      return pods.has(p) ? ended : null;
    },
    text: async () => "ok\n",
    remove: async (p: string) => void pods.delete(p),
  } as unknown as Kube;
  const agent = new Agent(cfg, kube);
  agent.served.set(client.id, client);
  return { agent, made, pods };
}

const stop = async (agent: InstanceType<typeof Agent>) => void (await agent.checkStop({ clientId: "c1", name: args.name }));

describe("a check the hub stopped before its agent held it (AFK-14879)", () => {
  it("makes no pod where the stop came first, and answers why in the error it always had", async () => {
    const { agent, made } = agentOn();
    expect(await agent.checkStop({ clientId: "c1", name: args.name })).toEqual({ removed: false });
    const r = await agent.check(args);
    expect(made).toEqual([]);
    expect(r).toEqual({ setup: null, check: null, error: STOPPED_UNMADE });
    // The stop is used up: the next run under the name, which none is, would run.
    expect(agent.stopsKept.size).toBe(0);
  });

  it("removes the pod at once where the stop came while it was being made", async () => {
    const { agent, made, pods } = agentOn({ making: stop });
    const r = await agent.check(args);
    expect(made).toEqual([args.name]);
    expect(pods.has(path)).toBe(false);
    expect(r.error).toBe("the check's pod was removed before it finished");
    expect(agent.stopsKept.size).toBe(0);
  });

  it("removes a pod it made, as ever, and keeps the stop no longer than its run", async () => {
    const { agent, made, pods } = agentOn({ watched: stop });
    const r = await agent.check(args);
    expect(made).toEqual([args.name]);
    expect(pods.has(path)).toBe(false);
    expect(r.error).toBe("the check's pod was removed before it finished");
    expect(agent.stopsKept.size).toBe(0);
  });

  it("runs a check nobody stopped, and keeps no stop past its run", async () => {
    const { agent, made } = agentOn();
    expect((await agent.check(args)).check).toMatchObject({ code: 0 });
    expect(made).toEqual([args.name]);
    // A stop of a run that already ended is kept only up to the count, oldest first.
    for (let i = 0; i <= STOPS_KEPT; i++) await agent.checkStop({ clientId: "c1", name: `afk-check-${i}` });
    expect(agent.stopsKept.size).toBe(STOPS_KEPT);
    expect(agent.stopsKept.has(`${ns}/afk-check-0`)).toBe(false);
    expect(agent.stopsKept.has(`${ns}/afk-check-${STOPS_KEPT}`)).toBe(true);
  });
});
