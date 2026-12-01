// AFK-7447: a start whose pod no node in its cell could take counts toward
// the cell-start alert's overdue clock, as a wait for a node does, from the
// scheduler's own words on the pod as the cell's agent reads them.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../live", () => ({ nudge: vi.fn() }));

import { podsScalingUp, podWait } from "../../../cell-agent/agent.mts";
import { podPlaces } from "../../../cell-agent/templates.mts";
import { cellStartAlerts, cellStartReading, resetStartWatchForTests, startAsked, startFirstTurn, startHelloed, startPodWaits, watchCellStarts } from "./start-watch";

const T0 = Date.parse("2026-11-15T21:20:00Z");
const min = (m: number) => T0 + m * 60_000;
const tick = (m: number) => watchCellStarts([{ id: "cell-a", name: "Dev Squad's cell", pause: null }], min(m));

/** A Pending session pod, unschedulable in the scheduler's words. */
const pending = (name: string, message: string) => ({
  metadata: { name },
  spec: {},
  status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message }] },
});
/** The cluster autoscaler's word on a pod. */
const word = (pod: string, reason: string, message: string) => ({ reason, message, involvedObject: { kind: "Pod", name: pod }, lastTimestamp: new Date(min(0)).toISOString() });

/**
 * What the cell's agent reports of each pod and what its start watch hears,
 * as `sessionReport` makes it: its wait by the autoscaler's words (`podWait`),
 * and `nowhere` where the scheduler turned every node away and no node is
 * being added (AFK-7391).
 */
function waitsOf(pods: Record<string, any>[], events: Record<string, any>[]): Map<string, "node" | "room" | "nowhere"> {
  const scaling = podsScalingUp(events);
  const out = new Map<string, "node" | "room" | "nowhere">();
  for (const [name, place] of podPlaces(pods)) {
    if (!place.waiting) continue;
    const wait = podWait(name, scaling);
    out.set(name, place.nowhere && wait === "room" ? "nowhere" : wait);
  }
  return out;
}

// Incident AFK-7367: a resumed Sandbox kept a node selector no pool carried. The scheduler turned every node
// away for it, and the autoscaler's word named a group at its maximum beside the mismatches.
const STRANDED = [
  pending("s1", "0/6 nodes are available: 1 node(s) didn't match Pod's node affinity/selector, 5 node(s) had untolerated taint {CriticalAddonsOnly: true}. preemption: 0/6 nodes are available: 6 Preemption is not helpful for scheduling."),
];
const STRANDED_WORDS = [word("s1", "NotTriggerScaleUp", "pod didn't trigger scale-up: 1 node(s) didn't match Pod's node affinity/selector, 1 max node group size reached, 5 node(s) had untolerated taint(s)")];

// A busy cell on 16 Nov: the pod's pool at its maximum, its nodes full.
const FULL = [
  pending("s1", "0/6 nodes are available: 1 Insufficient memory, 5 node(s) had untolerated taint {CriticalAddonsOnly: true}. preemption: 0/6 nodes are available: 1 No preemption victims found for incoming pod, 5 Preemption is not helpful for scheduling."),
];
const FULL_WORDS = [word("s1", "NotTriggerScaleUp", "pod didn't trigger scale-up: 1 max node group size reached, 5 node(s) had untolerated taint(s)")];

beforeEach(() => resetStartWatchForTests(min(-120)));

describe("a start whose pod no node there could take (AFK-7447)", () => {
  it("1. raises the cell's alert within 15 minutes of the cell being asked for the pod, from the 15 Nov scheduler's words", () => {
    expect(waitsOf(STRANDED, STRANDED_WORDS)).toEqual(new Map([["s1", "nowhere"]]));
    startFirstTurn("cell-a", min(-30));
    startAsked("cell-a", "Dev Squad's cell", "s1", min(0));
    for (let m = 0; m < 10; m++) {
      startPodWaits("cell-a", waitsOf(STRANDED, STRANDED_WORDS), min(m));
      tick(m);
    }
    expect(cellStartAlerts(min(9))).toEqual([]);
    startPodWaits("cell-a", waitsOf(STRANDED, STRANDED_WORDS), min(10));
    tick(10);
    const [item] = cellStartAlerts(min(10));
    expect(item.title).toBe("Dev Squad's cell isn't starting sessions");
    expect(item.snippet).toBe("A start has waited 10 minutes for the runner.");
    expect(cellStartReading("cell-a", min(10)).failing).toBe(true);
  });

  it("2. a pod waiting 90 minutes only because its pool is at its maximum raises no alert, no failure and no item", () => {
    expect(waitsOf(FULL, FULL_WORDS)).toEqual(new Map([["s1", "room"]]));
    startAsked("cell-a", "Dev Squad's cell", "s1", min(0));
    for (let m = 0; m <= 90; m++) {
      startPodWaits("cell-a", waitsOf(FULL, FULL_WORDS), min(m));
      tick(m);
    }
    expect(cellStartAlerts(min(90))).toEqual([]);
    startPodWaits("cell-a", new Map(), min(91));
    startHelloed("s1", min(92));
    tick(92);
    expect(cellStartAlerts(min(92))).toEqual([]);
    expect(cellStartReading("cell-a", min(92))).toEqual({ failing: false, failures: 0 });
  });

  it("3. lifts as any other does: once the stranded start is gone, 10 minutes after another start there reaches its first turn", () => {
    startAsked("cell-a", "Dev Squad's cell", "s1", min(0));
    for (let m = 0; m <= 15; m++) {
      startPodWaits("cell-a", waitsOf(STRANDED, STRANDED_WORDS), min(m));
      tick(m);
    }
    expect(cellStartAlerts(min(15))).toHaveLength(1);
    // A person fixes the selector: the pod is placed and its runner says hello.
    startPodWaits("cell-a", new Map(), min(16));
    startHelloed("s1", min(17));
    // Another start there reaches its first turn; the alert stays up for the 10 quiet minutes after it.
    startFirstTurn("cell-a", min(18));
    tick(27);
    expect(cellStartAlerts(min(27))).toHaveLength(1);
    tick(28);
    expect(cellStartAlerts(min(28))).toEqual([]);
    expect(cellStartReading("cell-a", min(28)).failing).toBe(false);
  });

  it("3. stays up while the stranded start is still overdue, whatever starts beside it", () => {
    startAsked("cell-a", "Dev Squad's cell", "s1", min(0));
    for (let m = 0; m <= 60; m++) {
      startPodWaits("cell-a", waitsOf(STRANDED, STRANDED_WORDS), min(m));
      if (m === 20) startFirstTurn("cell-a", min(m));
      tick(m);
    }
    expect(cellStartAlerts(min(60))).toHaveLength(1);
  });
});
