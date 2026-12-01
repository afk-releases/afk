import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, buildkitWaitsOf, readConfig, type Kube } from "./agent.mts";

// A BuildKit that never became ready says why (AFK-6906): from 07:59 on
// 13 Nov 2026 the cell's BuildKit waited in ContainerCreating for a push
// Secret that had been deleted, and every release build failed with only
// `BuildKit did not come up in 15 minutes`.

const cfg = readConfig({
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
});
const OPEN = "/apis/apps/v1/namespaces/afk-cell-fixture/deployments/buildkit";
const opened = { fenced: false, buildkit: { addr: "tcp://buildkit.afk-cell-fixture.svc:1234", client: null }, gateway: null, proxy: {} } as never;
const mounting = "MountVolume.SetUp failed for volume \"push\" : secret \"zot-builder\" not found";
// As the API showed buildkit-6bdc7dd878-77jg2 at 09:14 on 13 Nov.
const creating = {
  metadata: { name: "buildkit-6bdc7dd878-77jg2" },
  status: { phase: "Pending", containerStatuses: [{ name: "buildkitd", state: { waiting: { reason: "ContainerCreating" } } }] },
};
const warning = (reason: string, message: string, last: string, count = 1) => ({ type: "Warning", reason, message, count, lastTimestamp: last });

afterEach(() => vi.useRealTimers());

describe("why a BuildKit isn't up", () => {
  it("names each pod's waiting reason and its newest Warning event, with how often it was seen", () => {
    const warnings = new Map([[creating.metadata.name, [warning("FailedScheduling", "0/3 nodes are available", "2026-11-13T07:59:30Z"), warning("FailedMount", mounting, "2026-11-13T09:14:51Z", 45)]]]);
    expect(buildkitWaitsOf({}, [creating], warnings)).toEqual([`buildkit-6bdc7dd878-77jg2 waits in ContainerCreating, its newest warning FailedMount (45 times, last at 09:14 UTC): ${mounting}`]);
  });

  it("names a pod no node took, and a pod with no warnings by its state alone", () => {
    const pending = { metadata: { name: "bk-a" }, status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/2 nodes are available: 2 Insufficient memory." }] } };
    const unready = { metadata: { name: "bk-b" }, status: { phase: "Running", containerStatuses: [{ name: "buildkitd", state: { running: {} } }] } };
    expect(buildkitWaitsOf({}, [pending, unready], new Map())).toEqual(["bk-a isn't scheduled (Unschedulable: 0/2 nodes are available: 2 Insufficient memory.)", "bk-b runs but isn't ready"]);
  });

  it("names the Deployment's ReplicaFailure where it has no pod at all", () => {
    const d = { status: { conditions: [{ type: "ReplicaFailure", status: "True", reason: "FailedCreate", message: 'pods "buildkit-6bdc7dd878-x" is forbidden: no PriorityClass with name afk-standing was found' }] } };
    expect(buildkitWaitsOf(d, [], new Map())).toEqual(['it has no pod: pods "buildkit-6bdc7dd878-x" is forbidden: no PriorityClass with name afk-standing was found']);
    expect(buildkitWaitsOf({ status: {} }, [], new Map())).toEqual(["it has no pod, and its Deployment says nothing of why"]);
  });

  it("fails a build whose BuildKit never becomes ready with its pod's waiting reason and newest Warning event", async () => {
    vi.useFakeTimers();
    const listed: string[] = [];
    const kube = {
      get: async () => ({ spec: { selector: { matchLabels: { app: "buildkit" } } }, status: { readyReplicas: 0 } }),
      patch: async () => ({}),
      list: async (p: string) => {
        listed.push(p);
        if (p.includes("/pods?")) return [creating];
        if (p.includes("/events?")) return [warning("FailedMount", mounting, "2026-11-13T09:14:51Z", 45)];
        return [];
      },
    } as unknown as Kube;
    const agent = new Agent(cfg, kube);
    agent.standBuildkit = async () => {};
    let ran = false;
    const failed = agent.inBuildKit(opened, OPEN, async () => void (ran = true)).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    const e = (await failed) as Error;
    expect(ran).toBe(false);
    expect(e.message).toBe(`BuildKit did not come up in 15 minutes: buildkit-6bdc7dd878-77jg2 waits in ContainerCreating, its newest warning FailedMount (45 times, last at 09:14 UTC): ${mounting}`);
    // Its own namespace's events, on that pod, Warnings only.
    expect(listed).toContain(`/api/v1/namespaces/afk-cell-fixture/events?fieldSelector=${encodeURIComponent("involvedObject.kind=Pod,involvedObject.name=buildkit-6bdc7dd878-77jg2,type=Warning")}`);
  });
});
