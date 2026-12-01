import { describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";

/**
 * A check pod's log read through a kubelet the API server can't reach
 * (AFK-8597): while OVH swaps a cluster's Konnectivity servers, each read
 * answers the API server's 500 with the kubelet's EOF, and a scan's findings
 * come only in its pod's log. The reads go again until they answer, within
 * one bound for all of a pod's reads, against a fake kube.
 */

// Read at import, so set first: quick polls, short gaps, and a bound of a third of a second.
vi.stubEnv("CELL_CHECK_POLL_MS", "20");
vi.stubEnv("CELL_CHECK_LOG_GAP_MS", "5");
vi.stubEnv("CELL_CHECK_LOG_READ_MS", "300");
const { Agent, checkLogs, logReadLost, readConfig } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
const client = { id: "c1", slug: "personal", name: "Personal" };
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-50f4b995",
  image: "aquasec/trivy:0.76.0",
  run: "trivy fs /work",
  setup: null,
  setupImage: "aquasec/trivy:0.76.0",
  env: { CI: "1" },
  memoryBytes: 2 * 1024 ** 3,
  cpuMillis: null,
  setupMemoryBytes: 512 * 1024 ** 2,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
};

// A read as it failed at 12:00:19 UTC on 20 Nov 2026, but the names.
const eof = (p: string) => new Error(`GET ${p}: 500 Get "https://51.75.168.185:10250/containerLogs/acme-checks/afk-check-50f4b995/check?tailLines=2000": EOF`);
const FINDINGS = "[afk] findings, gzip+base64:\nH4sIAAAAAAAAAwMAAAAAAAAAAAA=\n[afk] end of findings";

/** A kube whose log reads fail with EOF for `ms` from the first, then answer `text`. */
function kubeFailing(ms: number, text = FINDINGS) {
  let from: number | null = null;
  const reads: string[] = [];
  const kube = {
    text: async (p: string) => {
      reads.push(p);
      from ??= Date.now();
      if (Date.now() - from < ms) throw eof(p);
      return text;
    },
  };
  return { kube, reads };
}

describe("a check pod's log read that fails on the way to its kubelet (AFK-8597)", () => {
  it("is read again until it answers, after a gap that doubles", async () => {
    const { kube, reads } = kubeFailing(40);
    const read = checkLogs(kube, "/api/v1/namespaces/acme-checks/pods/afk-check-50f4b995", { waitMs: 5_000, gapMs: 10 });
    expect(await read("container=check&tailLines=2000")).toBe(FINDINGS);
    // 10, 20 and then 40 ms apart: three failed reads before the one that answers.
    expect(reads.length).toBeGreaterThanOrEqual(3);
    expect(reads.length).toBeLessThanOrEqual(5);
  });

  it("gives the failure's words once its bound has passed, and shares the bound with the pod's other reads", async () => {
    const { kube, reads } = kubeFailing(60_000);
    const read = checkLogs(kube, "/api/v1/namespaces/acme-checks/pods/afk-check-50f4b995", { waitMs: 50, gapMs: 10 });
    const started = Date.now();
    expect(await read("container=setup")).toMatch(/: 500 Get .*: EOF$/);
    const first = reads.length;
    expect(first).toBeGreaterThan(1);
    // The next container's read finds the bound already spent, and reads once.
    expect(await read("container=check")).toMatch(/: EOF$/);
    expect(reads.length).toBe(first + 1);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("reads a 4xx once, as the pod's own answer", async () => {
    let reads = 0;
    const kube = { text: async (p: string) => (reads++, Promise.reject(new Error(`GET ${p}: 400 container "keep-in" in pod "afk-check-50f4b995" is waiting to start: PodInitializing`))) };
    expect(await checkLogs(kube, "/pods/x", { waitMs: 5_000, gapMs: 10 })("container=keep-in")).toContain("is waiting to start");
    expect(reads).toBe(1);
  });

  it("tells a read lost on the way from the pod's own refusal", () => {
    expect(logReadLost(eof("/pods/x/log").message)).toBe(true);
    expect(logReadLost("the cluster's API did not answer GET /pods/x/log (tried 5 times)")).toBe(true);
    expect(logReadLost("GET /pods/x/log: 403 forbidden")).toBe(false);
  });
});

describe("the agent's check task, its pod's log unread for a while (AFK-8597)", () => {
  /** An agent over a fake kube whose check pod has Succeeded, and whose log reads go as `text` says. */
  function agentWith(text: (p: string) => Promise<string>) {
    const removed: string[] = [];
    const kube = {
      create: async (_p: string, body: Record<string, any>) => body,
      get: async (p: string) =>
        p.endsWith(`/pods/${args.name}`) ? { status: { phase: "Succeeded", containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0, reason: "Completed" } } }] } } : null,
      text,
      remove: async (p: string) => void removed.push(p),
      list: async () => [],
    } as unknown as Kube;
    const agent = new Agent(cfg, kube);
    agent.served.set(client.id, client);
    return { agent, removed };
  }

  it("answers a scan with its findings once its log reads again", async () => {
    const { kube } = kubeFailing(60);
    const { agent, removed } = agentWith(kube.text);
    const r = await agent.check(args);
    expect(r.error).toBeNull();
    expect(r.check).toMatchObject({ code: 0, output: FINDINGS });
    // Its pod goes only once its log was read.
    expect(removed.some((p) => p.endsWith(`/pods/${args.name}`))).toBe(true);
  });

  it("answers with the failure as its output where the log never reads within the bound, as before", async () => {
    const { kube } = kubeFailing(60_000);
    const { agent } = agentWith(kube.text);
    const started = Date.now();
    const r = await agent.check(args);
    expect(r.check?.output).toMatch(/containerLogs\/acme-checks\/afk-check-50f4b995\/check\?tailLines=2000": EOF$/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
