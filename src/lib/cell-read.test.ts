import { afterEach, describe, expect, it, vi } from "vitest";
import { readCell, type CellReadDeps } from "./cell-read";
import type { Cell, CellEvent, CellPodState, CellReadResult } from "./cells/types";
import { YIELD_EVERY, YIELD_MS } from "./hub-log";
import { makeRules } from "./redaction";

/**
 * read_cell's cleaning gives the event loop turns by time as well as by
 * count (AFK-13449): every loop that cleans what a cell answered, its log
 * lines, its events and its pods.
 */

const N = 50;
const CELL = { id: "cell-1", name: "fixture-cell", kind: "hosted", forgottenAt: null } as Cell;

function deps(answer: CellReadResult): CellReadDeps {
  return {
    cells: async () => [CELL],
    ask: async () => answer,
    rules: async () => makeRules([]),
    people: async () => ["Ada Fixture"],
  };
}

const event = (i: number): CellEvent => ({ namespace: "kube-system", kind: "Pod", name: `p-${i}`, type: "Normal", reason: "Pulled", message: `pulled ${i}`, count: 1, last: null });
const pod = (i: number): CellPodState => ({ namespace: "kube-system", name: `p-${i}`, phase: "Running", reason: null, conditions: [], node: "n-1", priorityClass: null, containers: [] });

/** How many turns the event loop took while `read` ran: a read that never yields lets it take one at most. */
async function turnsDuring(read: () => Promise<unknown>): Promise<number> {
  let turns = 0;
  let ticking = true;
  const tick = () => {
    if (!ticking) return;
    turns++;
    setImmediate(tick);
  };
  setImmediate(tick);
  await read();
  ticking = false;
  return turns;
}

describe("readCell's pauses (AFK-13449)", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["agent-log", { lines: Array.from({ length: N }, (_, i) => `2026-12-08T20:00:00Z agent/agent line ${i}`) }],
    ["events", { events: Array.from({ length: N }, (_, i) => event(i)) }],
    ["pods", { pods: Array.from({ length: N }, (_, i) => pod(i)) }],
  ] as const)("cleaning %s gives the event loop a turn once it has run YIELD_MS, before YIELD_EVERY", async (read, got) => {
    expect(N).toBeLessThan(YIELD_EVERY);
    // Each reading of the clock is YIELD_MS past the last, as if every item took that long to clean.
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (now += YIELD_MS));
    const turns = await turnsDuring(() => readCell({ cell: "fixture-cell", read, lines: 1 }, "client-1", deps({ namespaces: ["kube-system"], masked: 0, errors: [], ...got })));
    expect(turns).toBeGreaterThanOrEqual(N - 1);
  });
});
