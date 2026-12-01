import { describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";

/**
 * A check's service that fails in its pod (AFK-11425): the kubelet starts
 * it again at once, so the line says how the instance that ended ended (an
 * exit, or a startup probe it gave up on) and what that instance logged,
 * read with `previous=true`. A fake kube stands in for the cluster, the pod
 * made by `checkPod` itself.
 */

// Read at import, so set first.
vi.stubEnv("CELL_CHECK_POLL_MS", "10");
vi.stubEnv("CELL_CHECK_PROGRESS_MS", "0");
vi.stubEnv("CELL_CHECK_LOG_GAP_MS", "5");
const { Agent, checkPod, readConfig, serviceFailure } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
const client = { id: "c1", slug: "personal", name: "Personal" };
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-5e1f0a2b",
  image: "node:24",
  run: "pnpm test",
  setup: null,
  setupImage: "node:24",
  env: { CI: "1" },
  memoryBytes: 2 * 1024 ** 3,
  cpuMillis: null,
  setupMemoryBytes: 512 * 1024 ** 2,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [{ name: "web", image: "acme/web:1", command: ["sh", "-c", "node server.js"], env: {}, ports: [8080], files: [], aliases: [], health: "curl -fs localhost:8080/health", memoryBytes: 1 << 28, cpuMillis: null }],
  tree: "t".repeat(32),
  repos: [],
};

const PREVIOUS = "listening on 8080\nError: connect ECONNREFUSED 127.0.0.1:5432\n    at TCPConnectWrap.afterConnect";

/** The pod as `checkPod` makes it, its service started again after `lastState`, the check still waiting behind it. */
function restarted(madeAt: string, lastState: Record<string, any>): Record<string, any> {
  const pod = checkPod(cfg, client, args, { net: null, gatewayCa: null, handBack: null });
  return {
    ...pod,
    metadata: { ...pod.metadata, creationTimestamp: madeAt },
    status: {
      phase: "Pending",
      initContainerStatuses: [
        { name: "tree", restartCount: 0, state: { terminated: { exitCode: 0, reason: "Completed" } } },
        { name: "svc-web", restartCount: 1, state: { running: { startedAt: new Date().toISOString() } }, lastState: { terminated: lastState } },
      ],
      containerStatuses: [{ name: "check", restartCount: 0, state: { waiting: { reason: "PodInitializing" } } }],
    },
  };
}

/** An agent over a fake cluster: the pod is made, then shown as `then` gives it; logs and events as given. */
function agentWith(then: (made: Record<string, any>) => Record<string, any>, events: Record<string, any>[], previous: (p: string) => Promise<string> = async () => PREVIOUS) {
  const reads: string[] = [];
  let pod: Record<string, any> | null = null;
  const kube = {
    create: async (_p: string, body: Record<string, any>) => {
      if (body.kind === "Pod") pod = then(body);
      return body;
    },
    get: async () => pod,
    text: async (p: string) => {
      reads.push(p);
      // The instance running now has only just started, and says nothing yet.
      return p.includes("container=svc-web") && p.includes("previous=true") ? previous(p) : "";
    },
    remove: async () => {
      pod = null;
    },
    list: async (p: string) => {
      reads.push(p);
      return p.includes("/events?") ? events : [];
    },
  } as unknown as Kube;
  const agent = new Agent(cfg, kube);
  agent.served.set(client.id, client);
  agent.call = async () => ({}) as never;
  return { agent, reads };
}

const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
const own = { kind: "Pod", name: args.name, fieldPath: "spec.initContainers{svc-web}" };

describe("a check's service that fails in its pod (AFK-11425)", () => {
  it("that exited is reported with its exit code, its reason and the last lines the instance that exited logged", async () => {
    const { agent, reads } = agentWith(() => restarted(ago(30), { exitCode: 1, reason: "Error", finishedAt: ago(2) }), []);
    const r = await agent.check(args, "cell/t");
    expect(r.error).toBe(`service web exited with code 1 (Error); the last lines the instance that ended logged:\n${PREVIOUS}`);
    expect(reads.some((p) => p.includes("container=svc-web&previous=true"))).toBe(true);
  });

  it("whose startup probe never passed is reported as such, with the probe's last output and the last lines it logged", async () => {
    const events = [
      { reason: "Started", message: "Started container svc-web", involvedObject: own, lastTimestamp: ago(25) },
      { reason: "Unhealthy", message: "Startup probe failed: curl: (7) Failed to connect to localhost port 8080", count: 59, involvedObject: own, lastTimestamp: ago(4) },
      { reason: "Unhealthy", message: "Startup probe failed: curl: (22) The requested URL returned error: 503", count: 1, involvedObject: own, lastTimestamp: ago(3) },
      { reason: "Killing", message: "Container svc-web failed startup probe, will be restarted", involvedObject: own, lastTimestamp: ago(3) },
      // Another container's, and one from an earlier pod of the same name, are not this service's.
      { reason: "Unhealthy", message: "Startup probe failed: nope", involvedObject: { ...own, fieldPath: "spec.initContainers{forwarder}" }, lastTimestamp: ago(3) },
      { reason: "Unhealthy", message: "Startup probe failed: from before", involvedObject: own, lastTimestamp: ago(600) },
    ];
    const { agent } = agentWith(() => restarted(ago(30), { exitCode: 137, reason: "Error", finishedAt: ago(2) }), events);
    const r = await agent.check(args, "cell/t");
    expect(r.error).toBe(
      "service web never passed its health check: its startup probe failed 60 times, last saying: curl: (22) The requested URL returned error: 503, so the kubelet stopped it with code 137 (Error) and started it again;" +
        ` the last lines the instance that ended logged:\n${PREVIOUS}`,
    );
  });

  it("whose ended instance's log can't be read says why, never that it logged nothing", async () => {
    const lost = async (p: string) => {
      throw new Error(`GET ${p}: 400 previous terminated container "svc-web" in pod "${args.name}" not found`);
    };
    const { agent } = agentWith(() => restarted(ago(30), { exitCode: 1, reason: "Error", finishedAt: ago(2) }), [], lost);
    const r = await agent.check(args, "cell/t");
    expect(r.error).toMatch(/^service web exited with code 1 \(Error\); the log of the instance that ended couldn't be read: GET .*: 400 previous terminated container "svc-web" .* not found$/);
    expect(r.error).not.toContain("logged nothing");
  });

  it("that never started says what the kubelet said of it, and that it logged nothing", () => {
    const pod = restarted(ago(30), { exitCode: 128, reason: "StartError", message: 'exec: "server": executable file not found in $PATH: unknown' });
    expect(serviceFailure(pod, "svc-web", [], { lines: "" })).toBe(`service web exited with code 128 (StartError): exec: "server": executable file not found in $PATH: unknown; the instance that ended logged nothing`);
  });

  it("killed by its probe with the pod's events gone still says the probe stopped it, where its exit is a kill", () => {
    const events = [{ reason: "Unhealthy", message: "Startup probe failed: ", involvedObject: own, lastTimestamp: ago(3) }];
    expect(serviceFailure(restarted(ago(30), { exitCode: 137, reason: "Error" }), "svc-web", events, { lines: "x" })).toBe(
      "service web never passed its health check: its startup probe failed 1 time, so the kubelet stopped it with code 137 (Error) and started it again; the last lines the instance that ended logged:\nx",
    );
    expect(serviceFailure(restarted(ago(30), { exitCode: 2, reason: "Error" }), "svc-web", events, { lines: "x" })).toMatch(/^service web exited with code 2 \(Error\);/);
  });
});
