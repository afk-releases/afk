import { describe, expect, it } from "vitest";
import { beforeCommandMs, checkResultOf } from "../src/lib/cells/checks.ts";

/**
 * A check pod's times (AFK-4131): the agent reads when its pod and each
 * container ran, sends them in its check result, and the hub reads them
 * back as the run's time before its command, from the pod's creation to
 * the check container's start.
 */

const { fetchesOf, timesOf } = await import("./agent.mts");

/** A check pod as Kubernetes answers it once it has ended: tree, keep-fetch and setup as init containers, then the check. */
const pod = {
  metadata: { name: "afk-check-abc", creationTimestamp: "2026-11-01T10:00:00Z" },
  status: {
    phase: "Succeeded",
    initContainerStatuses: [
      { name: "tree", state: { terminated: { exitCode: 0, startedAt: "2026-11-01T10:00:20Z", finishedAt: "2026-11-01T10:00:24Z" } } },
      { name: "keep-fetch", state: { terminated: { exitCode: 0, startedAt: "2026-11-01T10:00:25Z", finishedAt: "2026-11-01T10:00:30Z" } } },
      { name: "setup", state: { terminated: { exitCode: 0, startedAt: "2026-11-01T10:00:31Z", finishedAt: "2026-11-01T10:01:30Z" } } },
    ],
    containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0, startedAt: "2026-11-01T10:01:32Z", finishedAt: "2026-11-01T10:20:00Z" } } }],
  },
};

/** The result as it crosses from the agent to the hub: JSON, read by the hub's table. */
const acrossTheWire = (times: unknown) => checkResultOf(JSON.parse(JSON.stringify({ setup: null, check: { code: 0, reason: "Completed", output: "ok" }, error: null, ...(times ? { times } : {}) })));

describe("a check pod's times, from the agent to the hub (AFK-4131)", () => {
  it("reads the pod's creation and each container's start and end, in the pod's order", () => {
    expect(timesOf(pod)).toEqual({
      podAt: "2026-11-01T10:00:00Z",
      steps: [
        { name: "tree", startedAt: "2026-11-01T10:00:20Z", endedAt: "2026-11-01T10:00:24Z" },
        { name: "keep-fetch", startedAt: "2026-11-01T10:00:25Z", endedAt: "2026-11-01T10:00:30Z" },
        { name: "setup", startedAt: "2026-11-01T10:00:31Z", endedAt: "2026-11-01T10:01:30Z" },
        { name: "check", startedAt: "2026-11-01T10:01:32Z", endedAt: "2026-11-01T10:20:00Z" },
      ],
      runtime: null,
    });
  });

  it("gives the hub the run's time before its command: the pod's creation to the check's start", () => {
    const answer = acrossTheWire(timesOf(pod));
    expect(answer.times?.steps.map((s) => s.name)).toEqual(["tree", "keep-fetch", "setup", "check"]);
    expect(beforeCommandMs(answer.times)).toBe(92_000);
  });

  it("keeps a container still running with no end, and leaves out one that never started", () => {
    const running = {
      metadata: { creationTimestamp: "2026-11-01T10:00:00Z" },
      status: {
        initContainerStatuses: [{ name: "tree", state: { terminated: { startedAt: "2026-11-01T10:00:10Z", finishedAt: "2026-11-01T10:00:12Z" } } }],
        containerStatuses: [
          { name: "check", state: { running: { startedAt: "2026-11-01T10:00:15Z" } } },
          { name: "hand-back", state: { waiting: { reason: "PodInitializing" } } },
        ],
      },
    };
    expect(timesOf(running)?.steps).toEqual([
      { name: "tree", startedAt: "2026-11-01T10:00:10Z", endedAt: "2026-11-01T10:00:12Z" },
      { name: "check", startedAt: "2026-11-01T10:00:15Z", endedAt: null },
    ]);
    expect(beforeCommandMs(acrossTheWire(timesOf(running)).times)).toBe(15_000);
  });

  it("reads a run whose check never started, or an agent that sends no times, as unknown, never zero", () => {
    const noCheck = { ...pod, status: { ...pod.status, containerStatuses: [{ name: "check", state: { waiting: { reason: "PodInitializing" } } }] } };
    expect(beforeCommandMs(acrossTheWire(timesOf(noCheck)).times)).toBeNull();
    // An agent from before sends no times at all.
    const older = acrossTheWire(null);
    expect(older.times).toBeUndefined();
    expect(beforeCommandMs(older.times)).toBeNull();
    // Nor does a pod with no creation time, or times that don't read.
    expect(timesOf({ status: pod.status })).toBeNull();
    expect(acrossTheWire({ podAt: "not a time", steps: [] }).times).toBeUndefined();
    expect(acrossTheWire({ podAt: "2026-11-01T10:00:00Z", steps: "tree" }).times).toBeUndefined();
  });

  it("reads what the tree container stamped of each fetch, and carries it to the hub (AFK-14220)", () => {
    const message = ["tree 1793527220123456 1793527222400000 1793527222900999 29000000", "repos/afk-deploy 1793527222901000 1793527223000000 1793527223010000 1200", ""].join("\n");
    const stamped = { ...pod, status: { ...pod.status, initContainerStatuses: [{ name: "tree", state: { terminated: { exitCode: 0, message, startedAt: "2026-11-01T10:00:20Z", finishedAt: "2026-11-01T10:00:24Z" } } }, ...pod.status.initContainerStatuses.slice(1)] } };
    const fetches = [
      { of: "tree", startedAt: "2026-11-01T10:00:20.123Z", fetchedAt: "2026-11-01T10:00:22.400Z", endedAt: "2026-11-01T10:00:22.900Z", bytes: 29_000_000 },
      { of: "repos/afk-deploy", startedAt: "2026-11-01T10:00:22.901Z", fetchedAt: "2026-11-01T10:00:23.000Z", endedAt: "2026-11-01T10:00:23.010Z", bytes: 1200 },
    ];
    expect(timesOf(stamped)?.fetches).toEqual(fetches);
    expect(acrossTheWire(timesOf(stamped)).times?.fetches).toEqual(fetches);
    // The pod without a message, as one an agent from before made: none.
    expect(timesOf(pod)).not.toHaveProperty("fetches");
  });

  it("reads no fetches from a tree container that failed, and only whole lines from one that wrote others (AFK-14220)", () => {
    const tree = (terminated: Record<string, unknown>) => ({ status: { initContainerStatuses: [{ name: "tree", state: { terminated } }] } });
    const line = "tree 1793527220123456 1793527222400000 1793527222900999 29000000";
    expect(fetchesOf(tree({ exitCode: 1, message: line }))).toEqual({});
    expect(fetchesOf(tree({ exitCode: 0 }))).toEqual({});
    expect(fetchesOf(tree({ exitCode: 0, message: "" }))).toEqual({});
    // Stamps in seconds rather than microseconds, a name the script never writes, stamps out of order, extra words: each dropped.
    const bad = ["tree 1793527220 1793527222 1793527222 29", "etc/passwd 1793527220123456 1793527222400000 1793527222900999 1", "tree 1793527222400000 1793527220123456 1793527222900999 1", `${line} more`];
    expect(fetchesOf(tree({ exitCode: 0, message: bad.join("\n") }))).toEqual({});
    expect(fetchesOf(tree({ exitCode: 0, message: [...bad, line].join("\n") })).fetches).toHaveLength(1);
    // No more lines than the most a pod fetches are read.
    expect(fetchesOf(tree({ exitCode: 0, message: Array(40).fill(line).join("\n") })).fetches).toHaveLength(16);
  });

  it("never reads a check that started before its pod as a time", () => {
    expect(beforeCommandMs({ podAt: "2026-11-01T10:00:00Z", steps: [{ name: "check", startedAt: "2026-11-01T09:59:00Z", endedAt: null }] })).toBeNull();
  });
});
