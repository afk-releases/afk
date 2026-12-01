import { describe, expect, it } from "vitest";

/**
 * What a placed check pod prepares (AFK-5810): the agent names the first of
 * its init containers that hasn't ended, or the check's own container once
 * they all have, and whether it still waits for its image, and tells its hub
 * as the step changes.
 */

const { podPrepOf, podRoomProgress } = await import("./agent.mts");

const inits = ["tree", "keep-copy", "setup", "keep-in"].map((name) => ({ name }));
const ended = { terminated: { exitCode: 0 } };
const podOf = (states: Record<string, unknown>, extra: Record<string, unknown>[] = []) => ({
  spec: { initContainers: [...inits, ...extra], containers: [{ name: "check" }] },
  status: {
    initContainerStatuses: [...inits, ...extra].map((c) => ({ name: c.name, state: states[c.name as string] ?? { waiting: { reason: "PodInitializing" } } })),
    containerStatuses: [{ name: "check", state: states.check ?? { waiting: { reason: "PodInitializing" } } }],
  },
});

describe("a placed check pod's step (AFK-5810)", () => {
  it("is the first init container not ended, pulling while it waits", () => {
    expect(podPrepOf(podOf({}))).toEqual({ step: "tree", pulling: true });
    expect(podPrepOf(podOf({ tree: { running: {} } }))).toEqual({ step: "tree", pulling: false });
    expect(podPrepOf(podOf({ tree: ended }))).toEqual({ step: "keep", pulling: true });
    expect(podPrepOf(podOf({ tree: ended, "keep-copy": { running: {} } }))).toEqual({ step: "keep", pulling: false });
    expect(podPrepOf(podOf({ tree: ended, "keep-copy": ended, setup: { running: {} } }))).toEqual({ step: "setup", pulling: false });
  });

  it("names none for a container that is no step, and passes a service once it has started", () => {
    expect(podPrepOf(podOf({ tree: ended, "keep-copy": ended, setup: ended }))).toBeNull();
    const svc = { name: "svc-db", restartPolicy: "Always" };
    const all = { tree: ended, "keep-copy": ended, setup: ended, "keep-in": ended };
    expect(podPrepOf(podOf({ ...all }, [svc]))).toBeNull();
    expect(podPrepOf(podOf({ ...all, "svc-db": { running: {} } }, [svc]))).toEqual({ step: "check", pulling: true });
  });

  it("is the check's own start once every init container ended, and nothing once it runs", () => {
    const all = { tree: ended, "keep-copy": ended, setup: ended, "keep-in": ended };
    expect(podPrepOf(podOf(all))).toEqual({ step: "check", pulling: true });
    expect(podPrepOf(podOf({ ...all, check: { running: {} } }))).toBeNull();
  });

  it("goes to the hub beside its place, and only where there is one", () => {
    expect(podRoomProgress("t", "placed", { step: "setup", pulling: false })).toEqual({ taskId: "t", pod: "placed", step: "setup", pulling: false });
    expect(podRoomProgress("t", "node")).toEqual({ taskId: "t", pod: "node" });
  });
});
